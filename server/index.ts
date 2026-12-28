import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { join } from 'node:path';
import express, { type Request, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import { z } from 'zod';
import { version } from '../package.json';
import { canViewTeam, dateRange, dayKey, type Person, type WorkRecord } from '../src/model';
import { clientIdPattern, disconnectTimer, installPresence, recoverTimers, trackTimer } from './presence';
import { exportReport, type ReportImage } from './xlsx';
import { makeReport, summarizeMembers } from './report';
import {
  activeRecord, addSegment, closeSegment, colors, db, getPerson, hashPassword, instanceId, makeBackup, matchPassword,
  pausedRecords, recordDetail, recordsInRange,
  RequestError, seedCategories, transaction, validateCategory, validateShare, validateTime,
} from './store';

const app = express();
const prefix = express.Router();
const originCert = process.env.WORKLOG_TLS_CERT;
const originKey = process.env.WORKLOG_TLS_KEY;
const port = Number(process.env.WORKLOG_PORT || 4317);
const host = process.env.WORKLOG_HOST || '0.0.0.0';
const uiPath = process.env.WORKLOG_UI_DIR || join(__dirname, '../dist');
const cookieName = 'worklog_session';
const sessionMs = 14 * 86_400_000;
const bootstrapCode = randomBytes(8).toString('hex');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 6, fields: 0 } });
const offlineUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 6, fields: 1, fieldSize: 64 * 1024 } });
const password = z.string().min(10, '密码至少需要 10 个字符').max(128);
const identity = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_.-]{2,32}$/, '账号使用 2–32 位英文字母、数字、点、短横线或下划线'),
  name: z.string().trim().min(1, '请填写显示姓名').max(40),
  password,
});
const idSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const clientIdSchema = z.string().regex(clientIdPattern).optional();
const recordMeta = z.object({
  title: z.string().trim().min(1, '请填写任务名称').max(100),
  notes: z.string().trim().max(4000).default(''),
  categoryId: z.number().int().positive(),
});
const timeInput = z.object({ startMs: z.number().int(), endMs: z.number().int() });
const recordInput = z.discriminatedUnion('mode', [
  recordMeta.extend({ mode: z.literal('time'), ...timeInput.shape, segments: z.array(timeInput).min(1).optional() }),
  recordMeta.extend({ mode: z.literal('share'), day: z.iso.date(), shareBp: z.number().int().min(1).max(10000) }),
]);
const categoryInput = z.object({
  name: z.string().trim().min(1, '请输入分类名称').max(40),
  color: z.enum(colors as [string, ...string[]]),
  enabled: z.boolean().default(true),
});
type Input = z.infer<typeof recordInput>;
type AuthResponse = Response<unknown, { person: Person }>;

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function sessionToken(cookie?: string) {
  return cookie?.match(/(?:^|;\s*)worklog_session=([a-f0-9]{64})(?:;|$)/)?.[1];
}

function sessionPerson(cookie?: string) {
  const value = sessionToken(cookie);
  const session = value && db.prepare('SELECT user_id FROM sessions WHERE token=? AND expires>?').get(digest(value), Date.now());
  const person = session ? getPerson(Number(session.user_id)) : undefined;
  return person?.enabled ? person : undefined;
}

function issueSession(res: Response, userId: number) {
  const value = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token,user_id,expires) VALUES (?,?,?)').run(digest(value), userId, Date.now() + sessionMs);
  res.cookie(cookieName, value, { httpOnly: true, secure: Boolean(originCert), sameSite: 'strict', maxAge: sessionMs, path: '/' });
}

const authenticated: RequestHandler = (req, res, next) => {
  const person = sessionPerson(req.headers.cookie);
  if (!person) throw new RequestError(401, '请重新登录');
  res.locals.person = person;
  next();
};

const manager: RequestHandler = (_req, res, next) => {
  if (res.locals.person.role !== 'manager') throw new RequestError(403, '需要组长权限');
  next();
};

function authorizedRecord(id: number, person: Person, write = false) {
  const record = recordDetail(id);
  if (record.user_id !== person.id && (write || person.role !== 'manager' || getPerson(record.user_id)?.team_id !== person.team_id)) {
    throw new RequestError(404, '找不到这条记录');
  }
  return record;
}

