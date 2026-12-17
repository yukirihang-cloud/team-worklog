const { spawnSync } = require('node:child_process');
const {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} = require('node:fs');
const { isAbsolute, join, relative, resolve } = require('node:path');
const { createInterface } = require('node:readline/promises');
const { DatabaseSync } = require('node:sqlite');

const source = realpathSync(__dirname);
const files = ['dist', 'dist-server', 'README.md', 'START-HOST.cmd', 'UPDATE-HOST.cmd',
  'upgrade-host.cjs', 'MANAGE-LEADER.cmd', 'manage-leader.cjs', 'credentials.cjs', 'Node.js-LICENSE.txt', 'node.exe', 'manifest.json'];

function nested(parent, child) {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function versionOf(folder, fallback) {
  const path = join(folder, 'manifest.json');
  if (fallback && !existsSync(path)) return fallback;
  const metadata = JSON.parse(readFileSync(path, 'utf8'));
  if (metadata.app !== 'team-worklog' || !/^\d+\.\d+\.\d+$/.test(metadata.version)) throw Error('版本信息无效');
  return metadata.version;
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function checkStopped(target) {
  if (process.platform !== 'win32') return;
  const check = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; if (Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:WORKLOG_UPGRADE_TARGET_NODE }) { exit 8 }'],
  { env: { ...process.env, WORKLOG_UPGRADE_TARGET_NODE: join(target, 'node.exe') }, windowsHide: true, encoding: 'utf8' });
  if (check.status === 8) throw Error('旧汇总主机仍在运行。请先关闭旧主机的 START-HOST.cmd 窗口。');
  if (check.error || check.status !== 0) throw Error('无法确认旧汇总主机已停止：' + (check.error?.message ?? check.stderr));
}

function backupDatabase(target, backup) {
  const database = resolve(target, process.env.WORKLOG_DATA_DIR || 'data', 'worklog.sqlite');
  if (!existsSync(database)) return;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('VACUUM INTO ?').run(join(backup, 'worklog-before-upgrade.sqlite'));
  } finally { db.close(); }
}

function upgrade(path) {
  const target = realpathSync(path);
  if (nested(source, target) || nested(target, source)) throw Error('请填写另一个目录中的旧主机路径');
  if (!['START-HOST.cmd', 'node.exe', 'dist-server/index.cjs'].every(item => existsSync(join(target, item)))) {
    throw Error('请选择包含 START-HOST.cmd 和 node.exe 的旧主机目录');
  }
  const from = versionOf(target, '1.0.0');
  const to = versionOf(source);
  if (compareVersions(to, from) <= 0) throw Error('当前主机已经是 ' + from + '，请选择更新的主机包');
  checkStopped(target);

  const backupRoot = join(target, 'program-backups');
  mkdirSync(backupRoot, { recursive: true });
  if (!nested(target, realpathSync(backupRoot))) throw Error('备份目录必须位于旧主机目录内');
  const backup = mkdtempSync(join(backupRoot, 'v' + from + '-'));
  const stage = mkdtempSync(join(target, '.worklog-update-'));
  const saved = [];
  const installed = [];
  try {
    for (const file of files) cpSync(join(source, file), join(stage, file), { recursive: true });
    backupDatabase(target, backup);
    writeFileSync(join(backup, 'upgrade.txt'), from + ' -> ' + to + '\n' + new Date().toISOString() + '\n');
    for (const file of files) {
      const destination = join(target, file);
      if (existsSync(destination)) {
        renameSync(destination, join(backup, file));
        saved.push(file);
      }
      renameSync(join(stage, file), destination);
      installed.push(file);
    }
  } catch (error) {
    try {
      for (const file of installed.reverse()) renameSync(join(target, file), join(stage, file));
      for (const file of saved.reverse()) renameSync(join(backup, file), join(target, file));
    } catch (rollback) {
      throw Error('升级失败，请从 ' + backup + ' 恢复旧程序。' + rollback.message, { cause: error });
    }
    throw error;
  } finally {
    if (nested(target, stage) && stage !== target) rmSync(stage, { recursive: true, force: true });
  }
  console.log('主机已从 ' + from + ' 更新到 ' + to + '。旧程序及数据快照保存在 ' + backup);
  console.log('请重新打开旧主机目录中的 START-HOST.cmd，组员刷新客户端即可。');
}

async function main() {
  let target = process.argv[2];
  if (!target) {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try { target = (await input.question('请输入旧主机目录的完整路径：')).trim().replace(/^"|"$/g, ''); }
    finally { input.close(); }
  }
  if (target) upgrade(target);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
