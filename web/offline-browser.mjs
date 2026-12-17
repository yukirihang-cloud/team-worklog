import rules from '../desktop/offline-rules.cjs';
import { timeoutSignal } from '../src/timeout.ts';

const { isRunning, settle, changeTask, recordData } = rules;
const offlinePath = '/browser-offline/';
const offlinePage = location.pathname === offlinePath;
const types = ['image/png', 'image/jpeg', 'image/webp'];
const lease = 90_000;
const timerLock = 'team-worklog-timer:';

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function office(endpoint, options = {}) {
  let response;
  try {
    response = await fetch('/api' + endpoint, { cache: 'no-store', redirect: 'error',
      signal: timeoutSignal(options.body ? 90000 : 7000), ...options });
  } catch {
    throw Object.assign(Error('暂时连不上汇总主机，请上线后重试。'), { status: 0 });
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(response.status === 401 ?
    '请返回在线工作台，使用创建记录的账号登录后再同步。' : result.error || '汇总主机暂时无法接收记录。'), { status: response.status });
  return result;
}

function createBrowserWorklog() {
  const pageId = crypto.randomUUID();
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('team-worklog-offline') : null;
  let database;
  let registration;
  let boundOwner;
  let pendingSync;
  let identityGeneration = 0;
  let heartbeat;
  let holdLock;

  function ready() {
    registration ??= navigator.serviceWorker.register('/worklog-worker.js').then(() =>
      Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => {
        setTimeout(() => reject(Error('离线页面尚未安装完成，请连接汇总主机后重试。')), 7000);
      })])).catch(error => { registration = undefined; throw error; });
    return registration;
  }

  function open() {
    database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('team-worklog-offline', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('meta');
        request.result.createObjectStore('tasks', { keyPath: 'id' }).createIndex('owner', 'owner');
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); database = undefined; };
        resolve(request.result);
      };
      request.onerror = () => reject(Error('浏览器无法打开本地存储，请检查站点存储权限。'));
    }).catch(error => { database = undefined; throw error; });
    return database;
  }

  async function transact(mode, run) {
    const db = await open();
    const tx = db.transaction(['meta', 'tasks'], mode);
    const complete = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? Error('本地保存未完成，请重试。'));
    });
    complete.catch(() => {});
    try {
      const result = await run(tx.objectStore('meta'), tx.objectStore('tasks'));
      await complete;
      return result;
    } catch (error) {
      try { tx.abort(); } catch {}
      throw error;
    }
  }

  async function workspace(mode, run) {
    return transact(mode, async (meta, store) => {
      const context = await requestResult(meta.get('active'));
      if (!context) throw Error('请在此浏览器中连接汇总主机并登录一次，再使用离线记录。');
      if (boundOwner && boundOwner !== context.owner) throw Error('浏览器中的登录账号已切换，请重新打开离线记录。');
      if (offlinePage) boundOwner = context.owner;
      const tasks = await requestResult(store.index('owner').getAll(context.owner));
      return run(context, tasks, store);
    });
  }

  async function remember(expectedId) {
    const generation = ++identityGeneration;
    const [person, categories, health] = await Promise.all([office('/me'), office('/categories'), office('/health')]);
    if (expectedId && person.id !== expectedId) throw Error('登录账号已变化，请刷新工作台。');
    if (!health.instanceId) throw Error('请将汇总主机升级到 1.4.0 后再使用网页版离线记录。');
    if (generation !== identityGeneration) return;
    await transact('readwrite', (meta) => {
      if (generation !== identityGeneration) return;
      meta.put({ owner: health.instanceId + ':' + person.id, instanceId: health.instanceId, person,
        categories: categories.filter(category => category.enabled),
        version: health.version }, 'active');
    });
    void ready().catch(() => {});
  }

  async function forget() {
    identityGeneration++;
    await transact('readwrite', meta => { meta.delete('active'); });
    channel?.postMessage('changed');
  }

  function present(context, tasks) {
    return { person: context.person, categories: context.categories, server: location.origin, workspaceKey: context.owner,
      browserVersion: context.version,
      tasks: tasks.sort((left, right) => Number(isRunning(right)) - Number(isRunning(left)) || right.updated - left.updated)
        .map(task => ({ ...task, images: task.images.map(({ id, name }) => ({ id, name })) })) };
  }

  function acquireTimerLock() {
    if (!navigator.locks) return Promise.resolve();
    holdLock ??= new Promise((resolve, reject) => {
      void navigator.locks.request(timerLock + pageId, () => {
        resolve();
        return new Promise(release => { window.addEventListener('pagehide', release, { once: true }); });
      }).catch(reject);
    });
    return holdLock;
  }

  async function checkpoint(closing = false, recover = false) {
    const observed = Date.now();
    const held = recover && navigator.locks ? (await navigator.locks.query()).held : undefined;
    await workspace('readwrite', (_, tasks, store) => {
      const now = Date.now();
      for (const task of tasks.filter(item => !item.synced && isRunning(item))) {
        const mine = task.timerOwner === pageId;
        if (closing && mine) settle(task, now, true);
        else if (!closing && mine) task.checkpoint = now;
        else if (recover && (held ? !held.some(lock => lock.name === timerLock + task.timerOwner) &&
            task.checkpoint < observed : now - task.checkpoint > lease)) settle(task, task.checkpoint, true);
        else continue;
        store.put(task);
      }
    });
  }

  async function state() {
    await acquireTimerLock();
    await checkpoint(false, true);
    if (offlinePage && !heartbeat) heartbeat = setInterval(() => { void checkpoint().catch(() => {}); }, 4000);
    return workspace('readonly', present);
  }

  function toImage(item) {
    if (!types.includes(item.mime) || item.data.length > Math.ceil(8 * 1024 * 1024 / 3) * 4) throw Error('截图须为 8 MB 以内的 PNG、JPEG 或 WebP。');
    const bytes = Uint8Array.from(atob(item.data), character => character.charCodeAt(0));
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw Error('截图须为 8 MB 以内的 PNG、JPEG 或 WebP。');
    return { id: crypto.randomUUID(), name: String(item.name).slice(0, 160) || '截图', blob: new Blob([bytes], { type: item.mime }) };
  }

  async function change(operation, value) {
    const images = (value.images ?? []).map(toImage);
    await acquireTimerLock();
    await workspace('readwrite', (context, tasks, store) => {
      const now = Date.now();
      const task = changeTask(tasks, context.categories, operation, value, now, () => crypto.randomUUID());
      if (operation === 'delete') { store.delete(task.id); return; }
      const previous = tasks.find(item => item.id === task.id);
      const attached = (previous?.images ?? []).filter(image => !(value.removeImages ?? []).includes(image.id)).concat(images);
      if (attached.length > 6) throw Error('每项任务最多添加 6 张截图。');
      store.put({ ...task, images: attached, owner: context.owner, checkpoint: now, updated: now,
        timerOwner: isRunning(task) ? pageId : undefined, error: '' });
    });
    channel?.postMessage('changed');
    return workspace('readonly', present);
  }

  async function upload() {
    const [person, health] = await Promise.all([office('/me'), office('/health')]);
    const { context, ids } = await workspace('readwrite', (context, tasks, store) => {
      if (context.instanceId !== health.instanceId) throw Error('当前汇总主机与保存记录时的主机不同，请连接原汇总主机。');
      if (context.person.id !== person.id) throw Error('请使用创建记录的账号同步。');
      const pending = tasks.filter(task => !task.synced).sort((a, b) => a.updated - b.updated);
      for (const task of pending.filter(isRunning)) {
        settle(task, Date.now(), true);
        store.put(task);
      }
      return { context, ids: pending.map(task => task.id) };
    });
    let synced = 0;
    let failed = 0;
    for (const id of ids) {
      const task = await transact('readwrite', async (meta, store) => {
        if ((await requestResult(meta.get('active')))?.owner !== context.owner) throw Error('浏览器中的登录账号已切换，请重新登录后同步。');
        const task = await requestResult(store.get(id));
        if (!task || task.synced) return;
        // Preserve the same payload if the connection drops before the import is acknowledged.
        if (isRunning(task)) settle(task, Date.now(), true);
        task.confirming = true;
        store.put(task);
        return task;
      });
      if (!task) continue;
      const body = new FormData();
      body.append('entry', JSON.stringify({ id, ownerId: person.id, instanceId: context.instanceId, record: recordData(task) }));
      for (const image of task.images) body.append('images', image.blob, image.name);
      try {
        const result = await office('/offline/sync', { method: 'POST', body });
        if (!Number.isSafeInteger(result.id)) throw Error('汇总主机未返回同步确认，请重试。');
        await transact('readwrite', (_, store) => store.put({ ...task, synced: result.id, confirming: false, images: [], error: '' }));
        synced++;
      } catch (error) {
        const unknown = !error.status || error.status >= 500;
        await transact('readwrite', async (_, store) => {
          if (!(await requestResult(store.get(id)))?.synced) store.put({ ...task, confirming: unknown, error: error.message });
        });
        failed++;
        if (unknown || [401, 403].includes(error.status)) break;
      }
    }
    const result = await workspace('readonly', present);
    const pending = result.tasks.filter(task => !task.synced);
    return { ...result, pending: pending.length, synced, failed,
      issues: pending.filter(task => task.error).slice(0, 3).map(({ title, error }) => ({ title, error })) };
  }

  function sync() {
    if (!pendingSync) {
      const run = () => upload();
      pendingSync = (navigator.locks ? navigator.locks.request('team-worklog-offline-sync', { ifAvailable: true }, lock =>
        lock ? run() : { error: '另一个窗口正在同步，请稍后重试。' }) : run())
        .finally(() => { pendingSync = undefined; channel?.postMessage('changed'); });
    }
    return pendingSync;
  }

  if (offlinePage) {
    window.addEventListener('pagehide', () => {
      clearInterval(heartbeat);
      heartbeat = undefined;
      holdLock = undefined;
      if (boundOwner) void checkpoint(true).catch(() => {});
    });
    window.addEventListener('pageshow', event => { if (event.persisted) window.dispatchEvent(new Event('worklog:offline-change')); });
  }
  if (channel) channel.onmessage = () => window.dispatchEvent(new Event('worklog:offline-change'));

  return { remember, forget, state, change, sync,
    summary: expectedId => workspace('readonly', (context, tasks) =>
      ({ pending: expectedId && context.person.id !== expectedId ? 0 : tasks.filter(task => !task.synced).length })),
    offline: async expectedId => {
      try {
        const remembered = () => workspace('readonly', context => {
          if (expectedId && context.person.id !== expectedId) throw Error('请先用此账号联网登录，启用离线记录。');
        });
        try { await remembered(); }
        catch (error) {
          if (!expectedId || !navigator.onLine) throw error;
          await remember(expectedId);
          await remembered();
        }
        await ready();
        location.assign(offlinePath);
        return {};
      } catch (error) { return { error: error.message }; }
    },
    online: async () => { await office('/health'); location.assign('/'); return {}; },
  };
}

if (!window.worklogDesktop && window.isSecureContext && 'serviceWorker' in navigator && 'indexedDB' in window) {
  window.worklogBrowser = createBrowserWorklog();
}