function revision(record: WorkRecord, given: number) {
  if (record.revision !== given) throw new RequestError(409, '记录已在其他窗口更新，请刷新后重试');
}

function mutate<T>(req: Request, user: Person, run: () => T): T {
  return transaction(() => {
    const key = req.get('Idempotency-Key');
    if (!key) return run();
    if (!/^[0-9a-f-]{36}$/i.test(key)) throw new RequestError(400, '保存请求编号无效');
    const action = req.method + ' ' + req.path;
    const existing = db.prepare('SELECT result FROM mutations WHERE user_id=? AND action=? AND key=?').get(user.id, action, key);
    if (existing) return JSON.parse(String(existing.result)) as T;
    const result = run();
    db.prepare('INSERT INTO mutations (user_id,action,key,created_ms,result) VALUES (?,?,?,?,?)')
      .run(user.id, action, key, Date.now(), JSON.stringify(result));
    return result;
  });
}

function saveRecord(input: Input, userId: number, existing?: WorkRecord) {
  validateCategory(input.categoryId, userId, existing?.category_id);
  let segments: z.infer<typeof timeInput>[] = [];
  if (input.mode === 'time') {
    if (!input.segments && existing && existing.segments.length > 1) {
      if (input.startMs !== existing.start_ms || input.endMs !== existing.end_ms) {
        throw new RequestError(409, '该任务有多段计时，请在任务详情中逐段编辑');
      }
      segments = existing.segments.map(segment => ({ startMs: segment.start_ms, endMs: segment.end_ms! }));
    } else {
      segments = input.segments ?? [{ startMs: input.startMs, endMs: input.endMs }];
    }
    for (let index = 0; index < segments.length; index++) {
      const { startMs, endMs } = segments[index];
      if (startMs < Date.UTC(2000, 0, 1)) throw new RequestError(400, '请输入有效的开始日期');
      if (index > 0 && startMs < segments[index - 1].endMs) throw new RequestError(409, '计时段必须按先后排列，时间不能重叠');
      validateTime(userId, startMs, endMs, existing?.id);
    }
  } else {
    validateShare(userId, input.day, input.shareBp, existing?.id);
  }
  const values = [
    input.categoryId, input.title, input.notes, input.mode, input.mode === 'share' ? input.day : null,
    segments[0]?.startMs ?? null, segments.at(-1)?.endMs ?? null,
    input.mode === 'share' ? input.shareBp : null, input.mode === 'time' ? existing?.paused ?? 0 : 0,
  ] as const;
  let id: number;
  if (existing) {
    db.prepare(`UPDATE records SET category_id=?,title=?,notes=?,mode=?,day=?,start_ms=?,end_ms=?,
      share_bp=?,paused=?,revision=revision+1 WHERE id=?`).run(...values, existing.id);
    id = existing.id;
    db.prepare('DELETE FROM time_segments WHERE record_id=?').run(id);
  } else {
    const result = db.prepare(`INSERT INTO records (category_id,title,notes,mode,day,start_ms,end_ms,share_bp,paused,user_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(...values, userId);
    id = Number(result.lastInsertRowid);
  }
  for (const segment of segments) addSegment(id, segment.startMs, segment.endMs);
  return recordDetail(id);
}

function parseImage(file?: Express.Multer.File) {
  if (!file) throw new RequestError(400, '请选择一张截图');
  const bytes = file.buffer;
  let type: string;
  if (bytes.length > 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) type = 'png';
  else if (bytes.length > 12 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) type = 'jpeg';
  else if (bytes.length > 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') type = 'webp';
  else throw new RequestError(400, '截图只接受 PNG、JPEG 或 WebP 图片');
  const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8');
  const name = (decoded.includes('�') ? file.originalname : decoded).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
  return { name: name || '截图.' + type, mime: 'image/' + type, bytes };
}

function updateScreenshot(id: number, person: Person, request: Request, response: Response, action: 'add' | 'replace' | 'delete') {
  const result = mutate(request, person, () => {
    if (action === 'add') {
      authorizedRecord(id, person, true);
      const images = (request.files as Express.Multer.File[]).map(parseImage);
      if (!images.length) throw new RequestError(400, '请选择截图');
      const count = Number(db.prepare('SELECT COUNT(*) AS total FROM screenshots WHERE record_id=?').get(id)?.total);
      if (count + images.length > 6) throw new RequestError(400, '每条任务最多保存 6 张截图');
      const insert = db.prepare('INSERT INTO screenshots (record_id,name,mime,bytes) VALUES (?,?,?,?)');
      for (const image of images) insert.run(id, image.name, image.mime, image.bytes);
      return recordDetail(id);
    }
    const row = db.prepare('SELECT record_id FROM screenshots WHERE id=?').get(id);
    if (!row) throw new RequestError(404, '找不到这张截图');
    const recordId = Number(row.record_id);
    authorizedRecord(recordId, person, true);
    if (action === 'replace') {
      const image = parseImage(request.file);
      db.prepare('UPDATE screenshots SET name=?,mime=?,bytes=? WHERE id=?').run(image.name, image.mime, image.bytes, id);
    } else {
      db.prepare('DELETE FROM screenshots WHERE id=?').run(id);
    }
    return recordDetail(recordId);
  });
  response.json(result);
}

app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  next();
});
prefix.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('Origin');
    if (req.get('Sec-Fetch-Site') === 'cross-site' || (origin && origin !== req.protocol + '://' + req.get('Host'))) {
      throw new RequestError(403, '请求来源不匹配');
    }
  }
  next();
});
prefix.use(express.json({ limit: '64kb' }));
const versionInfo = { app: 'team-worklog', version, instanceId, apiVersion: 4, minimumDesktopVersion: '1.0.0', minimumOfflineDesktopVersion: '1.2.0' };
prefix.get('/health', (_req, res) => res.json(versionInfo));
prefix.get('/version', (_req, res) => res.json(versionInfo));
function localHostControl(req: Request, _res: Response, next: express.NextFunction) {
  const token = process.env.WORKLOG_HOST_CONTROL_TOKEN;
  const remote = req.socket.remoteAddress;
  const local = remote && (remote === req.socket.localAddress || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote));
  const supplied = req.get('Authorization') ?? '';
  if (!local || !token || !timingSafeEqual(Buffer.from(digest(supplied)), Buffer.from(digest('Bearer ' + token)))) {
    throw new RequestError(403, '此实例未由本机客户端管理');
  }
  next();
}
prefix.get('/host-control/status', localHostControl, (_req, res) => res.sendStatus(204));
prefix.post('/host-control/stop', localHostControl, (_req, res) => {
  recoverTimers(true);
  res.once('finish', () => setImmediate(() => process.exit(0)));
  res.sendStatus(204);
});
prefix.get('/bootstrap', (_req, res) => res.json({ required: !db.prepare('SELECT 1 FROM people LIMIT 1').get() }));
const loginLimit = rateLimit({ windowMs: 10 * 60_000, limit: 20, skipSuccessfulRequests: true, message: { error: '操作过于频繁，请稍后再试' } });
prefix.post('/bootstrap', loginLimit, (req, res) => {
  const value = identity.extend({ code: z.string() }).parse(req.body);
  if (!timingSafeEqual(Buffer.from(digest(value.code)), Buffer.from(digest(bootstrapCode)))) {
    throw new RequestError(403, '初始化码无效，请查看汇总主机的运行窗口');
  }
  const userId = transaction(() => {
    if (db.prepare('SELECT 1 FROM people LIMIT 1').get()) throw new RequestError(409, '系统已经初始化');
    return Number(db.prepare("INSERT INTO people (username,name,password,role,is_admin) VALUES (?,?,?,'manager',1)")
      .run(value.username, value.name, hashPassword(value.password)).lastInsertRowid);
  });
  issueSession(res, userId);
  res.status(201).json(getPerson(userId));
});
const unknownPasswordHash = hashPassword(randomBytes(32).toString('hex'));
prefix.post('/login', loginLimit, (req, res) => {
  const value = z.object({ username: z.string().trim().toLowerCase().max(32), password: z.string().max(128) }).parse(req.body);
  const row = db.prepare('SELECT id,password,enabled FROM people WHERE username=?').get(value.username);
  if (!matchPassword(value.password, String(row?.password ?? unknownPasswordHash)) || !row?.enabled) {
    throw new RequestError(401, '账号或密码错误');
  }
  issueSession(res, Number(row.id));
  res.json(getPerson(Number(row.id)));
});

prefix.use(authenticated);
prefix.get('/me', (_req, res: AuthResponse) => res.json(res.locals.person));
const administrator: RequestHandler = (_req, res, next) => {
  if (!res.locals.person.is_admin) throw new RequestError(403, '仅系统管理员可操作');
  next();
};
prefix.get('/host-info', administrator, (_req, res) => res.json({
  instanceId, version, host, port, https: Boolean(originCert),
}));
prefix.post('/logout', (req, res: AuthResponse) => {
  const { clientId } = z.object({ clientId: clientIdSchema }).parse(req.body ?? {});
  if (clientId) disconnectTimer(res.locals.person.id, clientId, true);
  const value = sessionToken(req.headers.cookie);
  if (value) db.prepare('DELETE FROM sessions WHERE token=?').run(digest(value));
  res.clearCookie(cookieName, { path: '/' });
  res.sendStatus(204);
});
prefix.post('/password', loginLimit, (req, res: AuthResponse) => {
  const value = z.object({ current: z.string().max(128), password }).parse(req.body);
  const id = res.locals.person.id;
  transaction(() => {
    const row = db.prepare('SELECT password FROM people WHERE id=?').get(id);
    if (!matchPassword(value.current, String(row?.password))) throw new RequestError(403, '当前密码错误');
    db.prepare('UPDATE people SET password=? WHERE id=?').run(hashPassword(value.password), id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  });
  issueSession(res, id);
  res.sendStatus(204);
});
const teamName = z.string().trim().min(1, '请填写小组名称').max(40);
const teamDirectory = `SELECT t.id,t.name,p.name AS leader,p.username,
  (SELECT count(*) FROM people m WHERE m.team_id=t.id AND m.role='member' AND m.enabled=1) AS members
  FROM teams t JOIN people p ON p.team_id=t.id AND p.role='manager'`;
prefix.get('/teams', administrator, (_req, res) => res.json(db.prepare(teamDirectory + ' ORDER BY t.id,p.id').all()));
prefix.post('/teams', administrator, (req, res) => {
  const { name, leader } = z.object({ name: teamName, leader: identity }).parse(req.body);
  const hash = hashPassword(leader.password);
  const id = transaction(() => {
    if (db.prepare('SELECT 1 FROM teams WHERE name=?').get(name)) throw new RequestError(409, '该小组名称已存在');
    if (db.prepare('SELECT 1 FROM people WHERE username=?').get(leader.username)) throw new RequestError(409, '该账号已存在');
    const teamId = Number(db.prepare('INSERT INTO teams(name) VALUES(?)').run(name).lastInsertRowid);
    db.prepare("INSERT INTO people (username,name,password,role,team_id) VALUES (?,?,?,'manager',?)")
      .run(leader.username, leader.name, hash, teamId);
    seedCategories(teamId);
    return teamId;
  });
  res.status(201).json(db.prepare(teamDirectory + ' WHERE t.id=?').get(id));
});
prefix.patch('/teams/:id', administrator, (req, res) => {
  const id = idSchema.parse(req.params.id);
  const { name } = z.object({ name: teamName }).parse(req.body);
  if (db.prepare('SELECT 1 FROM teams WHERE name=? AND id<>?').get(name, id)) throw new RequestError(409, '该小组名称已存在');
  if (!db.prepare('UPDATE teams SET name=? WHERE id=?').run(name, id).changes) throw new RequestError(404, '找不到该小组');
  res.json(db.prepare(teamDirectory + ' WHERE t.id=?').get(id));
});
prefix.get('/categories', (_req, res) => res.json(db.prepare('SELECT * FROM categories WHERE team_id=? ORDER BY enabled DESC,id').all(res.locals.person.team_id)));
prefix.get('/people', manager, (_req, res) => res.json(db.prepare(
  'SELECT id,username,name,role,enabled,view_all_reports FROM people WHERE team_id=? ORDER BY enabled DESC,id').all(res.locals.person.team_id)));
prefix.get('/report-people', (_req, res: AuthResponse) => {
  const person = res.locals.person;
  res.json(canViewTeam(person) ? reportPeople(person.team_id) :
    [{ id: person.id, name: person.name, enabled: person.enabled }]);
});
prefix.post('/people', manager, (req, res) => {
  const value = identity.extend({ viewAllReports: z.boolean().default(false) }).parse(req.body);
  if (db.prepare('SELECT 1 FROM people WHERE username=?').get(value.username)) throw new RequestError(409, '该账号已存在');
  const inserted = db.prepare("INSERT INTO people (username,name,password,role,view_all_reports,team_id) VALUES (?,?,?,'member',?,?)")
    .run(value.username, value.name, hashPassword(value.password), Number(value.viewAllReports), res.locals.person.team_id);
  res.status(201).json(getPerson(Number(inserted.lastInsertRowid)));
});
prefix.patch('/people/:id', manager, (req, res) => {
  const id = idSchema.parse(req.params.id);
  const value = z.object({ name: identity.shape.name, enabled: z.boolean(), password: password.optional(), viewAllReports: z.boolean().optional() }).parse(req.body);
  const existing = getPerson(id);
  if (!existing || existing.role !== 'member' || existing.team_id !== res.locals.person.team_id) throw new RequestError(404, '找不到可编辑的成员账号');
  transaction(() => {
    db.prepare('UPDATE people SET name=?,enabled=?,password=COALESCE(?,password),view_all_reports=COALESCE(?,view_all_reports) WHERE id=?')
      .run(value.name, Number(value.enabled), value.password ? hashPassword(value.password) : null,
        value.viewAllReports === undefined ? null : Number(value.viewAllReports), id);
    if (!value.enabled || value.password) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  });
  res.json(getPerson(id));
});
prefix.post('/categories', manager, (req, res) => {
  const value = categoryInput.parse(req.body);
  const teamId = res.locals.person.team_id;
  if (db.prepare('SELECT 1 FROM categories WHERE team_id=? AND name=?').get(teamId, value.name)) throw new RequestError(409, '该分类已存在');
  const result = db.prepare('INSERT INTO categories (team_id,name,color,enabled) VALUES (?,?,?,?)').run(teamId, value.name, value.color, Number(value.enabled));
  res.status(201).json(db.prepare('SELECT * FROM categories WHERE id=?').get(result.lastInsertRowid));
});
prefix.put('/categories/:id', manager, (req, res) => {
  const id = idSchema.parse(req.params.id);
  const value = categoryInput.parse(req.body);
  const teamId = res.locals.person.team_id;
  if (db.prepare('SELECT 1 FROM categories WHERE team_id=? AND name=? AND id<>?').get(teamId, value.name, id)) throw new RequestError(409, '该分类已存在');
  const result = db.prepare('UPDATE categories SET name=?,color=?,enabled=? WHERE id=? AND team_id=?').run(value.name, value.color, Number(value.enabled), id, teamId);
  if (!result.changes) throw new RequestError(404, '找不到该分类');
  res.json(db.prepare('SELECT * FROM categories WHERE id=?').get(id));
});
prefix.get('/records', (req, res: AuthResponse) => {
  const date = z.iso.date().parse(req.query.day ?? dayKey());
  const userId = res.locals.person.id;
  const records = recordsInRange(date, date, res.locals.person.team_id, userId);
  const report = makeReport(records, date, date);
  const displayed = new Set(report.rows.map(row => row.recordId));
  res.json({ active: activeRecord(userId), paused: pausedRecords(userId),
    records: records.filter(row => displayed.has(row.id)).map(row => recordDetail(row.id)), report });
});
prefix.get('/records/:id', (req, res: AuthResponse) => res.json(authorizedRecord(idSchema.parse(req.params.id), res.locals.person)));

function finishForSwitch(userId: number, switchFrom: number | undefined, now: number) {
  const active = activeRecord(userId);
  if (active?.id !== switchFrom) throw new RequestError(409, '正在计时的任务已变化，请刷新后重试');
  if (!active) return;
  if (dayKey(active.segments.at(-1)!.start_ms) !== dayKey(now)) {
    throw new RequestError(409, '请先确认跨日任务的结束时间');
  }
  closeSegment(active, now, false);
}

prefix.post('/timer/start', (req, res: AuthResponse) => {
  const value = recordMeta.extend({ switchFrom: z.number().int().positive().optional(), clientId: clientIdSchema }).parse(req.body);
  const userId = res.locals.person.id;
  const record = mutate(req, res.locals.person, () => {
    validateCategory(value.categoryId, userId);
    const now = Date.now();
    finishForSwitch(userId, value.switchFrom, now);
    const inserted = db.prepare("INSERT INTO records (user_id,category_id,title,notes,mode,start_ms) VALUES (?,?,?,?,'time',?)")
      .run(userId, value.categoryId, value.title, value.notes, now);
    const id = Number(inserted.lastInsertRowid);
    addSegment(id, now);
    trackTimer(id, value.clientId, now);
    return recordDetail(id);
  });
  res.status(201).json(record);
});
prefix.post('/timer/:id/resume', (req, res: AuthResponse) => {
  const value = z.object({ switchFrom: z.number().int().positive().optional(), revision: z.number().int().positive(), clientId: clientIdSchema }).parse(req.body);
  const id = idSchema.parse(req.params.id);
  const record = mutate(req, res.locals.person, () => {
    const existing = authorizedRecord(id, res.locals.person, true);
    revision(existing, value.revision);
    if (existing.mode !== 'time' || existing.end_ms === null) throw new RequestError(409, '请选择一项已暂停或已结束的计时任务');
    const now = Date.now();
    if (existing.end_ms > now) throw new RequestError(409, '主机时间早于上一段结束时间，请检查主机时钟');
    finishForSwitch(existing.user_id, value.switchFrom, now);
    db.prepare('UPDATE records SET end_ms=NULL,paused=0,revision=revision+1 WHERE id=?').run(id);
    addSegment(id, now);
    trackTimer(id, value.clientId, now);
    return recordDetail(id);
  });
  res.json(record);
});

prefix.post(['/timer/:id/stop', '/timer/:id/pause'], (req, res: AuthResponse) => {
  const pause = req.path.endsWith('/pause');
  const value = z.object({ endMs: z.number().int().optional(), revision: z.number().int().positive().optional() }).parse(req.body ?? {});
  const id = idSchema.parse(req.params.id);
  const record = mutate(req, res.locals.person, () => {
    const existing = authorizedRecord(id, res.locals.person, true);
    if (value.revision !== undefined) revision(existing, value.revision);
    if (existing.mode !== 'time') throw new RequestError(409, '此任务没有计时记录');
    if (existing.end_ms !== null) {
      if (pause && !existing.paused) throw new RequestError(409, '此任务已结束计时');
      if (!pause && existing.paused) {
        db.prepare('UPDATE records SET paused=0,revision=revision+1 WHERE id=?').run(id);
        return recordDetail(id);
      }
      return existing;
    }
    if (value.endMs === undefined && dayKey(existing.segments.at(-1)!.start_ms) !== dayKey()) {
      throw new RequestError(409, pause ? '请确认跨日任务的暂停时间' : '请确认跨日任务的结束时间');
    }
    closeSegment(existing, value.endMs ?? Date.now(), pause);
    return recordDetail(id);
  });
  res.json(record);
});
prefix.post('/timer/disconnect', (req, res: AuthResponse) => {
  const clientId = z.string().regex(clientIdPattern).parse(req.body?.clientId);
  disconnectTimer(res.locals.person.id, clientId, true);
  res.sendStatus(204);
});
prefix.post('/records', (req, res: AuthResponse) => {
  const value = recordInput.parse(req.body);
  res.status(201).json(mutate(req, res.locals.person, () => saveRecord(value, res.locals.person.id)));
});
prefix.post('/offline/sync', offlineUpload.array('images', 6), (req, res: AuthResponse) => {
  const body = z.object({ id: z.uuid(), ownerId: z.number().int().positive(), instanceId: z.string().optional(),
    record: recordInput }).parse(JSON.parse(String(req.body?.entry)));
  const user = res.locals.person;
  if (body.ownerId !== user.id) throw new RequestError(403, '请使用创建这些记录的账号同步');
  if (body.instanceId && body.instanceId !== instanceId) throw new RequestError(403, '请连接保存记录时使用的汇总主机');
  const result = transaction(() => {
    const existing = db.prepare('SELECT record_id FROM offline_imports WHERE user_id=? AND local_id=?').get(user.id, body.id);
    if (existing) return { id: existing.record_id };
    const images = (req.files as Express.Multer.File[] ?? []).map(parseImage);
    const record = saveRecord(body.record, user.id);
    const insert = db.prepare('INSERT INTO screenshots (record_id,name,mime,bytes) VALUES (?,?,?,?)');
    for (const image of images) insert.run(record.id, image.name, image.mime, image.bytes);
    db.prepare('INSERT INTO offline_imports (user_id,local_id,record_id) VALUES (?,?,?)').run(user.id, body.id, record.id);
    return { id: record.id };
  });
  res.json(result);
});
prefix.put('/records/:id', (req, res: AuthResponse) => {
  const value = recordInput.parse(req.body);
  const version = z.number().int().positive().parse(req.body.revision);
  const id = idSchema.parse(req.params.id);
  res.json(mutate(req, res.locals.person, () => {
    const existing = authorizedRecord(id, res.locals.person, true);
    revision(existing, version);
    if (existing.mode === 'time' && existing.end_ms === null) throw new RequestError(409, '请先结束计时');
    return saveRecord(value, existing.user_id, existing);
  }));
});
prefix.delete('/records/:id', (req, res: AuthResponse) => {
  const id = idSchema.parse(req.params.id);
  const version = idSchema.parse(req.query.revision);
  transaction(() => {
    const existing = authorizedRecord(id, res.locals.person, true);
    revision(existing, version);
    db.prepare('DELETE FROM records WHERE id=?').run(id);
  });
  res.sendStatus(204);
});
prefix.post('/records/:id/screenshots', upload.array('images', 6), (req, res: AuthResponse) =>
  updateScreenshot(idSchema.parse(req.params.id), res.locals.person, req, res, 'add'));
prefix.get('/screenshots/:id', (req, res: AuthResponse) => {
  const row = db.prepare('SELECT record_id,mime,bytes FROM screenshots WHERE id=?').get(idSchema.parse(req.params.id));
  if (!row) throw new RequestError(404, '找不到这张截图');
  authorizedRecord(Number(row.record_id), res.locals.person);
  res.set('Content-Type', String(row.mime)).send(Buffer.from(row.bytes as Uint8Array));
});
prefix.put('/screenshots/:id', upload.single('image'), (req, res: AuthResponse) =>
  updateScreenshot(idSchema.parse(req.params.id), res.locals.person, req, res, 'replace'));
prefix.delete('/screenshots/:id', (req, res: AuthResponse) =>
  updateScreenshot(idSchema.parse(req.params.id), res.locals.person, req, res, 'delete'));

function reportPeople(teamId: number) {
  return db.prepare('SELECT id,name,enabled FROM people WHERE team_id=? ORDER BY enabled DESC,id').all(teamId) as unknown as import('../src/model').ReportPerson[];
}

function reportFor(req: Request, person: Person) {
  const query = z.object({ period: z.enum(['day', 'week', 'month']), date: z.iso.date(), member: z.union([z.literal('all'), idSchema]).optional() }).parse(req.query);
  let userId: number | undefined = person.id;
  if (query.member && query.member !== person.id) {
    if (!canViewTeam(person)) throw new RequestError(403, '没有查看其他组员统计的权限');
    userId = query.member === 'all' ? undefined : query.member;
    if (userId && getPerson(userId)?.team_id !== person.team_id) throw new RequestError(404, '找不到该成员');
  }
  const { from, to } = dateRange(query.period, query.date);
  const records = recordsInRange(from, to, person.team_id, userId);
  const report = makeReport(records, from, to);
  if (userId === undefined) report.members = summarizeMembers(report, reportPeople(person.team_id), records);
  if (person.role !== 'manager') for (const row of report.rows) if (row.userId !== person.id) row.notes = '';
  return report;
}
prefix.get('/reports', (req, res: AuthResponse) => res.json(reportFor(req, res.locals.person)));
prefix.get('/reports/export', async (req, res: AuthResponse) => {
  const report = reportFor(req, res.locals.person);
  const includeImages = z.enum(['0', '1']).parse(req.query.images ?? '0') === '1';
  const images: ReportImage[] = [];
  if (includeImages) {
    const user = res.locals.person;
    const visited = new Set<number>();
    const list = db.prepare('SELECT id,name,mime,length(bytes) AS size FROM screenshots WHERE record_id=? ORDER BY id');
    const getBytes = db.prepare('SELECT bytes FROM screenshots WHERE id=?');
    let total = 0;
    for (const row of report.rows) {
      if (row.recordId === null || visited.has(row.recordId) || (user.role !== 'manager' && row.userId !== user.id)) continue;
      visited.add(row.recordId);
      for (const shot of list.all(row.recordId)) {
        total += Number(shot.size);
        if (total > 128 * 1024 * 1024) throw new RequestError(413, '本次截图超过 128 MB，请缩小报表范围后导出');
        const bytes = getBytes.get(shot.id)?.bytes as Uint8Array | undefined;
        if (bytes) images.push({ row, name: String(shot.name), mime: String(shot.mime), bytes });
      }
    }
  }
  const buffer = await exportReport(report, includeImages ? images : undefined, res.locals.person.team_name);
  const name = res.locals.person.team_name + '_工作报表_' + report.from + '_' + report.to + '.xlsx';
  res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buffer);
});
prefix.use((_req, _res, next) => next(new RequestError(404, '找不到该接口')));
app.use('/api', prefix);
app.use(express.static(uiPath));
app.get('/', (_req, res) => res.sendFile(join(uiPath, 'index.html')));
app.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
  if (error instanceof RequestError) return res.status(error.status).json({ error: error.message });
  if (error instanceof z.ZodError) {
    const message = error.issues[0]?.message;
    return res.status(400).json({ error: message && /[\u4e00-\u9fff]/.test(message) ? message : '请检查日期、时间或表单内容' });
  }
  if (error instanceof multer.MulterError) return res.status(400).json({ error: '单张截图最多 8 MB，每条任务最多 6 张' });
  if (error instanceof SyntaxError) return res.status(400).json({ error: '请求内容无效' });
  console.error(error);
  res.status(500).json({ error: '汇总主机暂时无法保存，请稍后重试' });
});

function dailyMaintenance() {
  try {
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    db.prepare('DELETE FROM mutations WHERE created_ms<?').run(Date.now() - sessionMs);
    const exists = db.prepare('SELECT 1 FROM people LIMIT 1').get();
    if (exists) makeBackup();
  } catch (error) {
    console.error('定时备份失败', error);
  }
}

if (Boolean(originCert) !== Boolean(originKey)) throw new Error('WORKLOG_TLS_CERT 和 WORKLOG_TLS_KEY 必须同时设置');
const listener = originCert && originKey ? httpsServer({ cert: readFileSync(originCert), key: readFileSync(originKey) }, app) : httpServer(app);
installPresence(listener, Boolean(originCert), sessionPerson);
listener.on('error', async (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    const address = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
    const hostname = address.includes(':') ? '[' + address + ']' : address;
    try {
      const response = await fetch((originCert ? 'https://' : 'http://') + hostname + ':' + port + '/api/health', {
        redirect: 'error', signal: AbortSignal.timeout(1200),
      });
      const current = response.ok ? await response.json() : null;
      if (current?.app === versionInfo.app) {
        const label = typeof current.version === 'string' && /^\d+\.\d+\.\d+$/.test(current.version) ? ' v' + current.version : '';
        console.log('组务汇总主机' + label + '已经在端口 ' + port + ' 运行。可以直接打开组务客户端。');
        return;
      }
    } catch { /* The service on this port could not be identified. */ }
    console.error('端口 ' + port + ' 已被占用，组务无法启动。请确认现有服务或检查主机端口设置。');
    process.exitCode = 1;
    return;
  }
  console.error('无法启动汇总服务，请检查端口和绑定地址。', error.message);
  process.exitCode = 1;
});
listener.listen(port, host, () => {
  recoverTimers(true);
  console.log('工作统计汇总服务已启动 · v' + version + ' · ' + (originCert ? 'https' : 'http') + '://' + host + ':' + port);
  if (!db.prepare('SELECT 1 FROM people LIMIT 1').get()) console.log('首次设置初始化码 · ' + bootstrapCode);
  dailyMaintenance();
});
setInterval(dailyMaintenance, 60 * 60_000).unref();
