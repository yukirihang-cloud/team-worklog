import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { get, request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import forge from 'node-forge';
import release from '../package.json' with { type: 'json' };
import { addDays, dayKey, dayStart } from '../src/model.ts';
import { environment, PASSWORD, PNG, record, team } from './harness.mjs';

const desktopPlatform = process.platform === 'win32' || process.platform === 'darwin';

async function signIn(page, username) {
  await page.getByText('在线版本 v' + release.version, { exact: true }).waitFor();
  await page.getByLabel('登录账号').fill(username);
  await page.getByLabel('密码', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('heading', { name: '今日记录' }).waitFor();
  await page.getByTitle('在线版本', { exact: true }).filter({ hasText: 'v' + release.version }).waitFor();
}

async function desktop(env, profileName, connect = false, flags = []) {
  const profile = join(env.root, profileName);
  await mkdir(profile, { recursive: true });
  const args = ['--hidden', ...flags];
  if (connect) args.push('--server-url=' + env.url);
  const executablePath = process.env.WORKLOG_PACKAGED_CLIENT;
  return electron.launch({
    args: executablePath ? args : [...args, '.'],
    executablePath: executablePath ? resolve(executablePath) : undefined,
    env: { ...process.env, WORKLOG_CLIENT_DATA_DIR: profile },
    timeout: 20000,
  });
}

test('本机主机由客户端后台启动，客户端退出后继续运行，端口冲突可修复', { timeout: 90000, skip: process.platform !== 'win32' }, async t => {
  const env = await environment(t);
  await team(env, await env.up());
  let hostFolder = process.env.WORKLOG_PACKAGED_HOST;
  if (!hostFolder) {
    hostFolder = join(env.root, 'host-files');
    await mkdir(hostFolder);
    await Promise.all([
      cp(process.execPath, join(hostFolder, 'node.exe')),
      cp('dist-server', join(hostFolder, 'dist-server'), { recursive: true }),
      cp('dist', join(hostFolder, 'dist'), { recursive: true }),
      writeFile(join(hostFolder, 'manifest.json'), JSON.stringify({ app: 'team-worklog', version: release.version })),
    ]);
  }
  const profile = 'managed-host';
  const settings = join(env.root, profile, 'local-host.json');
  let client;
  let occupied;
  let managedAddress;
  let controlToken;
  let phase = '打开主机管理';
  async function quit(client) {
    const process = client.process();
    if (process.exitCode !== null || process.signalCode !== null) return;
    const exited = once(process, 'exit');
    await client.evaluate(({ app }) => { setTimeout(() => app.quit(), 50); });
    await Promise.race([exited, sleep(6000).then(() => { throw Error('客户端没有正常退出'); })]);
  }
  try {
    client = await desktop(env, profile, true);
    const page = await client.firstWindow();
    page.setDefaultTimeout(8000);
    await signIn(page, 'leader');
    await page.getByRole('button', { name: '组长设置' }).click();
    const nextWindow = client.waitForEvent('window');
    await page.getByRole('button', { name: '汇总主机管理' }).click();
    const panel = await nextWindow;
    panel.setDefaultTimeout(8000);
    await panel.getByLabel('主机目录', { exact: true }).fill(hostFolder);
    await panel.getByLabel('自定义数据目录（选填）').fill(env.data);
    panel.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: '启用本机汇总' }).click();
    await panel.getByText('已启用本机汇总。').waitFor();
    phase = '关闭外部实例，由组务客户端启动';
    await env.down();
    await panel.getByRole('button', { name: '一键修复' }).click();
    await panel.getByText('检查完成，汇总主机已运行。').waitFor();
    const version = await env.request('/version').then(response => response.json());
    assert.equal(version.version, release.version);
    assert.equal((await env.request('/host-control/stop', { method: 'POST' })).status, 403);

    phase = '检查端口冲突和切换端口';
    occupied = createServer();
    await new Promise((ready, reject) => occupied.once('error', reject).listen(0, '127.0.0.1', ready));
    const newPort = occupied.address().port;
    await panel.getByLabel('端口', { exact: true }).fill(String(newPort));
    panel.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: '应用绑定设置' }).click();
    await panel.getByText('新端口已被占用，请选择其他端口。').waitFor();
    controlToken = JSON.parse(await readFile(settings, 'utf8')).token;
    managedAddress = env.url;
    const originalListener = await env.request('/host-control/status', { headers: { Authorization: 'Bearer ' + controlToken } });
    assert.equal(originalListener.status, 204);
    await new Promise(ready => occupied.close(ready));
    occupied = undefined;
    panel.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: '应用绑定设置' }).click();
    await panel.getByText('绑定设置已生效。').waitFor();
    managedAddress = 'http://127.0.0.1:' + newPort;
    assert.equal((await fetch(managedAddress + '/api/version').then(result => result.json())).instanceId, version.instanceId);

    phase = '关闭客户端后后台仍在线';
    await quit(client);
    client = undefined;
    assert.equal((await fetch(managedAddress + '/api/version')).status, 200);
    phase = '重新打开客户端并连接已运行的主机';
    client = await desktop(env, profile);
    const reopened = await client.firstWindow();
    await reopened.getByRole('heading', { name: /今日记录|登录组务/ }).waitFor({ timeout: 8000 });
    assert.equal((await fetch(managedAddress + '/api/version').then(result => result.json())).instanceId, version.instanceId);
    const managerToken = JSON.parse(await readFile(settings, 'utf8')).token;
    await quit(client);
    client = undefined;
    phase = '重新打开客户端后自动启动已停止的主机';
    await fetch(managedAddress + '/api/host-control/stop', { method: 'POST', headers: { Authorization: 'Bearer ' + managerToken } });
    for (let attempt = 0; attempt < 20; attempt++) {
      if (!(await fetch(managedAddress + '/api/health').catch(() => null))) break;
      await sleep(100);
    }
    client = await desktop(env, profile);
    const restarted = await client.firstWindow();
    await restarted.getByRole('heading', { name: /今日记录|登录组务/ }).waitFor({ timeout: 8000 });
    assert.equal((await fetch(managedAddress + '/api/version').then(result => result.json())).instanceId, version.instanceId);
  } catch (error) {
    throw Error(phase + '：' + error.message, { cause: error });
  } finally {
    if (occupied) await new Promise(ready => occupied.close(ready));
    const config = await readFile(settings, 'utf8').then(JSON.parse).catch(() => null);
    if (controlToken || config) {
      const urls = new Set([env.url, managedAddress, config && 'http://127.0.0.1:' + config.binding.port]);
      for (const url of urls) if (url) {
        await fetch(url + '/api/host-control/stop', {
          method: 'POST', headers: { Authorization: 'Bearer ' + (controlToken || config.token) }, signal: AbortSignal.timeout(1000),
        }).catch(() => {});
      }
    }
    if (client) await quit(client).catch(() => { client.process().kill(); });
  }
});

