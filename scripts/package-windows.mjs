import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { zipSync } from 'fflate';

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请使用 Windows x64 主机打包');

function run(command, args) {
  const child = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(command + ' 退出码 ' + child.status);
}

run(process.execPath, ['node_modules/electron/install.js']);
run(process.execPath, ['node_modules/electron-builder/cli.js', '--win', '--x64',
  '--config.electronDist=' + resolve('node_modules/electron/dist')]);

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const hostDir = resolve('release', 'TeamWorklog-Host-' + version);
mkdirSync(hostDir, { recursive: true });
cpSync(process.execPath, join(hostDir, 'node.exe'));
const inputs = ['dist', 'dist-server', 'README.md', 'START-HOST.cmd', 'UPDATE-HOST.cmd', 'MANAGE-LEADER.cmd'];
for (const entry of inputs) {
  cpSync(entry, join(hostDir, entry), { recursive: true });
}
cpSync(join(dirname(process.execPath), 'LICENSE'), join(hostDir, 'Node.js-LICENSE.txt'));
cpSync('scripts/upgrade-host.cjs', join(hostDir, 'upgrade-host.cjs'));
cpSync('scripts/manage-leader.cjs', join(hostDir, 'manage-leader.cjs'));
cpSync('scripts/credentials.cjs', join(hostDir, 'credentials.cjs'));
writeFileSync(join(hostDir, 'manifest.json'), JSON.stringify({ app: 'team-worklog', version }, null, 2) + '\n');
const archive = join(dirname(hostDir), 'TeamWorklog-Host-' + version + '-win-x64.zip');
const files = {};
function add(relativePath) {
  const entry = join(hostDir, relativePath);
  if (statSync(entry).isDirectory()) {
    for (const child of readdirSync(entry)) add(relativePath + '/' + child);
  } else {
    files['TeamWorklog-Host/' + relativePath] = readFileSync(entry);
  }
}
for (const entry of ['node.exe', 'Node.js-LICENSE.txt', ...inputs, 'manifest.json', 'upgrade-host.cjs', 'manage-leader.cjs', 'credentials.cjs']) add(entry);
writeFileSync(archive, zipSync(files, { level: 5 }));
