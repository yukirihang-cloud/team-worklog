import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

export const PASSWORD = 'test-password-2026';
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf3YAAAAASUVORK5CYII=', 'base64');
export const record = (title, categoryId = 1, notes = '') => ({ title, categoryId, notes });

async function unusedPort() {
  const probe = createServer();
  await new Promise((ready, reject) => probe.once('error', reject).listen(0, '127.0.0.1', ready));
  const port = probe.address().port;
  await new Promise(ready => probe.close(ready));
  return port;
}

export async function environment(t) {
  const packagedHost = process.env.WORKLOG_PACKAGED_HOST;
  const entry = resolve(packagedHost || '.', 'dist-server/index.cjs');
  const executable = packagedHost ? resolve(packagedHost, 'node.exe') : process.execPath;
  const root = await mkdtemp(join(tmpdir(), 'worklog-test-'));
  const data = join(root, 'data');
  const port = await unusedPort();
  const url = 'http://127.0.0.1:' + port;
  let child;
  let logs = '';
  async function down() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const ended = new Promise(ready => child.once('exit', ready));
    child.kill();
    await ended;
  }
  t.after(async () => {
    await down();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  async function up() {
    await mkdir(data, { recursive: true });
    logs = '';
    child = spawn(executable, [entry], {
      env: { ...process.env, WORKLOG_HOST: '127.0.0.1', WORKLOG_PORT: String(port), WORKLOG_DATA_DIR: data },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
    for (let attempt = 0; attempt < 120; attempt++) {
      if (child.exitCode !== null) throw Error(logs);
      const healthy = await fetch(url + '/api/health', { signal: AbortSignal.timeout(500) }).then(response => response.ok).catch(() => false);
      if (healthy && logs.includes('汇总服务已启动')) return logs.match(/初始化码 · ([a-f0-9]+)/)?.[1];
      await sleep(50);
    }
    throw Error('测试汇总主机未启动\n' + logs);
  }
  return { root, data, url, up, down, request: (path, init) => fetch(url + '/api' + path, init) };
}

export function session(environment) {
  let cookie = '';
  async function raw(path, { body, headers, method = 'GET' } = {}) {
    const multipart = body instanceof FormData;
    const response = await environment.request(path, {
      method, body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
      headers: { ...(multipart ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    });
    const value = response.headers.get('set-cookie');
    if (value) cookie = value.split(';')[0];
    return response;
  }
  return async (path, init, status = 200) => {
    const response = await raw(path, init);
    const content = await response.arrayBuffer();
    const data = response.headers.get('content-type')?.includes('application/json') ? JSON.parse(Buffer.from(content).toString()) : Buffer.from(content);
    assert.equal(response.status, status, path + ' ' + JSON.stringify(Buffer.isBuffer(data) ? '' : data));
    return data;
  };
}

export async function team(environment, code) {
  const manager = session(environment);
  await manager('/bootstrap', { method: 'POST', body: { username: 'leader', name: '组长', password: PASSWORD, code } }, 201);
  const first = await manager('/people', { method: 'POST', body: { username: 'member1', name: '林一', password: PASSWORD } }, 201);
  const second = await manager('/people', { method: 'POST', body: { username: 'member2', name: '顾二', password: PASSWORD } }, 201);
  const firstSession = session(environment);
  const secondSession = session(environment);
  await firstSession('/login', { method: 'POST', body: { username: first.username, password: PASSWORD } });
  await secondSession('/login', { method: 'POST', body: { username: second.username, password: PASSWORD } });
  return { manager, first, second, firstSession, secondSession };
}