test('浏览器缺少 AbortSignal.timeout 时仍能登录、离线冷启动和同步截图', { timeout: 90000, skip: !desktopPlatform }, async t => {
  const env = await environment(t);
  await team(env, await env.up());
  await env.down();
  const port = new URL(env.url).port;
  const address = 'https://127.0.0.1:' + port;
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '01';
  certificate.validity.notBefore = new Date(Date.now() - 60000);
  certificate.validity.notAfter = new Date(Date.now() + 3600000);
  certificate.setSubject([{ name: 'commonName', value: '127.0.0.1' }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const pem = forge.pki.certificateToPem(certificate);
  const keyFile = join(env.root, 'test-key.pem');
  const certFile = join(env.root, 'test-cert.pem');
  await Promise.all([writeFile(certFile, pem), writeFile(keyFile, forge.pki.privateKeyToPem(keys.privateKey))]);
  const pin = createHash('sha256').update(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const packagedHost = process.env.WORKLOG_PACKAGED_HOST;
  let child;
  async function startTls() {
    child = spawn(packagedHost ? resolve(packagedHost, 'node.exe') : process.execPath,
      [resolve(packagedHost || '.', 'dist-server/index.cjs')], {
        windowsHide: true,
        env: { ...process.env, WORKLOG_PORT: port, WORKLOG_HOST: '127.0.0.1', WORKLOG_DATA_DIR: env.data,
          WORKLOG_TLS_CERT: certFile, WORKLOG_TLS_KEY: keyFile },
      });
    let healthy = false;
    for (let attempt = 0; attempt < 50 && !healthy; attempt++) {
      healthy = await new Promise(ready => {
        get(address + '/api/health', { ca: pem }, response => { response.resume(); ready(response.statusCode === 200); })
          .on('error', () => ready(false));
      });
      if (!healthy) await sleep(100);
    }
    assert.ok(healthy);
  }
  async function stopTls() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  let client;
  async function openBrowser() {
    const next = client.waitForEvent('window');
    await client.evaluate(({ BrowserWindow }) => {
      const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, partition: 'persist:test-browser' } });
      return window.loadURL('about:blank');
    });
    const page = await next;
    await page.addInitScript(() => Object.defineProperty(AbortSignal, 'timeout', { value: undefined }));
    await page.goto(address);
    return page;
  }
  try {
    await startTls();
    client = await desktop(env, 'cloud-client', false, ['--ignore-certificate-errors-spki-list=' + pin]);
    const page = await client.firstWindow();
    await page.getByLabel('连接方式').selectOption('cloud');
    await page.getByLabel('汇总主机地址').fill(env.url);
    await page.getByRole('button', { name: '连接并打开' }).click();
    await page.getByRole('alert').getByText('云端汇总地址必须以 https:// 开头。').waitFor();
    await page.getByLabel('汇总主机地址').fill(address);
    await page.getByRole('button', { name: '连接并打开' }).click();
    await signIn(page, 'leader');
    await page.getByRole('button', { name: '组长设置' }).waitFor();
    const next = client.waitForEvent('window');
    await client.evaluate(({ app, BrowserWindow }) => {
      const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false } });
      return window.loadFile(process.getBuiltinModule('node:path').join(app.getAppPath(), 'desktop', 'offline.html'));
    });
    const standalone = await next;
    await standalone.getByText(/请从组务桌面客户端的/).waitFor();
    assert.ok(await standalone.getByRole('button', { name: '一键同步' }).isDisabled());
    assert.ok(await standalone.getByRole('button', { name: '新建计时任务' }).isDisabled());

    const browser = await openBrowser();
    assert.equal(await browser.evaluate(() => Boolean(window.worklogDesktop)), false);
    await signIn(browser, 'member1');
    await browser.getByRole('button', { name: '离线记录', exact: true }).click();
    await browser.getByRole('heading', { name: '离线记录' }).waitFor();
    await browser.getByText('网页版 v' + release.version).waitFor();
    await browser.close();
    await stopTls();

    const disconnected = await openBrowser();
    await disconnected.waitForURL('**/browser-offline/');
    await disconnected.getByRole('button', { name: '新建计时任务' }).click();
    await disconnected.getByLabel('任务名称').fill('浏览器离线任务');
    await disconnected.getByLabel('工作内容').fill('浏览器关闭后保留计时和截图');
    await disconnected.locator('input[type=file]').setInputFiles([{ name: '网页版截图.png', buffer: PNG, mimeType: 'image/png' }]);
    await disconnected.getByRole('button', { name: '开始计时' }).click();
    await disconnected.getByRole('button', { name: '暂停', exact: true }).waitFor();
    await disconnected.close();

    const restored = await openBrowser();
    await restored.getByRole('heading', { name: '浏览器离线任务' }).waitFor();
    await restored.getByRole('button', { name: '继续计时' }).waitFor();
    await startTls();
    await restored.getByRole('button', { name: '返回在线' }).click();
    await restored.getByText('本机待同步 1 项').waitFor();

    const syncRoute = '**/api/offline/sync';
    let acknowledged = false;
    await restored.route(syncRoute, async route => {
      const request = route.request();
      const headers = await request.allHeaders();
      const status = await new Promise((resolve, reject) => {
        httpsRequest(request.url(), { ca: pem, method: 'POST', headers }, response => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        }).on('error', reject).end(request.postDataBuffer());
      });
      acknowledged = status === 200;
      await route.abort('connectionreset');
    });
    await restored.getByRole('button', { name: '一键同步' }).click();
    await restored.getByText(/有记录需要处理/).waitFor();
    assert.ok(acknowledged, '汇总主机应在客户端收到断线错误前写入记录');
    await restored.unroute(syncRoute);
    await restored.getByRole('button', { name: '离线记录', exact: true }).click();
    await restored.getByText(/待确认同步结果/).waitFor();
    await restored.getByRole('button', { name: '一键同步' }).click();
    await restored.getByText('已同步 1 项。', { exact: true }).waitFor();
    await restored.getByRole('button', { name: '返回在线' }).click();
    const records = await restored.evaluate(async day => (await fetch('/api/records?day=' + day)).json(), dayKey());
    assert.equal(records.records.length, 1);
    assert.equal(records.records[0].title, '浏览器离线任务');
    assert.equal(records.records[0].screenshots.length, 1);
    assert.equal(records.records[0].screenshots[0].name, '网页版截图.png');
    assert.equal(records.records[0].notes, '浏览器关闭后保留计时和截图');
  } finally {
    await client?.close();
    await stopTls();
  }
});

