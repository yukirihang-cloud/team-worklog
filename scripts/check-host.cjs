const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { version } = require('./manifest.json');

async function unusedPort() {
  const probe = createServer();
  const ready = once(probe, 'listening');
  probe.listen(0, '127.0.0.1');
  await ready;
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function check() {
  const port = await unusedPort();
  const data = await mkdtemp(join(tmpdir(), 'worklog-startup-check-'));
  const child = spawn(process.execPath, [join(__dirname, 'dist-server', 'index.cjs')], {
    cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, WORKLOG_HOST: '127.0.0.1', WORKLOG_PORT: String(port), WORKLOG_DATA_DIR: data,
      WORKLOG_TLS_CERT: '', WORKLOG_TLS_KEY: '', WORKLOG_UI_DIR: '' },
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  let output = '';
  let startupError;
  child.once('error', error => { startupError = error; });
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.resume();
  try {
    for (let attempt = 0; !output.includes('汇总服务已启动'); attempt++) {
      if (startupError) throw startupError;
      if (child.exitCode !== null) throw Error('组务启动失败，退出码 ' + child.exitCode);
      if (attempt === 60) throw Error('等待汇总服务启动超时。');
      await sleep(150);
    }
    const origin = 'http://127.0.0.1:' + port;
    const paths = ['/api/health', '/', '/browser-offline/'];
    const responses = await Promise.all(paths.map(path => fetch(origin + path, { signal: AbortSignal.timeout(3000) })));
    const health = await responses[0].json();
    if (health.app !== 'team-worklog' || health.version !== version || responses.some(response => !response.ok)) {
      throw Error('版本检查或网页入口检查失败。');
    }
    console.log('组务 ' + version + ' 自检通过，汇总 API、在线工作台和离线入口均可访问。');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(data, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

check().catch(error => { console.error(error.message); process.exitCode = 1; });
