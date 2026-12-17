import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

await build({
  entryPoints: ['server/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  outfile: 'dist-server/index.cjs',
});
await copyFile('node_modules/webp-wasm/webp_node_dec.wasm', 'dist-server/webp_node_dec.wasm');

const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const offlineScript = '<script src="/worklog-browser.js" defer></script>';
const [index, offline, worker] = await Promise.all([
  readFile('dist/index.html', 'utf8'), readFile('desktop/offline.html', 'utf8'), readFile('web/worklog-worker.js', 'utf8'),
]);
await mkdir('dist/browser-offline', { recursive: true });
await Promise.all([
  build({ entryPoints: ['web/offline-browser.mjs'], bundle: true, platform: 'browser', format: 'iife', target: 'es2022',
    outfile: 'dist/worklog-browser.js' }),
  writeFile('dist/index.html', index.replace(/<script\b/, offlineScript + '\n    <script')),
  writeFile('dist/browser-offline/index.html', offline.replace('<script src="offline.js"', offlineScript + '\n  <script src="offline.js"')),
  writeFile('dist/worklog-worker.js', worker.replace('__WORKLOG_VERSION__', version)),
  copyFile('desktop/offline.css', 'dist/browser-offline/offline.css'),
  copyFile('desktop/offline.js', 'dist/browser-offline/offline.js'),
]);