async function downloads(app, folder) {
  await mkdir(folder);
  await app.evaluate(({ session }, location) => {
    const path = process.getBuiltinModule('node:path');
    globalThis.verifiedDownloads = [];
    let sequence = 0;
    session.defaultSession.on('will-download', (_event, item) => {
      const file = item.getFilename();
      const target = path.join(location, (++sequence) + '-' + file);
      item.setSavePath(target);
      item.once('done', (_event, state) => globalThis.verifiedDownloads.push({ file, target, state }));
    });
  }, folder);

  return async (button, sequence) => {
    await button.click();
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await app.evaluate((_electron, index) => globalThis.verifiedDownloads[index], sequence);
      if (result) {
        assert.equal(result.state, 'completed');
        return { filename: result.file, bytes: await readFile(result.target) };
      }
      await sleep(50);
    }
    throw Error('导出文件未下载');
  };
}

test('界面验收任务编辑、截图、三种报表和导出', { timeout: 120000, skip: !desktopPlatform }, async t => {
  const env = await environment(t);
  const code = await env.up();
  const { firstSession, secondSession } = await team(env, code);
  const day = dayKey();
  const prior = addDays(day, -1);
  const memberApp = await desktop(env, 'member-ui', true);
  let managerApp;
  let phase = '连接两个客户端';
  try {
    managerApp = await desktop(env, 'manager-ui', true);
    const member = await memberApp.firstWindow();
    const manager = await managerApp.firstWindow();
    member.setDefaultTimeout(8000);
    manager.setDefaultTimeout(8000);
    const download = await downloads(managerApp, join(env.root, 'exports'));
    const errors = [];
    for (const page of [member, manager]) page.on('pageerror', error => errors.push(error.message));
    phase = '成员登录并完成计时';
    await signIn(member, 'member1');
    assert.equal(await member.getByRole('button', { name: '组长设置' }).count(), 0);
    await member.getByRole('button', { name: '开始计时', exact: true }).click();
    const begin = member.getByRole('dialog', { name: '开始计时' });
    await begin.getByLabel('任务名称').fill('整理交付计划');
    await begin.getByRole('button', { name: '开始计时', exact: true }).click();
    await member.getByText('正在计时', { exact: true }).waitFor();
    await member.getByRole('button', { name: '暂停计时' }).click();
    const paused = member.getByRole('region', { name: '已暂停的任务' });
    await paused.getByRole('button', { name: '继续计时' }).click();
    await member.getByText('正在计时', { exact: true }).waitFor();
    await member.reload();
    await paused.getByRole('button', { name: '继续计时' }).click();
    await member.getByText('正在计时', { exact: true }).waitFor();
    await member.getByRole('button', { name: '结束计时' }).click();
    await member.getByRole('cell', { name: '整理交付计划' }).waitFor();
    await member.getByRole('row').filter({ hasText: '整理交付计划' }).getByRole('button', { name: '继续计时' }).click();
    await member.getByText('正在计时', { exact: true }).waitFor();
    await member.getByRole('button', { name: '结束计时' }).click();

    phase = '手填占比并粘贴截图';
    await member.getByRole('button', { name: '手动补录' }).click();
    const manual = member.getByRole('dialog', { name: '手动补录' });
    await manual.getByLabel('任务名称').fill('整理资料截图');
    await manual.getByLabel('工作分类').selectOption('4');
    await manual.getByLabel('占当天工作比例（%）').fill('25');
    await manual.getByLabel('工作内容').fill('修订交接说明');
    await manual.evaluate(async (node, bytes) => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(bytes)], '粘贴截图.png', { type: 'image/png' }));
      node.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, [...PNG]);
    await manual.getByText('粘贴截图.png', { exact: true }).waitFor();
    await manual.getByRole('button', { name: '保存记录' }).click();
    await manual.waitFor({ state: 'hidden' });
    const manualRow = member.getByRole('row').filter({ hasText: '整理资料截图' });
    await manualRow.getByText('25%', { exact: true }).waitFor();
    await member.getByRole('row').filter({ hasText: '整理交付计划' }).getByText('75%', { exact: true }).waitFor();
    phase = '预览、替换和移除截图';
    await manualRow.getByRole('button', { name: '查看' }).click();
    const details = member.getByRole('dialog', { name: '任务详情' });
    await details.getByRole('img', { name: '粘贴截图.png' }).waitFor();
    await details.getByRole('img', { name: '粘贴截图.png' }).click();
    const preview = member.getByRole('dialog', { name: '粘贴截图.png' });
    await preview.getByRole('img').waitFor();
    assert.ok(await preview.getByRole('img').evaluate(async image => { await image.decode(); return image.naturalWidth; }));
    await preview.getByRole('button', { name: '关闭' }).click();
    const replacement = { name: '替换截图.png', mimeType: 'image/png', buffer: PNG };
    const replaceDialog = member.waitForEvent('filechooser', { timeout: 8000 });
    await details.getByRole('button', { name: '替换 粘贴截图.png' }).click();
    await (await replaceDialog).setFiles(replacement);
    await details.getByRole('img', { name: '替换截图.png' }).waitFor();
    await details.getByRole('button', { name: '删除 替换截图.png' }).click();
    await member.getByRole('button', { name: '确认删除' }).click();
    await details.getByText('暂无截图。可选择图片或直接粘贴。').waitFor();
    await details.getByRole('button', { name: '编辑任务' }).click();
    const editor = member.getByRole('dialog', { name: '编辑任务' });
    await editor.getByLabel('占当天工作比例（%）').fill('40');
    await editor.getByRole('button', { name: '保存记录' }).click();
    await manualRow.getByText('40%', { exact: true }).waitFor();

    phase = '按日期查询历史记录';
    await firstSession('/records', { method: 'POST', body: {
      ...record('昨天的运营工作', 3), mode: 'time', startMs: dayStart(prior) + 9 * 3600000, endMs: dayStart(prior) + 10 * 3600000,
    } }, 201);
    await member.getByRole('button', { name: '历史记录' }).click();
    await member.getByRole('button', { name: '前一天' }).click();
    await member.getByRole('cell', { name: '昨天的运营工作' }).waitFor();
    await secondSession('/records', { method: 'POST', body: { ...record('客户沟通', 2), mode: 'share', day, shareBp: 10000 } }, 201);

    phase = '组长查看全组报表中的成员明细';
    await signIn(manager, 'leader');
    await manager.getByRole('button', { name: '统计报表' }).click();
    await manager.getByRole('button', { name: '日报', exact: true }).click();
    await manager.getByText('沟通协作', { exact: true }).waitFor();
    await manager.locator('summary').filter({ hasText: '沟通协作' }).click();
    await manager.locator('summary').filter({ hasText: '客户沟通' }).click();
    await manager.getByRole('cell', { name: '顾二' }).waitFor();

    phase = '导出饼图、树状图和 Excel';
    await manager.getByRole('button', { name: '饼图' }).click();
    await manager.getByRole('img', { name: /饼图$/ }).waitFor();
    const pieChart = manager.locator('.chart-area canvas').first();
    await pieChart.waitFor();
    const png = await download(manager.getByRole('button', { name: '导出 PNG' }), 0);
    assert.match(png.filename, /全组日报.*\.png$/);
    assert.equal(png.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    await manager.getByRole('button', { name: '树状图' }).click();
    await manager.getByRole('img', { name: /面积树图$/ }).waitFor();
    await manager.locator('.chart-area canvas').first().waitFor();
    const tree = await download(manager.getByRole('button', { name: '导出 PNG' }), 1);
    assert.ok(tree.bytes.length > 5000);
    await manager.getByRole('button', { name: '导出 Excel' }).click();
    const excelDialog = manager.getByRole('dialog', { name: '导出 Excel' });
    const noImages = excelDialog.getByRole('radio', { name: '不带截图', exact: true });
    const withImages = excelDialog.getByRole('radio', { name: '带截图（嵌入独立分表）', exact: true });
    await noImages.waitFor();
    const originalViewport = await manager.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    for (const viewport of [originalViewport, { width: 360, height: 650 }]) {
      await manager.setViewportSize(viewport);
      const options = await excelDialog.getByRole('radio').evaluateAll(inputs => inputs.map(input => {
        const label = input.parentElement.querySelector('span');
        const range = document.createRange();
        range.selectNodeContents(label);
        const radio = input.getBoundingClientRect();
        const text = label.getBoundingClientRect();
        return { radioLeft: radio.left, textLeft: text.left, gap: text.left - radio.right, lines: range.getClientRects().length };
      }));
      assert.equal(options.length, 2);
      assert.equal(options[0].radioLeft, options[1].radioLeft);
      assert.equal(options[0].textLeft, options[1].textLeft);
      for (const option of options) assert.ok(option.gap >= 6 && option.gap <= 16 && option.lines === 1);
    }
    await manager.setViewportSize(originalViewport);
    await withImages.check();
    assert.ok(await withImages.isChecked());
    const workbook = await download(excelDialog.getByRole('button', { name: '确认导出' }), 2);
    assert.equal(workbook.bytes.subarray(0, 2).toString(), 'PK');
    assert.match(workbook.filename, /_带截图\.xlsx$/);
    await manager.getByRole('button', { name: '导出 Excel' }).click();
    await noImages.check();
    const plainWorkbook = await download(excelDialog.getByRole('button', { name: '确认导出' }), 3);
    assert.equal(plainWorkbook.bytes.subarray(0, 2).toString(), 'PK');
    assert.doesNotMatch(plainWorkbook.filename, /_带截图/);
    await manager.getByLabel('统计成员').selectOption({ label: '林一' });
    await manager.getByRole('img', { name: /林一日报.*面积树图$/ }).waitFor();
    await manager.getByRole('button', { name: '月报', exact: true }).click();
    await manager.getByRole('img', { name: /林一月报.*面积树图$/ }).waitFor();

    phase = '保存验收界面截图';
    if (process.env.WORKLOG_CAPTURE === '1') {
      await mkdir('test-results', { recursive: true });
      await manager.screenshot({ path: 'test-results/报表页面.png', timeout: 8000 });
      await member.getByRole('button', { name: '今日记录' }).click();
      await member.getByRole('row').filter({ hasText: '整理交付计划' }).waitFor();
      await member.screenshot({ path: 'test-results/今日记录.png', timeout: 8000 });
    }

    phase = '组长添加工作分类';
    await manager.getByRole('button', { name: '组长设置' }).click();
    await manager.getByRole('button', { name: '小组管理' }).click();
    await manager.getByRole('button', { name: '创建小组' }).click();
    const group = manager.getByRole('dialog', { name: '创建小组' });
    await group.getByLabel('小组名称').fill('研发组');
    await group.getByLabel('组长姓名').fill('研发组长');
    await group.getByLabel('组长登录账号').fill('devleader');
    await group.getByLabel('组长初始密码').fill(PASSWORD);
    await group.getByRole('button', { name: '创建小组' }).click();
    await manager.getByRole('cell', { name: '研发组', exact: true }).waitFor();
    await manager.getByRole('button', { name: '工作分类' }).click();
    await manager.getByRole('button', { name: '添加分类' }).click();
    const category = manager.getByRole('dialog', { name: '添加工作分类' });
    await category.getByLabel('分类名称').fill('客户支持');
    await category.getByRole('button', { name: '保存分类' }).click();
    await manager.getByRole('cell', { name: '客户支持' }).waitFor();
    assert.deepEqual(errors, []);
  } catch (error) {
    throw Error('验收步骤 · ' + phase + '\n' + error.message, { cause: error });
  } finally {
    await managerApp?.close();
    await memberApp.close();
  }
});

