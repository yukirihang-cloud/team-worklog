const worklog = window.offlineWorklog ?? window.worklogBrowser;
const byId = id => document.getElementById(id);
const form = byId('edit-form');
const editor = byId('editor');
const category = form.elements.categoryId;
const mode = form.elements.mode;
let state;
let editing;
let draftMode;
let files = [];
let removed = [];
let busy = false;
let working = new Map();
let reloadPending = false;

if (worklog?.compact) {
  const toggle = byId('compact-toggle');
  function showCompact(compact) {
    document.body.classList.toggle('compact', compact);
    toggle.textContent = compact ? '打开完整工作台' : '桌面小窗';
  }
  toggle.hidden = false;
  toggle.onclick = () => action(async () => {
    const result = await worklog.setCompact(!document.body.classList.contains('compact'));
    if (!result.error) showCompact(result.compact);
    return result;
  });
  worklog.onCompact(showCompact);
  void worklog.compact().then(result => { if (!result.error) showCompact(result.compact); });
}

function local(milliseconds = Date.now()) {
  return new Date(milliseconds + 8 * 3600000).toISOString().slice(0,16);
}

function instant(text) { return Date.parse(text + ':00+08:00'); }
function active(task) { return task.mode === 'time' && task.segments.at(-1).endMs === null; }
function duration(task) {
  const seconds = Math.floor(task.segments.reduce((sum, segment) => sum + (segment.endMs ?? Date.now()) - segment.startMs, 0) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
}

function feedback(text = '', error = false) {
  byId('feedback').textContent = text;
  byId('feedback').hidden = !text;
  byId('feedback').classList.toggle('error', error);
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function button(label, click, primary = false) {
  const result = element('button', label);
  result.type = 'button';
  result.disabled = busy;
  if (primary) result.className = 'primary';
  result.addEventListener('click', click);
  return result;
}

function render() {
  if (!state) return;
  byId('account').textContent = state.person.name + ' · 数据保存在本机';
  const pending = state.tasks.filter(task => !task.synced);
  byId('pending').textContent = pending.length + ' 项待同步';
  byId('sync').disabled = busy || !pending.length;
  byId('begin').disabled = busy || pending.some(active);
  byId('manual').disabled = byId('online').disabled = busy;
  const list = byId('task-list');
  list.replaceChildren();
  working = new Map();
  if (!state.tasks.length) {
    const blank = element('p', '还没有本地任务');
    blank.className = 'empty';
    list.append(blank);
  }
  for (const task of state.tasks) {
    const row = element('article');
    row.className = 'task';
    const detail = element('div');
    detail.append(element('h3', task.title));
    const status = task.synced ? '已同步' : task.confirming ? '待确认同步结果' : active(task) ? '计时中' : task.paused ? '已暂停' : '待同步';
    const timing = task.mode === 'time' ? duration(task) : task.day + ' · ' + task.shareBp / 100 + '%';
    const line = element('p', status + ' · ' + timing + (task.images.length ? ' · ' + task.images.length + ' 张截图' : ''));
    if (active(task)) working.set(task, line);
    detail.append(line);
    if (task.error) {
      const note = element('p', task.error);
      note.className = 'problem';
      detail.append(note);
    }
    const actions = element('div');
    actions.className = 'actions';
    if (active(task)) {
      actions.append(button('暂停', () => change('pause', { id: task.id })), button('结束计时', () => change('stop', { id: task.id }), true));
    } else if (!task.synced && !task.confirming) {
      if (task.mode === 'time' && !pending.some(active)) actions.append(button('继续计时', () => change('resume', { id: task.id })));
      actions.append(button('编辑', () => openEditor(task.mode, task)),
        button('删除', () => { if (window.confirm('删除这条本地任务和截图？')) void change('delete', { id: task.id }); }));
    }
    row.append(detail, actions);
    list.append(row);
  }
}

async function action(operation) {
  if (!worklog?.state) {
    feedback(location.protocol === 'file:' ?
      '请从组务桌面客户端的「应用 → 离线记录」进入。若仍无法打开，请重新启动客户端。' :
      '请使用支持离线存储的浏览器，通过 HTTPS 地址登录工作台。', true);
    for (const id of ['sync', 'online', 'manual', 'begin']) byId(id).disabled = true;
    return null;
  }
  if (busy) return;
  busy = true;
  render();
  try {
    const result = await operation();
    if (result?.error) throw Error(result.error);
    if (result?.tasks) state = result;
    return result;
  } catch (error) {
    feedback(error.message, true);
    if (editor.open) {
      byId('edit-error').textContent = error.message;
      byId('edit-error').hidden = false;
    }
    return null;
  } finally {
    busy = false;
    render();
    if (reloadPending) reload();
  }
}

function reload() {
  reloadPending = busy;
  if (!busy) void action(() => worklog.state());
}

function change(operation, value) {
  feedback();
  return action(() => worklog.change(operation, value));
}

function label(title, type, name, value) {
  const wrapper = element('label', title);
  const input = element('input');
  input.type = type;
  input.name = name;
  input.value = value;
  input.required = true;
  wrapper.append(input);
  return wrapper;
}

function fields(draft) {
  const target = byId('fields');
  target.replaceChildren();
  if (draftMode === 'timer') return;
  if (mode.value === 'share') {
    const pair = element('div');
    pair.className = 'field-pair';
    pair.append(label('记录日期', 'date', 'day', draft?.day || editing?.day || local().slice(0,10)),
      label('占比（%）', 'number', 'share', draft?.share ?? (editing?.shareBp ? editing.shareBp / 100 : '')));
    const number = pair.querySelector('input[type=number]');
    number.min = '.01'; number.max = '100'; number.step = '.01';
    target.append(pair);
  } else {
    const intervals = draft?.intervals || editing?.segments?.map(item => [local(item.startMs), local(item.endMs)]) ||
      [[local().slice(0,10) + 'T09:00', local().slice(0,10) + 'T10:00']];
    for (const [index, interval] of intervals.entries()) {
      const pair = element('div');
      pair.className = 'field-pair';
      const prefix = intervals.length > 1 ? '第 ' + (index + 1) + ' 段' : '';
      pair.append(label(prefix + '开始时间', 'datetime-local', 'start-' + index, interval[0]),
        label(prefix + '结束时间', 'datetime-local', 'end-' + index, interval[1]));
      target.append(pair);
    }
  }
}

function snapshot() {
  const map = new FormData(form);
  return { title: map.get('title'), notes: map.get('notes'), mode: mode.value, categoryId: category.value,
    day: map.get('day'), share: map.get('share'), intervals: [...byId('fields').querySelectorAll('input[name^=start]')]
      .map((item, i) => [item.value, map.get('end-' + i)]) };
}

function draftKey() { return 'offline-draft:' + (state.workspaceKey ?? (state.server + ':' + state.person.id)) + ':' + draftMode; }

function openEditor(kind, task) {
  editing = task;
  draftMode = kind;
  files = [];
  removed = [];
  let draft;
  if (!task) try { draft = JSON.parse(localStorage.getItem(draftKey())); } catch {}
  form.reset();
  byId('editor-title').textContent = task ? '编辑本地任务' : kind === 'timer' ? '新建计时任务' : '手动补录';
  byId('save').textContent = kind === 'timer' ? '开始计时' : '保存记录';
  byId('edit-error').hidden = true;
  form.elements.title.value = draft?.title ?? task?.title ?? '';
  form.elements.notes.value = draft?.notes ?? task?.notes ?? '';
  category.replaceChildren();
  for (const item of state.categories) {
    const option = element('option', item.name);
    option.value = item.id;
    category.append(option);
  }
  const original = task?.categoryId ?? draft?.categoryId;
  if (original != null && !Array.from(category.options).some(item => Number(item.value) === Number(original))) {
    const option = element('option', '原工作分类');
    option.value = original;
    category.append(option);
  }
  if (original != null) category.value = original;
  byId('mode-field').hidden = kind === 'timer';
  mode.value = draft?.mode ?? (kind === 'timer' ? 'time' : kind);
  fields(draft && (draft.mode !== 'time' || draft.intervals?.length) ? draft : undefined);
  attachmentList();
  editor.showModal();
  form.elements.title.focus();
}

function attachmentList() {
  const list = byId('attachments');
  list.replaceChildren();
  for (const item of editing?.images ?? []) {
    if (!removed.includes(item.id)) list.append(button(item.name + ' ×', () => { removed.push(item.id); attachmentList(); }));
  }
  for (const file of files) list.append(button(file.name + ' ×', () => { files = files.filter(item => item !== file); attachmentList(); }));
}

function attach(incoming) {
  const already = (editing?.images.length ?? 0) - removed.length;
  if (already + files.length + incoming.length > 6 || incoming.some(file => file.size > 8 * 1024 * 1024 ||
    !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))) {
    byId('edit-error').textContent = '每条任务最多 6 张 PNG、JPEG 或 WebP 图片，单张不超过 8 MB。';
    byId('edit-error').hidden = false;
    return;
  }
  files.push(...incoming);
  attachmentList();
}

function encode(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, mime: file.type, data: String(reader.result).split(',')[1] });
    reader.onerror = () => reject(Error('无法读取截图，请重新选择'));
    reader.readAsDataURL(file);
  });
}

