const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { closeSync, openSync } = require('node:fs');
const { access, mkdir, readFile, realpath, rename, rm, writeFile } = require('node:fs/promises');
const { connect, isIP } = require('node:net');
const { networkInterfaces } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: sleep } = require('node:timers/promises');

function addresses() {
  const interfaces = Object.values(networkInterfaces()).flat().filter(item => item?.family === 'IPv4' && !item.internal);
  return [...new Set(['0.0.0.0', '127.0.0.1', ...interfaces.map(item => item.address)])];
}

function normalizeBinding(input) {
  const host = input.host === 'localhost' ? '127.0.0.1' : input.host;
  const port = Number(input.port);
  if (isIP(host) !== 4 || !addresses().includes(host)) throw Error('绑定地址不在本机，请从列表选择可用的 IPv4 地址。');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口需填写 1 到 65535 之间的整数。');
  return { host, port };
}

function addressFor(binding) {
  return 'http://' + (binding.host === '0.0.0.0' ? '127.0.0.1' : binding.host) + ':' + binding.port;
}

function canConnect(host, port) {
  return new Promise(resolve => {
    const socket = connect(port, host);
    const finish = state => { socket.destroy(); resolve(state); };
    socket.setTimeout(350, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

async function portOccupied(binding) {
  const hosts = binding.host === '0.0.0.0' ? addresses().filter(host => host !== '0.0.0.0') : [binding.host];
  return (await Promise.all(hosts.map(host => canConnect(host, binding.port)))).some(Boolean);
}

function createLocalHost(profile, request) {
  const settings = join(profile, 'local-host.json');
  let inProgress;

  async function load() {
    try { return JSON.parse(await readFile(settings, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw Error('无法读取本机汇总设置。');
    }
  }

  async function save(config) {
    const temp = settings + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(config, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(temp, settings);
    } finally { await rm(temp, { force: true }); }
  }

  async function health(binding) {
    try {
      const response = await request(addressFor(binding) + '/api/health', {
        redirect: 'error', signal: AbortSignal.timeout(800),
      });
      return response.ok ? await response.json() : null;
    } catch { return null; }
  }

  async function inspect(config) {
    let binding;
    try { binding = normalizeBinding(config.binding); }
    catch (error) { return { status: 'invalid', issue: error.message }; }
    const current = await health(binding);
    if (current?.app === 'team-worklog' && current.instanceId === config.instanceId) {
      let managed = false;
      try {
        const response = await request(addressFor(binding) + '/api/host-control/status', {
          headers: { Authorization: 'Bearer ' + config.token }, redirect: 'error', signal: AbortSignal.timeout(800),
        });
        managed = response.ok;
      } catch { /* Report the running instance even if local control is unavailable. */ }
      return { status: 'running', version: current.version, address: addressFor(binding), managed };
    }
    if (await portOccupied(binding)) {
      return { status: 'conflict', issue: current?.app === 'team-worklog'
        ? '此端口属于另一套组务数据库。请核对主机目录或选择其他端口。'
        : '端口 ' + binding.port + ' 已被其他程序占用。请选择可用端口。' };
    }
    return { status: 'stopped' };
  }

  async function status() {
    const config = await load();
    if (!config) return { status: 'unconfigured', addresses: addresses(), host: '0.0.0.0', port: 4317 };
    return { ...await inspect(config), ...config.binding, directory: config.directory, dataDir: config.dataDir,
      addresses: addresses(), log: join(profile, 'local-host.log') };
  }

  async function register(directory, dataDirectory, info) {
    const resolved = await realpath(directory);
    const dataDir = await realpath(dataDirectory || join(resolved, 'data'));
    const marker = JSON.parse(await readFile(join(resolved, 'manifest.json'), 'utf8'));
    if (marker.app !== 'team-worklog') throw Error('所选目录不是组务汇总主机目录。');
    await access(join(resolved, 'node.exe'));
    await access(join(resolved, 'dist-server/index.cjs'));
    if (info.https) throw Error('启用了服务器证书的主机请通过 HTTPS 地址连接。');
    const database = new DatabaseSync(join(dataDir, 'worklog.sqlite'), { readOnly: true });
    try {
      const id = database.prepare("SELECT value FROM service_metadata WHERE key='instance_id'").get()?.value;
      if (!id || id !== info.instanceId) throw Error('所选数据目录与当前登录的汇总主机不一致。');
    } finally { database.close(); }
    const binding = normalizeBinding(info);
    const previous = await load();
    const token = previous?.instanceId === info.instanceId ? previous.token : randomBytes(32).toString('hex');
    await save({ directory: resolved, dataDir, binding, lastGood: binding, token, instanceId: info.instanceId });
    return status();
  }

  async function launch(config) {
    const existing = await inspect(config);
    if (existing.status === 'running') return existing;
    if (existing.status !== 'stopped') throw Error(existing.issue);
    const binding = normalizeBinding(config.binding);
    await access(join(config.dataDir, 'worklog.sqlite'));
    const database = new DatabaseSync(join(config.dataDir, 'worklog.sqlite'), { readOnly: true });
    try {
      if (database.prepare("SELECT value FROM service_metadata WHERE key='instance_id'").get()?.value !== config.instanceId) {
        throw Error('本机数据目录已更换。请重新选择并验证汇总主机。');
      }
    } finally { database.close(); }
    await mkdir(profile, { recursive: true });
    const log = openSync(join(profile, 'local-host.log'), 'a');
    let startError;
    try {
      const child = spawn(join(config.directory, 'node.exe'), [join(config.directory, 'dist-server/index.cjs')], {
        cwd: config.directory, windowsHide: true, detached: true, stdio: ['ignore', log, log],
        env: { ...process.env, WORKLOG_HOST: binding.host, WORKLOG_PORT: String(binding.port), WORKLOG_DATA_DIR: config.dataDir,
          WORKLOG_HOST_CONTROL_TOKEN: config.token, WORKLOG_TLS_CERT: '', WORKLOG_TLS_KEY: '', WORKLOG_UI_DIR: '' },
      });
      child.once('error', error => { startError = error; });
      child.unref();
      for (let attempt = 0; attempt < 35 && !startError; attempt++) {
        await sleep(160);
        const current = await inspect(config);
        if (current.status === 'running') return current;
        if (current.status === 'conflict' || child.exitCode !== null) throw Error(current.issue || '汇总服务启动失败，请查看启动日志。');
      }
    } finally { closeSync(log); }
    throw Error(startError?.message || '等待汇总主机启动超时，请查看启动日志后重试。');
  }

  async function stop(config) {
    const current = await inspect(config);
    if (current.status === 'stopped') return;
    if (current.status !== 'running' || !current.managed) throw Error('此实例由其他入口启动。请关闭原运行窗口后，再用客户端启动。');
    const response = await request(current.address + '/api/host-control/stop', {
      method: 'POST', headers: { Authorization: 'Bearer ' + config.token }, redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw Error('汇总主机未接受停止请求。');
    for (let attempt = 0; attempt < 22; attempt++) {
      if (!(await portOccupied(config.binding))) return;
      await sleep(100);
    }
    throw Error('汇总主机正在停止，请稍后重试。');
  }

  function update(operation, binding) {
    if (inProgress) throw Error('汇总主机正在处理，请稍后重试。');
    const run = async () => {
      const config = await load();
      if (!config) throw Error('请先用组长账号启用本机汇总。');
      if (operation === 'stop') await stop(config);
      else if (operation === 'start') await launch(config);
      else {
        const current = await inspect(config);
        let selected = config.binding;
        if (binding) selected = normalizeBinding(binding);
        else if (current.status === 'invalid') {
          try { selected = normalizeBinding(config.lastGood); }
          catch { throw Error('上次使用的地址在本机也不可用。请选择新的绑定地址后应用设置。'); }
        }
        const next = { ...config, binding: selected };
        if (selected.host === config.binding.host && selected.port === config.binding.port) {
          await launch(config);
        } else {
          if (selected.port !== config.binding.port && await portOccupied(selected)) throw Error('新端口已被占用，请选择其他端口。');
          const wasRunning = current.status === 'running';
          if (wasRunning) await stop(config);
          try { await launch(next); }
          catch (error) {
            if (wasRunning) {
              try { await launch(config); }
              catch { throw Error(error.message + ' 原配置也无法重新启动，请查看启动日志。'); }
            }
            throw error;
          }
          await save({ ...next, lastGood: selected });
        }
      }
      return status();
    };
    inProgress = run().finally(() => { inProgress = undefined; });
    return inProgress;
  }

  return { register, status, update };
}

module.exports = { createLocalHost };