test('桌面客户端冷启动离线记录，重开后带截图一键同步', { timeout: 75000, skip: !desktopPlatform }, async t => {
  const env = await environment(t);
  const { firstSession } = await team(env, await env.up());
  const online = await desktop(env, 'offline-client', true);
  try {
    const page = await online.firstWindow();
    await signIn(page, 'member1');
    assert.equal(await page.evaluate(async () => await window.worklogDesktop.remember()), true);
  } finally {
    await online.close();
  }
  await env.down();
  const disconnected = await desktop(env, 'offline-client');
  try {
    const page = await disconnected.firstWindow();
    await page.getByRole('heading', { name: '离线记录' }).waitFor();
    await page.getByText('客户端 v' + release.version, { exact: true }).waitFor();
    await page.getByRole('button', { name: '桌面小窗' }).click();
    await page.getByRole('button', { name: '打开完整工作台' }).waitFor();
    assert.ok(await disconnected.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isAlwaysOnTop()));
    await page.getByRole('button', { name: '新建计时任务' }).click();
    await page.getByLabel('任务名称').fill('完全离线的任务');
    await page.getByLabel('工作内容').fill('主机停机时仍然保存');
    await page.locator('input[type=file]').setInputFiles([{ name: '本机截图.png', buffer: PNG, mimeType: 'image/png' }]);
    await page.getByRole('button', { name: '开始计时' }).click();
    await page.getByRole('button', { name: '暂停', exact: true }).waitFor();
    await page.getByRole('button', { name: '一键同步' }).click();
    await page.getByRole('status').filter({ hasText: '暂时连不上汇总主机' }).waitFor();
  } finally {
    await disconnected.close();
  }

  const persistent = await desktop(env, 'offline-client');
  try {
    const page = await persistent.firstWindow();
    await page.getByRole('heading', { name: '完全离线的任务' }).waitFor();
    await page.getByRole('button', { name: '继续计时' }).waitFor();
    await env.up();
    await page.getByRole('button', { name: '一键同步' }).click();
    await page.getByText('已同步 1 项。', { exact: true }).waitFor();
    const own = await firstSession('/records?day=' + dayKey());
    assert.equal(own.records.length, 1);
    assert.equal(own.records[0].title, '完全离线的任务');
    assert.equal(own.records[0].screenshots[0].name, '本机截图.png');
    assert.equal(own.records[0].notes, '主机停机时仍然保存');
    await page.getByRole('button', { name: '手动补录' }).click();
    await page.getByLabel('任务名称').fill('从在线页面同步');
    await page.getByLabel('占比（%）').fill('25');
    await page.getByRole('button', { name: '保存记录' }).click();
    await page.getByRole('heading', { name: '从在线页面同步' }).waitFor();
    await page.getByRole('button', { name: '返回在线' }).click();
    await page.getByRole('heading', { name: '今日记录' }).waitFor();
    await page.getByText('本机待同步 1 项').waitFor();
    await page.getByRole('button', { name: '一键同步' }).click();
    await page.getByText('已同步 1 项。', { exact: true }).waitFor();
    assert.equal((await firstSession('/records?day=' + dayKey())).records.length, 2);
  } finally {
    await persistent.close();
  }
});

