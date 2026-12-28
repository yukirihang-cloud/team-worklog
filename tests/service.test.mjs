import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, readdir, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { unzipSync, strFromU8 } from 'fflate';
import WebSocket from 'ws';
import webp from 'webp-wasm';
import release from '../package.json' with { type: 'json' };
import { addDays, dayKey, dayStart } from '../src/model.ts';
import { environment, PASSWORD, PNG, record, session, team } from './harness.mjs';
import { updateLeader } from '../scripts/manage-leader.cjs';

test('重复启动识别已运行的组务，其他服务占用端口时报告冲突', { timeout: 15000 }, async t => {
  const env = await environment(t);
  await env.up();
  const port = new URL(env.url).port;
  const packagedHost = process.env.WORKLOG_PACKAGED_HOST;
  const entry = resolve(packagedHost || '.', 'dist-server/index.cjs');
  const executable = packagedHost ? resolve(packagedHost, 'node.exe') : process.execPath;
  const launch = () => promisify(execFile)(executable, [entry], {
    env: { ...process.env, WORKLOG_HOST: '127.0.0.1', WORKLOG_PORT: port, WORKLOG_DATA_DIR: join(env.root, 'duplicate') },
    timeout: 5000, windowsHide: true,
  });
  const repeat = await launch();
  assert.ok(repeat.stdout.includes('组务汇总主机 v' + release.version + '已经在端口 ' + port + ' 运行'));
  assert.equal((await env.request('/version').then(response => response.json())).version, release.version);

  await env.down();
  const other = createServer((_request, response) => response.writeHead(404).end());
  await new Promise((ready, reject) => other.once('error', reject).listen(Number(port), '127.0.0.1', ready));
  try {
    await assert.rejects(launch(), error => error.code === 1 && error.stderr.includes('端口 ' + port + ' 已被占用'));
  } finally {
    await new Promise(ready => other.close(ready));
  }
});

test('离线同步支持去重，报表可选嵌入截图，全组授权可撤销', { timeout: 30000 }, async t => {
  const env = await environment(t);
  const { manager, first, second, firstSession, secondSession } = await team(env, await env.up());
  const day = dayKey();
  const task = { id: randomUUID(), ownerId: first.id, record: { ...record('离线回填', 1, '自己的描述'), mode: 'share', day, shareBp: 5000 } };
  const pixel = await webp.encode({ width: 3, height: 3, data: new Uint8ClampedArray(36).fill(255) }, {});
  const multipart = () => {
    const body = new FormData();
    body.append('entry', JSON.stringify(task));
    body.append('images', new Blob([PNG], { type: 'image/png' }), '离线截图.png');
    body.append('images', new Blob([pixel], { type: 'image/webp' }), '离线截图.webp');
    return { method: 'POST', body };
  };
  await secondSession('/offline/sync', multipart(), 403);
  const imported = await firstSession('/offline/sync', multipart());
  assert.equal((await firstSession('/offline/sync', multipart())).id, imported.id);
  const stored = await firstSession('/records/' + imported.id);
  assert.equal(stored.screenshots.length, 2);
  const query = '?period=day&date=' + day + '&member=all';
  const clean = unzipSync(await manager('/reports/export' + query + '&images=0'));
  const images = unzipSync(await manager('/reports/export' + query + '&images=1'));
  assert.doesNotMatch(strFromU8(clean['xl/workbook.xml']), /工作截图/);
  assert.match(strFromU8(images['xl/workbook.xml']), /工作截图/);
  assert.equal(Object.keys(images).filter(name => /xl\/media\/.+\.png$/i.test(name)).length, 2);
  assert.match(strFromU8(images['xl/styles.xml']), /152D4E/i);
  assert.match(strFromU8(images['xl/styles.xml']), /EAF1FB/i);
  await secondSession('/reports' + query, undefined, 403);
  await manager('/people/' + second.id, { method: 'PATCH', body: { name: second.name, enabled: true, viewAllReports: true } });
  const allowed = await secondSession('/reports' + query);
  assert.ok(allowed.rows.some(row => row.title === '离线回填' && row.notes === ''));
  assert.equal((await secondSession('/report-people')).length, 3);
  await secondSession('/people', undefined, 403);
  await secondSession('/screenshots/' + stored.screenshots[0].id, undefined, 404);
  const delegated = unzipSync(await secondSession('/reports/export' + query + '&images=1'));
  assert.equal(Object.keys(delegated).filter(name => name.startsWith('xl/media/')).length, 0);
  await manager('/people/' + second.id, { method: 'PATCH', body: { name: second.name, enabled: true, viewAllReports: false } });
  await secondSession('/reports' + query, undefined, 403);
});

