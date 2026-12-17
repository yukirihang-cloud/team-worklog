const { randomUUID } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { isRunning, settle, changeTask, recordData } = require('./offline-rules.cjs');

function createOffline(folder, request) {
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(join(folder, 'offline-worklog.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS workspaces (server TEXT PRIMARY KEY, context TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS queue (
      id TEXT PRIMARY KEY, server TEXT NOT NULL, user_id INTEGER NOT NULL, body TEXT NOT NULL,
      updated INTEGER NOT NULL, synced INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
      confirming INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS workspace_queue ON queue(server,user_id,updated);
    CREATE TABLE IF NOT EXISTS local_images (
      id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES queue(id) ON DELETE CASCADE,
      name TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL
    );
  `);
  if (!db.prepare('PRAGMA table_info(queue)').all().some(column => column.name === 'confirming')) {
    db.exec('ALTER TABLE queue ADD COLUMN confirming INTEGER NOT NULL DEFAULT 0');
  }

  function context(server) {
    const row = db.prepare('SELECT context FROM workspaces WHERE server=?').get(server);
    return row ? JSON.parse(row.context) : null;
  }

  async function remember(server) {
    const [person, categories] = await Promise.all([request(server, '/me'), request(server, '/categories')]);
    db.prepare('INSERT INTO workspaces VALUES (?,?) ON CONFLICT(server) DO UPDATE SET context=excluded.context')
      .run(server, JSON.stringify({ person, categories: categories.filter(category => category.enabled) }));
    return true;
  }

  function forget(server) { db.prepare('DELETE FROM workspaces WHERE server=?').run(server); }

  function owner(server) {
    const value = context(server);
    if (!value) throw Error('请先连接汇总主机并登录一次');
    return value;
  }

  function tasks(server) {
    const { person } = owner(server);
    return db.prepare('SELECT * FROM queue WHERE server=? AND user_id=? ORDER BY updated DESC').all(server, person.id)
      .map(row => ({ ...row, ...JSON.parse(row.body), images: db.prepare('SELECT id,name FROM local_images WHERE task_id=?').all(row.id) }));
  }

  function state(server) { return { ...owner(server), server, tasks: tasks(server) }; }
  function summary(server, userId) {
    const remembered = context(server);
    if (!remembered || remembered.person.id !== userId) return { pending: 0 };
    const pending = db.prepare('SELECT COUNT(*) AS total FROM queue WHERE server=? AND user_id=? AND synced=0')
      .get(server, userId);
    return { pending: Number(pending.total) };
  }
  function put(task, error = '') {
    const { id, server, user_id, synced, title, notes, categoryId, mode, paused, segments, checkpoint, day, shareBp } = task;
    db.prepare(`INSERT INTO queue (id,server,user_id,body,updated,synced,error) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body,updated=excluded.updated,synced=excluded.synced,error=excluded.error`)
      .run(id, server, user_id, JSON.stringify({ title, notes, categoryId, mode, paused, segments, checkpoint, day, shareBp }), Date.now(), synced, error);
  }

  function pauseAll(server, checkpoint = false) {
    const rows = server ?
      db.prepare("SELECT * FROM queue WHERE server=? AND synced=0 AND json_extract(body,'$.mode')='time'").all(server) :
      db.prepare("SELECT * FROM queue WHERE synced=0 AND json_extract(body,'$.mode')='time'").all();
    for (const row of rows) {
      const task = { ...row, ...JSON.parse(row.body) };
      if (isRunning(task)) {
        settle(task, checkpoint ? task.checkpoint : Date.now(), true);
        put(task);
      }
    }
  }

  pauseAll(undefined, true);
  const pulse = setInterval(() => {
    db.prepare(`UPDATE queue SET body=json_set(body,'$.checkpoint',?) WHERE synced=0 AND json_extract(body,'$.mode')='time'
      AND json_extract(body,'$.segments[#-1].endMs') IS NULL`).run(Date.now());
  }, 3000);
  pulse.unref();
  const syncing = new Set();

  function addImages(id, incoming) {
    const count = Number(db.prepare('SELECT COUNT(*) AS total FROM local_images WHERE task_id=?').get(id).total);
    if (!Array.isArray(incoming) || incoming.length + count > 6) throw Error('每条任务最多保存 6 张截图');
    const insert = db.prepare('INSERT INTO local_images (task_id,name,mime,content) VALUES (?,?,?,?)');
    for (const item of incoming) {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(item.mime) || typeof item.data !== 'string' || item.data.length > 11_184_812) {
        throw Error('请选择 8 MB 以内的 PNG、JPEG 或 WebP 图片');
      }
      const bytes = Buffer.from(item.data, 'base64');
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw Error('截图文件大小无效');
      insert.run(id, String(item.name).slice(0, 120), item.mime, bytes);
    }
  }

  function change(server, operation, value = {}) {
    const { person, categories } = owner(server);
    if (syncing.has(server)) throw Error('正在同步，请稍候');
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = changeTask(tasks(server), categories, operation, value, Date.now(), randomUUID);
      if (operation === 'delete') db.prepare('DELETE FROM queue WHERE id=?').run(task.id);
      else {
        put({ ...task, server, user_id: person.id });
        if (operation === 'save') {
          for (const image of value.removeImages ?? []) db.prepare('DELETE FROM local_images WHERE id=? AND task_id=?').run(image, task.id);
          addImages(task.id, value.images ?? []);
        }
      }
      db.exec('COMMIT');
      return state(server);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function sync(server) {
    if (syncing.has(server)) throw Error('正在同步，请稍候');
    syncing.add(server);
    try {
      const { person } = owner(server);
      const remote = await request(server, '/me');
      if (remote.id !== person.id) throw Error('请返回在线页面，使用创建这些记录的账号重新登录');
      pauseAll(server);
      const result = { synced: 0, failed: 0 };
      for (const task of tasks(server).filter(item => !item.synced).reverse()) {
        const form = new FormData();
        form.set('entry', JSON.stringify({ id: task.id, ownerId: person.id, record: recordData(task) }));
        for (const image of db.prepare('SELECT name,mime,content FROM local_images WHERE task_id=? ORDER BY id').all(task.id)) {
          form.append('images', new Blob([image.content], { type: image.mime }), image.name);
        }
        db.prepare('UPDATE queue SET confirming=1 WHERE id=?').run(task.id);
        try {
          await request(server, '/offline/sync', { method: 'POST', body: form });
          db.exec('BEGIN IMMEDIATE');
          try {
            db.prepare('UPDATE queue SET synced=1,confirming=0,error=? WHERE id=?').run('', task.id);
            db.prepare('DELETE FROM local_images WHERE task_id=?').run(task.id);
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
          result.synced++;
        } catch (error) {
          const ambiguous = !error.status || error.status >= 500;
          db.prepare('UPDATE queue SET error=?,confirming=? WHERE id=?')
            .run(ambiguous ? error.message + '。请重试同步以确认这条任务的结果。' : error.message, Number(ambiguous), task.id);
          result.failed++;
          if (error.status === 0 || error.status === 401) break;
        }
      }
      return { ...state(server), ...result };
    } finally { syncing.delete(server); }
  }

  return { context, remember, forget, state, summary, change, sync, pauseAll };
}

module.exports = { createOffline };