test('Electron 正常关闭保存计时，重开恢复已暂停任务和草稿', { timeout: 75000, skip: !desktopPlatform }, async t => {
  const env = await environment(t);
  const code = await env.up();
  await team(env, code);
  const first = await desktop(env, 'desktop-profile');
  try {
    const page = await first.firstWindow();
    await page.getByText('客户端 v' + release.version, { exact: true }).waitFor();
    await page.getByLabel('汇总主机地址').fill(env.url);
    await page.getByRole('button', { name: '连接并打开' }).click();
    await signIn(page, 'member1');
    await page.getByRole('button', { name: '开始计时', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '开始计时' });
    await editor.getByLabel('任务名称').fill('桌面客户端任务');
    await editor.getByRole('button', { name: '开始计时' }).click();
    await page.getByText('正在计时', { exact: true }).waitFor();
    const active = () => page.evaluate(async day => (await (await fetch('/api/records?day=' + day)).json()).active, dayKey());
    const saved = await active();
    await page.getByRole('button', { name: '桌面小窗' }).click();
    await page.getByRole('button', { name: '打开完整工作台' }).waitFor();
    const bounds = await first.evaluate(({ BrowserWindow }) => {
      const primary = BrowserWindow.getAllWindows()[0];
      return { top: primary.isAlwaysOnTop(), width: primary.getBounds().width };
    });
    assert.ok(bounds.top && bounds.width <= 450);
    assert.equal((await active()).id, saved.id);
    await page.getByRole('button', { name: '打开完整工作台' }).click();
    await page.getByRole('button', { name: '桌面小窗' }).waitFor();
    assert.equal((await active()).revision, saved.revision);
    assert.equal(await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isAlwaysOnTop()), false);
    await page.getByRole('button', { name: '手动补录' }).click();
    await page.getByLabel('任务名称').fill('尚未提交的补录');
    await page.getByLabel('工作内容').fill('客户端关闭前留下的内容');
  } finally {
    await first.close();
  }

  const reopened = await desktop(env, 'desktop-profile');
  try {
    const page = await reopened.firstWindow();
    await page.getByRole('region', { name: '已暂停的任务' }).getByRole('button', { name: '桌面客户端任务' }).waitFor();
    await page.getByRole('button', { name: '手动补录' }).click();
    await page.getByText('已恢复上次填写的草稿。').waitFor();
    assert.equal(await page.getByLabel('任务名称').inputValue(), '尚未提交的补录');
    assert.equal(await page.getByLabel('工作内容').inputValue(), '客户端关闭前留下的内容');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('region', { name: '已暂停的任务' }).getByRole('button', { name: '继续计时' }).click();
    await page.getByRole('button', { name: '结束计时' }).click();
    await page.getByRole('cell', { name: '桌面客户端任务' }).waitFor();
    assert.equal(await page.getByLabel('记录日期').count(), 0);
  } finally {
    await reopened.close();
  }
});
