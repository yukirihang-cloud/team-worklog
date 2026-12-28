import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, unlinkSync, existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addDays, dayKey, dayStart, type Person, type TimeSegment, type WorkRecord } from '../src/model';

export const colors = ['#4267e7', '#129984', '#a35cd0', '#df822e', '#d45372', '#247eaf', '#707de0', '#748495'];
export { hashPassword, matchPassword } from '../scripts/credentials.cjs';
export const dir = process.env.WORKLOG_DATA_DIR || join(process.cwd(), 'data');
mkdirSync(dir, { recursive: true });
export const db = new DatabaseSync(join(dir, 'worklog.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('member','manager')), enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE, expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mutations (
    user_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE, action TEXT NOT NULL, key TEXT NOT NULL,
    created_ms INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY (user_id, action, key)
  );
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, color TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS records (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES people(id),
    category_id INTEGER NOT NULL REFERENCES categories(id), title TEXT NOT NULL, notes TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('time','share')), day TEXT, start_ms INTEGER, end_ms INTEGER, share_bp INTEGER,
    revision INTEGER NOT NULL DEFAULT 1,
    CHECK ((mode='time' AND day IS NULL AND start_ms IS NOT NULL AND share_bp IS NULL
      AND (end_ms IS NULL OR end_ms > start_ms)) OR
      (mode='share' AND day IS NOT NULL AND start_ms IS NULL AND end_ms IS NULL AND share_bp BETWEEN 1 AND 10000))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_active ON records(user_id) WHERE mode='time' AND end_ms IS NULL;
  CREATE INDEX IF NOT EXISTS record_dates ON records(user_id, day, start_ms);
  CREATE TABLE IF NOT EXISTS screenshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, record_id INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    name TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS screenshot_record ON screenshots(record_id);
`);

export class RequestError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function transaction<T>(run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 1) {
  if (db.prepare('SELECT 1 FROM people LIMIT 1').get()) {
    snapshot('before-timer-upgrade-' + new Date().toISOString().replace(/[:.]/g, '-') + '.sqlite');
  }
  transaction(() => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 1) return;
    db.exec(`
      ALTER TABLE records ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1));
      CREATE TABLE time_segments (
        id INTEGER PRIMARY KEY,
        record_id INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER CHECK(end_ms IS NULL OR end_ms > start_ms)
      );
      CREATE INDEX segments_record ON time_segments(record_id, start_ms);
      CREATE UNIQUE INDEX open_segment ON time_segments(record_id) WHERE end_ms IS NULL;
      INSERT INTO time_segments (record_id,start_ms,end_ms)
        SELECT id,start_ms,end_ms FROM records WHERE mode='time';
      PRAGMA user_version=1;
    `);
  });
}

db.exec(`CREATE TABLE IF NOT EXISTS timer_presence (
  record_id INTEGER PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  checkpoint_ms INTEGER NOT NULL
)`);

transaction(() => {
  if (!db.prepare('PRAGMA table_info(people)').all().some(column => column.name === 'view_all_reports')) {
    db.exec('ALTER TABLE people ADD COLUMN view_all_reports INTEGER NOT NULL DEFAULT 0 CHECK(view_all_reports IN (0,1))');
  }
  db.exec('CREATE TABLE IF NOT EXISTS offline_imports (user_id INTEGER NOT NULL REFERENCES people(id), local_id TEXT NOT NULL, record_id INTEGER REFERENCES records(id) ON DELETE SET NULL, PRIMARY KEY (user_id,local_id))');
  db.exec('CREATE TABLE IF NOT EXISTS service_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare("INSERT OR IGNORE INTO service_metadata VALUES ('instance_id',?)").run(randomUUID());
});

export const instanceId = String(db.prepare("SELECT value FROM service_metadata WHERE key='instance_id'").get()?.value);

if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 2) {
  if (db.prepare('SELECT 1 FROM people LIMIT 1').get()) {
    snapshot('before-teams-' + new Date().toISOString().replace(/[:.]/g, '-') + '.sqlite');
  }
  // SQLite 的分类名称原来全库唯一。重建时保留主键和记录引用。
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    transaction(() => {
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 2) return;
      // 数据库从早期计时格式恢复时，检查小组表是否已经完成迁移。
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='teams'").get()) {
        if (!db.prepare('PRAGMA table_info(people)').all().some(column => column.name === 'team_id') ||
            !db.prepare('PRAGMA table_info(categories)').all().some(column => column.name === 'team_id') ||
            !db.prepare('PRAGMA table_info(people)').all().some(column => column.name === 'is_admin')) {
          throw Error('小组表结构不完整，请核对备份。');
        }
        db.exec('PRAGMA user_version=2');
        return;
      }
      db.exec(`
        CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
        INSERT INTO teams VALUES(1,'默认小组');
        ALTER TABLE people ADD COLUMN team_id INTEGER NOT NULL DEFAULT 1 REFERENCES teams(id);
        ALTER TABLE people ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0 CHECK(is_admin IN (0,1));
        UPDATE people SET is_admin=1 WHERE id=(SELECT min(id) FROM people WHERE role='manager');
        CREATE INDEX people_team ON people(team_id,enabled,id);
        CREATE TABLE team_categories (
          id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id),
          name TEXT NOT NULL, color TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
          UNIQUE(team_id,name)
        );
        INSERT INTO team_categories SELECT id,1,name,color,enabled FROM categories;
        DROP TABLE categories;
        ALTER TABLE team_categories RENAME TO categories;
        PRAGMA user_version=2;
      `);
      if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('小组升级时发现无效数据关联，已撤销此次升级。');
    });
  } finally { db.exec('PRAGMA foreign_keys=ON'); }
}

export function seedCategories(teamId: number) {
  const insert = db.prepare('INSERT INTO categories (team_id,name,color) VALUES (?,?,?)');
  ['项目交付', '沟通协作', '日常运营', '学习研究', '其他'].forEach((name, index) => insert.run(teamId, name, colors[index]));
}

transaction(() => {
  if (!db.prepare('SELECT 1 FROM categories WHERE team_id=1 LIMIT 1').get()) seedCategories(1);
});

export function getPerson(id: number) {
  return db.prepare(`SELECT p.id, p.username, p.name, p.role, p.enabled, p.view_all_reports, p.is_admin,
    p.team_id, t.name AS team_name FROM people p JOIN teams t ON t.id=p.team_id WHERE p.id=?`).get(id) as unknown as Person | undefined;
}

const selectRecord = `SELECT r.*, p.name AS person, c.name AS category, c.color
  FROM records r JOIN people p ON r.user_id=p.id JOIN categories c ON c.id=r.category_id`;
const selectSegments = db.prepare('SELECT start_ms,end_ms FROM time_segments WHERE record_id=? ORDER BY start_ms');

function withSegments(record: WorkRecord): WorkRecord {
  return { ...record, segments: record.mode === 'time' ? selectSegments.all(record.id) as unknown as TimeSegment[] : [] };
}

export function recordDetail(id: number): WorkRecord {
  const record = db.prepare(selectRecord + ' WHERE r.id=?').get(id) as unknown as WorkRecord | undefined;
  if (!record) throw new RequestError(404, '找不到这条记录');
  const screenshots = db.prepare('SELECT id,name FROM screenshots WHERE record_id=? ORDER BY id').all(id);
  return withSegments({ ...record, screenshots: screenshots as unknown as WorkRecord['screenshots'] });
}

export function activeRecord(userId: number) {
  const active = db.prepare("SELECT id FROM records WHERE user_id=? AND mode='time' AND end_ms IS NULL").get(userId);
  return active ? recordDetail(Number(active.id)) : null;
}

export function pausedRecords(userId: number) {
  return db.prepare('SELECT id FROM records WHERE user_id=? AND paused=1 ORDER BY end_ms DESC')
    .all(userId).map(row => recordDetail(Number(row.id)));
}

export function addSegment(recordId: number, start: number, end: number | null = null) {
  db.prepare('INSERT INTO time_segments (record_id,start_ms,end_ms) VALUES (?,?,?)').run(recordId, start, end);
}

export function closeSegment(record: WorkRecord, end: number, pause: boolean) {
  const segment = record.segments.at(-1);
  if (!segment || segment.end_ms !== null) throw new RequestError(409, '这项任务当前没有在计时');
  validateTime(record.user_id, segment.start_ms, end, record.id);
  db.prepare('UPDATE time_segments SET end_ms=? WHERE record_id=? AND end_ms IS NULL').run(end, record.id);
  db.prepare('UPDATE records SET end_ms=?,paused=?,revision=revision+1 WHERE id=?').run(end, Number(pause), record.id);
  db.prepare('DELETE FROM timer_presence WHERE record_id=?').run(record.id);
}

export function recordsInRange(from: string, to: string, teamId: number, userId?: number) {
  const records = db.prepare(selectRecord + ` WHERE
    ((r.mode='share' AND r.day BETWEEN ? AND ?) OR
    EXISTS (SELECT 1 FROM time_segments s WHERE s.record_id=r.id
      AND s.start_ms < ? AND (s.end_ms IS NULL OR s.end_ms > ?)))
    AND p.team_id=? AND (? IS NULL OR r.user_id=?)
    ORDER BY COALESCE(r.start_ms,0) DESC, r.id DESC`).all(
      from, to, dayStart(addDays(to, 1)), dayStart(from), teamId, userId ?? null, userId ?? null,
    ) as unknown as WorkRecord[];
  return records.map(withSegments);
}

export function validateCategory(id: number, userId: number, current?: number) {
  if (id !== current && !db.prepare('SELECT 1 FROM categories c JOIN people p ON p.team_id=c.team_id WHERE c.id=? AND p.id=? AND c.enabled=1').get(id, userId)) {
    throw new RequestError(400, '请选择启用的分类');
  }
}

export function validateTime(userId: number, start: number, end: number, except = 0) {
  if (end <= start || end > Date.now()) throw new RequestError(400, '结束时间必须晚于开始时间，且不能晚于现在');
  if (db.prepare(`SELECT 1 FROM time_segments s JOIN records r ON r.id=s.record_id WHERE r.user_id=? AND r.id<>?
    AND s.start_ms < ? AND (s.end_ms IS NULL OR s.end_ms > ?) LIMIT 1`).get(userId, except, end, start)) {
    throw new RequestError(409, '这段时间与已有计时记录重叠');
  }
}

export function validateShare(userId: number, date: string, bps: number, except = 0) {
  if (date > dayKey()) throw new RequestError(400, '补录日期不能晚于今天');
  const total = Number(db.prepare(`SELECT COALESCE(SUM(share_bp),0) AS total
    FROM records WHERE user_id=? AND id<>? AND day=? AND mode='share'`).get(userId, except, date)?.total);
  if (total + bps > 10000) {
    throw new RequestError(409, '当天手填占比合计不能超过 100%，当前可分配 ' + (10000 - total) / 100 + '%');
  }
}

function snapshot(name: string) {
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const target = join(backupDir, name);
  if (existsSync(target)) return target;
  const temporary = target + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    db.prepare('VACUUM INTO ?').run(temporary);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return target;
}

export function makeBackup() {
  const target = snapshot('worklog-' + dayKey() + '.sqlite');
  const backupDir = join(dir, 'backups');
  const backups = readdirSync(backupDir).filter(entry => /^worklog-\d{4}-\d{2}-\d{2}\.sqlite$/.test(entry)).sort();
  for (const old of backups.slice(0, -7)) unlinkSync(join(backupDir, old));
  return target;
}