test('主机本地修改组长资料和重置密码保留任务并撤销旧会话', { timeout: 15000 }, async t => {
  const env = await environment(t);
  const { manager } = await team(env, await env.up());
  const leader = await manager('/me');
  const task = await manager('/records', { method: 'POST',
    body: { ...record('原组长任务'), mode: 'share', day: dayKey(), shareBp: 10000 },
  }, 201);
  const db = new DatabaseSync(join(env.data, 'worklog.sqlite'));
  let renamed;
  const newPassword = 'replacement-test-2026';
  try {
    assert.throws(() => updateLeader(db, leader, { username: 'member1' }), /该登录账号已被使用/);
    renamed = updateLeader(db, leader, { name: '新显示姓名', username: 'new-leader' });
    assert.equal(renamed.signInAgain, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM records WHERE user_id=?').get(leader.id).total, 1);
    assert.throws(() => updateLeader(db, leader, { password: newPassword }), /已被修改/);
  } finally { db.close(); }
  await manager('/me', undefined, 401);
  await manager('/login', { method: 'POST', body: { username: renamed.username, password: PASSWORD } });
  const sameLeader = await manager('/me');
  assert.equal(sameLeader.id, leader.id);
  assert.equal(sameLeader.name, renamed.name);
  const hostDb = new DatabaseSync(join(env.data, 'worklog.sqlite'));
  try { updateLeader(hostDb, sameLeader, { password: newPassword }); }
  finally { hostDb.close(); }
  await manager('/me', undefined, 401);
  await manager('/login', { method: 'POST', body: { username: renamed.username, password: PASSWORD } }, 401);
  await manager('/login', { method: 'POST', body: { username: renamed.username, password: newPassword } });
  assert.equal((await manager('/records/' + task.id)).user_id, leader.id);
});

test('客户端闪退后按最后一次确认的计时进度保存', { timeout: 25000 }, async t => {
  const env = await environment(t);
  const { firstSession } = await team(env, await env.up());
  const login = await env.request('/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'member1', password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const clientId = randomUUID();
  const socket = new WebSocket(env.url.replace('http:', 'ws:') + '/api/timer/presence?client=' + clientId, {
    headers: { Origin: env.url, Cookie: cookie },
  });
  await once(socket, 'open');
  const task = await firstSession('/timer/start', { method: 'POST', body: { ...record('闪退保护'), clientId } }, 201);
  await once(socket, 'ping');
  await sleep(400);
  const disconnectedAt = Date.now();
  socket.terminate();
  let after;
  for (let attempt = 0; attempt < 35; attempt++) {
    after = await firstSession('/records/' + task.id);
    if (after.paused) break;
    await sleep(100);
  }
  assert.equal(after.paused, 1);
  assert.ok(after.end_ms > task.start_ms);
  assert.ok(after.end_ms < disconnectedAt);
  assert.equal(after.segments[0].end_ms, after.end_ms);
});

test('暂停、续时和切换按实际计时段汇总', { timeout: 30000 }, async t => {
  const env = await environment(t);
  const { firstSession, secondSession } = await team(env, await env.up());
  const post = body => ({ method: 'POST', body });
  const version = await firstSession('/version');
  assert.deepEqual([version.version, version.apiVersion, version.minimumDesktopVersion], [release.version, 4, '1.0.0']);
  const task = await firstSession('/timer/start', post(record('可续时任务')), 201);
  const images = new FormData();
  images.append('images', new Blob([PNG], { type: 'image/png' }), '续时截图.png');
  const withImage = await firstSession('/records/' + task.id + '/screenshots', post(images));
  const paused = await firstSession('/timer/' + task.id + '/pause', post({ revision: task.revision }));
  const firstDuration = paused.segments[0].end_ms - paused.segments[0].start_ms;
  assert.equal(paused.paused, 1);
  const today = '/records?day=' + dayKey();
  assert.equal((await firstSession(today)).paused[0].id, task.id);
  assert.equal((await firstSession(today)).report.seconds, firstDuration / 1000);
  await secondSession('/timer/' + task.id + '/resume', post({ revision: paused.revision }), 404);

  const other = await firstSession('/timer/start', post(record('另一项任务')), 201);
  await firstSession('/timer/' + task.id + '/resume', post({ revision: paused.revision }), 409);
  const continued = await firstSession('/timer/' + task.id + '/resume', post({ switchFrom: other.id, revision: paused.revision }));
  assert.equal(continued.id, task.id);
  assert.equal(continued.paused, 0);
  assert.deepEqual(continued.screenshots, withImage.screenshots);
  assert.equal(continued.segments.length, 2);
  assert.equal((await firstSession(today)).report.rows.find(row => row.recordId === task.id).seconds, firstDuration / 1000);
  await firstSession('/timer/' + task.id + '/stop', post({ revision: task.revision }), 409);
  const ended = await firstSession('/timer/' + task.id + '/stop', post({ revision: continued.revision }));
  const continuedAgain = await firstSession('/timer/' + task.id + '/resume', post({ revision: ended.revision }));
  const pausedAgain = await firstSession('/timer/' + task.id + '/pause', post({ revision: continuedAgain.revision }));
  const finalized = await firstSession('/timer/' + task.id + '/stop', post({ revision: pausedAgain.revision }));
  assert.equal(finalized.paused, 0);
  assert.equal(finalized.segments.length, 3);
  assert.deepEqual(finalized.segments, pausedAgain.segments);
  const expected = finalized.segments.reduce((sum, segment) => sum + segment.end_ms - segment.start_ms, 0);
  const daily = await firstSession(today);
  assert.equal(daily.report.rows.find(row => row.recordId === task.id).seconds, expected / 1000);
  assert.ok(expected < finalized.end_ms - finalized.start_ms);
});

test('三账号权限、跨日计时、报表口径和 SQLite 备份恢复', { timeout: 30000 }, async t => {
  const env = await environment(t);
  const code = await env.up();
  assert.ok(code);
  const { manager, first, firstSession, second, secondSession } = await team(env, code);
  const day = '2025-02-12';
  const start = dayStart(day);
  const hour = 3_600_000;
  const post = (body, headers) => ({ method: 'POST', body, headers });
  const one = await firstSession('/records', post({ ...record('交付主体', 1, '验收记录'), mode: 'time', startMs: start + 9 * hour, endMs: start + 12 * hour }), 201);
  await firstSession('/records', post({ ...record('组内讨论', 2), mode: 'time', startMs: start + 13 * hour, endMs: start + 14 * hour }), 201);
  const key = { 'Idempotency-Key': randomUUID() };
  const manual = { ...record('研究补录', 4), mode: 'share', day, shareBp: 2000 };
  const withShare = await firstSession('/records', post(manual, key), 201);
  assert.equal((await firstSession('/records', post(manual, key), 201)).id, withShare.id);
  await firstSession('/records', post({ ...manual, shareBp: 9000 }), 409);
  await firstSession('/records', post({ ...record('重叠', 2), mode: 'time', startMs: start + 10 * hour, endMs: start + 12 * hour }), 409);
  await firstSession('/records', post({ ...record('倒序时间', 2), mode: 'time', startMs: start + 9 * hour, endMs: start + 8 * hour }), 400);

  const personal = await firstSession('/reports?period=day&date=' + day);
  assert.deepEqual(personal.groups.map(item => Math.round(item.proportion * 100)).sort((a, b) => b - a), [60, 20, 20]);
  assert.equal(personal.seconds, 4 * 3600);
  await secondSession('/records', post({ ...record('协作补录', 2), mode: 'share', day, shareBp: 5000 }), 201);
  await firstSession('/records', post({ ...record('次日报告', 3), mode: 'share', day: '2025-02-13', shareBp: 10000 }), 201);

  const file = new FormData();
  file.append('images', new Blob([PNG], { type: 'image/png' }), '工作截图.png');
  const imageKey = { 'Idempotency-Key': randomUUID() };
  const screenshotRecord = await firstSession('/records/' + one.id + '/screenshots', post(file, imageKey));
  const shot = screenshotRecord.screenshots[0];
  assert.equal(shot.name, '工作截图.png');
  assert.equal((await firstSession('/records/' + one.id + '/screenshots', post(file, imageKey))).screenshots.length, 1);
  assert.deepEqual(await manager('/screenshots/' + shot.id), PNG);
  await secondSession('/screenshots/' + shot.id, undefined, 404);
  await manager('/screenshots/' + shot.id, { method: 'DELETE' }, 404);
  await secondSession('/records/' + one.id, undefined, 404);
  await secondSession('/reports?period=day&date=' + day + '&member=all', undefined, 403);
  await secondSession('/reports/export?period=day&date=' + day + '&member=' + first.id, undefined, 403);
  await secondSession('/people', undefined, 403);

  const teamDay = await manager('/reports?period=day&date=' + day + '&member=all');
  assert.equal(teamDay.days, 2);
  assert.equal(teamDay.people, 2);
  assert.equal(teamDay.groups.find(item => item.name === '未分配').proportion, .25);
  assert.equal((await manager('/reports?period=day&date=' + day + '&member=' + second.id)).seconds, 0);
  const weekQuery = '?period=week&date=' + day + '&member=all';
  const week = await manager('/reports' + weekQuery);
  assert.deepEqual([week.from, week.to, week.days], ['2025-02-10', '2025-02-16', 3]);
  assert.ok(Math.abs(week.groups.find(item => item.name === '项目交付').proportion - .2) < 1e-8);
  const month = await manager('/reports?period=month&date=' + day + '&member=all');
  assert.deepEqual([month.from, month.to, month.days], ['2025-02-01', '2025-02-28', 3]);
  const xlsx = unzipSync(await manager('/reports/export' + weekQuery));
  assert.match(strFromU8(xlsx['xl/workbook.xml']), /分类汇总.*成员任务明细/);
  const allSheetXml = Object.keys(xlsx).filter(name => name.startsWith('xl/') && name.endsWith('.xml')).map(name => strFromU8(xlsx[name])).join('');
  assert.match(allSheetXml, /验收记录/);
  assert.match(allSheetXml, /未分配/);
  assert.match(strFromU8(xlsx['xl/worksheets/sheet2.xml']), /<v>0\.19[0-9]+<\/v>|<v>0\.2<\/v>/);
  const updated = await firstSession('/records/' + withShare.id, { method: 'PUT', body: { ...manual, shareBp: 2500, revision: withShare.revision } });
  assert.equal(updated.share_bp, 2500);
  await firstSession('/records/' + withShare.id, { method: 'PUT', body: { ...manual, revision: withShare.revision } }, 409);

  const running = await firstSession('/timer/start', post(record('计时 A')), 201);
  await firstSession('/timer/start', post(record('并发计时')), 409);
  const switched = await firstSession('/timer/start', post({ ...record('计时 B'), switchFrom: running.id }), 201);
  const beforeRestart = await firstSession('/records?day=' + dayKey());
  assert.equal(beforeRestart.active.id, switched.id);
  assert.ok(beforeRestart.records.some(item => item.id === running.id && item.end_ms > item.start_ms));

  await env.down();
  const yesterday = addDays(dayKey(), -1);
  const midnight = dayStart(dayKey());
  const simulatedStart = midnight - 20 * 60000;
  const simulatedEnd = Math.min(Date.now(), midnight + 15 * 60000);
  const db = new DatabaseSync(join(env.data, 'worklog.sqlite'));
  db.prepare('UPDATE records SET start_ms=? WHERE id=?').run(simulatedStart, switched.id);
  db.prepare('DELETE FROM records WHERE id=?').run(running.id);
  db.exec('DROP TABLE time_segments; ALTER TABLE records DROP COLUMN paused; PRAGMA user_version=0;');
  db.close();
  await env.up();
  const migrated = (await firstSession('/records?day=' + dayKey())).active;
  assert.equal(migrated.id, switched.id);
  assert.deepEqual(migrated.segments, [{ start_ms: simulatedStart, end_ms: null }]);
  assert.equal((await firstSession('/reports?period=day&date=' + yesterday)).pending, 1);
  await firstSession('/timer/' + switched.id + '/stop', post({}), 409);
  await firstSession('/timer/' + switched.id + '/stop', post({ endMs: simulatedEnd }));
  assert.equal((await firstSession('/reports?period=day&date=' + yesterday)).seconds, 1200);
  assert.equal((await firstSession('/reports?period=day&date=' + dayKey())).seconds, (simulatedEnd - midnight) / 1000);
  assert.equal((await firstSession('/reports?period=day&date=' + yesterday)).pending, 0);

  const backups = await readdir(join(env.data, 'backups'));
  assert.ok(backups.some(name => name.startsWith('before-timer-upgrade-')));
  const dailyBackup = backups.find(name => name.startsWith('worklog-'));
  assert.ok(dailyBackup);
  await env.down();
  const moved = join(env.root, 'old-data');
  await rename(env.data, moved);
  const backup = join(moved, 'backups', dailyBackup);
  const snapshot = new DatabaseSync(backup, { readOnly: true });
  assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(snapshot.prepare('SELECT COUNT(*) AS count FROM people').get().count, 3);
  snapshot.close();
  await mkdir(env.data);
  await copyFile(backup, join(env.data, 'worklog.sqlite'));
  await env.up();
  const restored = await manager('/reports' + weekQuery);
  assert.equal(restored.days, week.days);
  assert.equal(restored.seconds, week.seconds);
  assert.deepEqual(await manager('/screenshots/' + shot.id), PNG);
});

test('小组独立管理，统计、离线补录、截图和导出均受小组边界限制', async t => {
  const env = await environment(t);
  const { manager, first, firstSession } = await team(env, await env.up());
  const post = body => ({ method: 'POST', body });
  const leader = { name: '设计组长', username: 'designlead', password: PASSWORD };
  const group = await manager('/teams', post({ name: '设计组', leader }), 201);
  await manager('/teams', post({ name: '测试组', leader }), 409);
  assert.equal((await manager('/teams')).length, 2);
  const design = session(env);
  await design('/login', post(leader));
  await design('/teams', undefined, 403);
  await design('/host-info', undefined, 403);
  await design('/teams', post({ name: '测试组', leader }), 403);
  const user = { username: 'artist', name: '美术小王', password: PASSWORD };
  const artist = await design('/people', post({ ...user, viewAllReports: true, team_id: 1, role: 'manager' }), 201);
  assert.equal(artist.team_id, group.id);
  assert.equal(artist.role, 'member');
  const member = session(env);
  await member('/login', post(user));
  assert.equal((await design('/people')).length, 2);
  assert.equal((await manager('/people')).length, 3);
  await design('/people/' + first.id, { method: 'PATCH', body: { name: '修改', enabled: false } }, 404);
  const category = (await design('/categories'))[0];
  assert.notEqual(category.id, 1);
  await design('/categories/1', { method: 'PUT', body: { name: '跨组', color: category.color, enabled: true } }, 404);
  const day = dayKey();
  const share = { ...record('内部绘图', category.id, '内部描述'), mode: 'share', day, shareBp: 8000 };
  await firstSession('/records', post(share), 400);
  const body = new FormData();
  body.append('entry', JSON.stringify({ id: randomUUID(), ownerId: first.id, record: share }));
  await firstSession('/offline/sync', post(body), 400);
  const task = await member('/records', post(share), 201);
  const images = new FormData();
  images.append('images', new Blob([PNG], { type: 'image/png' }), '内部.png');
  const detail = await member('/records/' + task.id + '/screenshots', post(images));
  await manager('/records/' + task.id, undefined, 404);
  await manager('/screenshots/' + detail.screenshots[0].id, undefined, 404);
  await firstSession('/records', post({ ...share, categoryId: 1, title: '外组项目', notes: '' }), 201);
  for (const period of ['day', 'week', 'month']) {
    const query = '?period=' + period + '&date=' + day + '&member=';
    await manager('/reports' + query + artist.id, undefined, 404);
    await design('/reports/export' + query + first.id, undefined, 404);
    for (const viewer of [design, member]) {
      const report = await viewer('/reports' + query + 'all');
      assert.deepEqual(report.rows.map(row => row.title).sort(), ['内部绘图','未分配'].sort());
      assert.deepEqual(report.members.map(item => [item.name,item.tasks,item.days]), [['设计组长',0,0],['美术小王',1,1]]);
    }
    const other = await manager('/reports' + query + 'all');
    assert.equal(other.members.length, 3);
    assert.ok(other.rows.every(row => row.userId === first.id));
    const zip = unzipSync(await manager('/reports/export' + query + 'all&images=1'));
    assert.ok(!Object.keys(zip).some(path => path.startsWith('xl/media/')));
    const xml = Object.keys(zip).filter(k => k.endsWith('.xml')).map(k => strFromU8(zip[k])).join('');
    assert.match(xml, /成员统计/);
    assert.doesNotMatch(xml, /内部绘图|美术小王|内部描述/);
  }
});

test('旧版升级保留原账号、分类和任务，自动备份且重启可重复', async t => {
  const env = await environment(t);
  const { manager, firstSession } = await team(env, await env.up());
  const task = await firstSession('/records', { method: 'POST', body: {
    ...record('升级前任务'), mode: 'share', day: dayKey(), shareBp: 10000,
  } }, 201);
  await env.down();
  const db = new DatabaseSync(join(env.data, 'worklog.sqlite'));
  try {
    db.exec("PRAGMA foreign_keys=OFF; BEGIN; DROP INDEX people_team; ALTER TABLE people DROP COLUMN is_admin; ALTER TABLE people DROP COLUMN team_id; CREATE TABLE old_categories(id INTEGER PRIMARY KEY,name TEXT UNIQUE NOT NULL,color TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1); INSERT INTO old_categories SELECT id,name,color,enabled FROM categories; DROP TABLE categories; ALTER TABLE old_categories RENAME TO categories; DROP TABLE teams; PRAGMA user_version=1; COMMIT");
  } finally { db.close(); }
  for (let i=0;i<2;i++) {
    await env.up();
    assert.equal((await manager('/teams'))[0].members,2);
    assert.equal((await manager('/records/' + task.id)).title, '升级前任务');
    await env.down();
  }
  assert.equal((await readdir(join(env.data,'backups'))).filter(name=>name.startsWith('before-teams-')).length,1);
});
