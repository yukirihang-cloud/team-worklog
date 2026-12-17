import { spawnSync } from 'node:child_process';

if (process.platform !== 'darwin') {
  console.error('请在 macOS 上运行 Mac 打包命令。');
  process.exit(1);
}

const notarizationMethods = [
  ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'],
  ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'],
  ['APPLE_KEYCHAIN', 'APPLE_KEYCHAIN_PROFILE'],
];

if (!notarizationMethods.some(method => method.every(key => Boolean(process.env[key])))) {
  console.error('请先配置 Apple 公证凭据，再生成可分发的 DMG。');
  process.exit(1);
}

const result = spawnSync(process.execPath, [
  'node_modules/electron-builder/cli.js', '--mac', '--universal', '--config.forceCodeSigning=true',
], { stdio: 'inherit' });

if (result.error) throw result.error;
process.exit(result.status ?? 1);