form.addEventListener('input', () => {
  if (!editing) try { localStorage.setItem(draftKey(), JSON.stringify(snapshot())); } catch {}
});
mode.addEventListener('change', () => { fields(); });
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  byId('save').disabled = true;
  try {
    const draft = snapshot();
    const segments = draft.intervals.map(([start, end], index) => {
      const original = editing?.segments?.[index];
      return { startMs: original && start === local(original.startMs) ? original.startMs : instant(start),
        endMs: original && end === local(original.endMs) ? original.endMs : instant(end) };
    });
    const result = await change('save', { ...draft, id: editing?.id, mode: draftMode === 'timer' ? 'timer' : draft.mode,
      segments, shareBp: Math.round(Number(draft.share) * 100), images: await Promise.all(files.map(encode)), removeImages: removed });
    if (result) {
      if (!editing) try { localStorage.removeItem(draftKey()); } catch {}
      editor.close();
    }
  } catch (error) { feedback(error.message, true); }
  finally { byId('save').disabled = false; }
});
byId('files').onchange = event => { attach([...event.target.files]); event.target.value = ''; };
editor.onpaste = event => { if (event.clipboardData.files.length) { event.preventDefault(); attach([...event.clipboardData.files]); } };
byId('cancel').onclick = () => {
  if (busy || byId('save').disabled) return;
  if (!editing) try { localStorage.removeItem(draftKey()); } catch {}
  editor.close();
};
editor.addEventListener('cancel', event => {
  event.preventDefault();
  if (!busy && !byId('save').disabled) editor.close();
});
byId('begin').onclick = () => openEditor('timer');
byId('manual').onclick = () => openEditor('share');
byId('online').onclick = () => action(() => worklog.online());
byId('sync').onclick = async () => {
  const result = await action(() => worklog.sync());
  if (result) feedback('已同步 ' + result.synced + ' 项。' + (result.failed ? '有记录待处理，请检查本地任务列表后重试。' : ''), Boolean(result.failed));
};
if (window.worklogBrowser) window.addEventListener('worklog:offline-change', reload);
setInterval(() => {
  for (const [task, line] of working) line.textContent = '计时中 · ' + duration(task) + (task.images.length ? ' · ' + task.images.length + ' 张截图' : '');
}, 500);
void action(() => worklog.state()).then(result => {
  if (result?.clientVersion) byId('client-version').textContent = '客户端 v' + result.clientVersion;
  if (result?.browserVersion) byId('client-version').textContent = '网页版 v' + result.browserVersion;
  if (!result && window.worklogBrowser) {
    for (const id of ['sync', 'manual', 'begin']) byId(id).disabled = true;
  }
});
