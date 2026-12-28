const { app, BrowserWindow, dialog, ipcMain, Menu, net, screen, session } = require('electron');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { networkInterfaces } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createOffline } = require('./offline.cjs');
const { createLocalHost } = require('./local-host.cjs');

const isWindows = process.platform === 'win32';
const defaultServer = 'http://127.0.0.1:4317';
const setupFile = path.join(__dirname, 'connection.html');
const setupUrl = pathToFileURL(setupFile).href;
const offlineFile = path.join(__dirname, 'offline.html');
const offlineUrl = pathToFileURL(offlineFile).href;
const hostPanelFile = path.join(__dirname, 'host-panel.html');
const hostPanelUrl = pathToFileURL(hostPanelFile).href;
if (process.env.WORKLOG_CLIENT_DATA_DIR) app.setPath('userData', path.resolve(process.env.WORKLOG_CLIENT_DATA_DIR));
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit();
let window;
let hostWindow;
let server = defaultServer;
let connectionMode = 'remote';
let setupMode = true;
let offlineMode = false;
let offline;
let localHost;
let connectionError = '';
let fullView;

function parseAddress(input) {
  let url;
  try { url = new URL(input); }
  catch { throw new Error('请输入完整的汇总主机地址，例如 http://192.168.1.20:4317'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请只填写以 http:// 或 https:// 开头的主机地址和端口');
  }
  return url.origin;
}

function allowed(url) {
  if (setupMode) return url === setupUrl;
  if (offlineMode) return url === offlineUrl;
  try { return new URL(url).origin === server; }
  catch { return false; }
}

async function openSetup(error = '') {
  if (!window || window.isDestroyed()) return;
  setupMode = true;
  setCompact(false);
  if (offlineMode) offline?.pauseAll(server);
  offlineMode = false;
  connectionError = error;
  try { await window.loadFile(setupFile); }
  catch (err) { if (err.code !== 'ERR_ABORTED') console.error(err); }
}

async function openOffline() {
  if (!offline?.context(server)) throw new Error('请先连接汇总主机并登录一次');
  setupMode = false;
  offlineMode = true;
  await window.loadFile(offlineFile);
  return {};
}

async function connect(address, mode = connectionMode) {
  const next = parseAddress(address);
  if (mode === 'cloud' && !next.startsWith('https://')) throw Error('云端汇总地址必须以 https:// 开头。');
  let response;
  try {
    response = await net.fetch(next + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok || (await response.json()).app !== 'team-worklog') throw new Error('invalid server');
  } catch {
    throw new Error('无法连接汇总主机。请检查主机是否启动、地址是否正确，以及是否接入办公室网络。');
  }
  const folder = app.getPath('userData');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'server.json'), JSON.stringify({ server: next, mode }), 'utf8');
  if (offlineMode) offline?.pauseAll(server);
  server = next;
  connectionMode = mode;
  try {
    setupMode = false;
    offlineMode = false;
    await window.loadURL(server + '/');
  } catch (err) {
    await openSetup(err.code === 'ERR_ABORTED' ? '' : '无法打开汇总主机页面，请检查连接。');
  }
}

function fromSetup(event) {
  return setupMode && event.sender === window?.webContents && event.senderFrame?.url === setupUrl;
}

function sameWindow(event) {
  return event.sender === window?.webContents && event.senderFrame === event.sender.mainFrame;
}

function fromHostPanel(event) {
  return event.sender === hostWindow?.webContents && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === hostPanelUrl;
}

function fromOnline(event) {
  if (setupMode || offlineMode || !sameWindow(event)) return false;
  return allowed(event.senderFrame.url);
}

function fromOffline(event) { return offlineMode && sameWindow(event) && event.senderFrame.url === offlineUrl; }

function fromWorkspace(event) { return fromOnline(event) || fromOffline(event); }

function setCompact(compact) {
  if (!window || compact === Boolean(fullView)) return { compact: Boolean(fullView) };
  if (compact) {
    if (window.isFullScreen()) throw Error('请先退出全屏，再打开桌面小窗。');
    fullView = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
    const { workArea } = screen.getDisplayMatching(window.getBounds());
    if (fullView.maximized) window.unmaximize();
    window.setMinimumSize(360, 310);
    const width = Math.min(430, workArea.width);
    const height = Math.min(420, workArea.height);
    window.setBounds({ width, height, x: workArea.x + workArea.width - width - 12, y: workArea.y + 12 });
    window.setAlwaysOnTop(true);
  } else {
    const { bounds, maximized } = fullView;
    fullView = undefined;
    window.setAlwaysOnTop(false);
    window.setMinimumSize(770, 560);
    window.setBounds(bounds);
    if (maximized) window.maximize();
  }
  window.webContents.send('view:compact-changed', compact);
  return { compact };
}

function offlineAction(authorized, run) {
  return async (event, ...args) => {
    if (!authorized(event)) return { error: '当前页面无法使用此功能' };
    try { return await run(...args); }
    catch (error) { return { error: error.message }; }
  };
}

async function requestOffice(address, endpoint, init = {}) {
  const cookie = (await session.defaultSession.cookies.get({ url: address, name: 'worklog_session' }))
    .find(item => item.value);
  let response;
  try {
    response = await net.fetch(address + '/api' + endpoint, {
      ...init, headers: { ...(cookie ? { Cookie: cookie.name + '=' + cookie.value } : {}) },
      credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(init.body ? 90000 : 6000),
    });
  } catch {
    throw Object.assign(new Error('暂时连不上汇总主机，请在主机上线后重试'), { status: 0 });
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = response.status === 401 ? '请返回在线页面，使用原账号登录后再同步' :
      result.error || '汇总主机无法接收该记录，请确认主机至少已升级到 1.2.0';
    throw Object.assign(new Error(message), { status: response.status });
  }
  return result;
}

function isLocalAddress(address) {
  const hostname = new URL(address).hostname;
  return ['localhost', '127.0.0.1', '[::1]', ...Object.values(networkInterfaces()).flat().map(item => item?.address)].includes(hostname);
}

async function localManagerInfo() {
  if (!isLocalAddress(server)) throw Error('请先在汇总电脑上连接本机地址，并登录组长账号。');
  try { return await requestOffice(server, '/host-info'); }
  catch (error) {
    if (error.status === 403) throw Error('只有组长可以启用本机汇总。');
    if (error.status === 404) throw Error('请先将汇总主机升级到 1.3.0，再启用本机汇总。');
    throw error;
  }
}

function openHostPanel() {
  if (hostWindow) { hostWindow.focus(); return; }
  hostWindow = new BrowserWindow({
    parent: window, modal: true, width: 650, height: 730, autoHideMenuBar: true,
    show: !process.argv.includes('--hidden'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  hostWindow.setMenu(null);
  hostWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  hostWindow.webContents.on('will-navigate', event => event.preventDefault());
  hostWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  hostWindow.on('closed', () => { hostWindow = undefined; });
  return hostWindow.loadFile(hostPanelFile).then(() => ({}));
}

async function persistLocalRoute(address) {
  connectionMode = 'local';
  await writeFile(path.join(app.getPath('userData'), 'server.json'), JSON.stringify({ server: address, mode: 'local' }), 'utf8');
}

async function syncOnline() {
  const target = server;
  try {
    const result = await offline.sync(target);
    return { pending: result.tasks.filter(task => !task.synced).length, synced: result.synced, failed: result.failed,
      issues: result.tasks.filter(task => !task.synced && task.error).slice(0, 3).map(task => ({ title: task.title, error: task.error })) };
  } catch (error) { return { error: error.message }; }
}

ipcMain.handle('offline:remember', offlineAction(fromOnline, () => offline.remember(server)));
ipcMain.handle('offline:forget', offlineAction(fromOnline, () => offline.forget(server)));
ipcMain.handle('offline:open', offlineAction(fromOnline, openOffline));
ipcMain.handle('offline:state', offlineAction(fromOffline, () => ({ ...offline.state(server), clientVersion: app.getVersion() })));
ipcMain.handle('offline:change', offlineAction(fromOffline, (operation, value) => offline.change(server, operation, value)));
ipcMain.handle('offline:sync', offlineAction(fromOffline, () => offline.sync(server)));
ipcMain.handle('offline:summary', offlineAction(fromOnline, async () => {
  const target = server;
  const account = await requestOffice(target, '/me');
  return offline.summary(target, account.id);
}));
ipcMain.handle('offline:sync-online', offlineAction(fromOnline, syncOnline));
ipcMain.handle('offline:online', offlineAction(fromOffline, async () => { await connect(server); return {}; }));
ipcMain.handle('view:compact', offlineAction(fromWorkspace, () => ({ compact: Boolean(fullView) })));
ipcMain.handle('view:set-compact', offlineAction(fromWorkspace, compact => {
  if (typeof compact !== 'boolean') throw Error('无效的窗口模式。');
  return setCompact(compact);
}));

ipcMain.handle('host:open', offlineAction(fromOnline, async () => { await localManagerInfo(); return openHostPanel(); }));
ipcMain.handle('host:status', offlineAction(fromHostPanel, () => localHost.status()));
ipcMain.handle('host:pick', offlineAction(fromHostPanel, async () => {
  const result = await dialog.showOpenDialog(hostWindow, { properties: ['openDirectory'] });
  return result.canceled ? {} : { directory: result.filePaths[0] };
}));
ipcMain.handle('host:enable', offlineAction(fromHostPanel, async (directory, dataDir) => {
  const info = await localManagerInfo();
  const result = await localHost.register(directory, dataDir, info);
  await persistLocalRoute(result.address || server);
  return result;
}));
ipcMain.handle('host:action', offlineAction(fromHostPanel, async (operation, binding) => {
  if (!['start', 'stop', 'repair'].includes(operation)) throw Error('无效的主机操作。');
  let account = offline.context(server)?.person;
  try { account = await requestOffice(server, '/me'); }
  catch (error) {
    if (error.status !== 0 && error.status !== 401) throw error;
  }
  if (account && !account.is_admin) throw Error('仅系统管理员可管理本机汇总。');
  const result = await localHost.update(operation, binding);
  if (result.address && connectionMode === 'local') await persistLocalRoute(result.address);
  return result;
}));
ipcMain.handle('host:connect', offlineAction(fromHostPanel, async () => {
  const result = await localHost.status();
  if (result.status !== 'running') throw Error(result.issue || '请先启动本机汇总。');
  hostWindow.close();
  await connect(result.address, 'local');
  return {};
}));

ipcMain.handle('connection:info', event => fromSetup(event) ? { server, mode: connectionMode, error: connectionError, clientVersion: app.getVersion() } : null);
ipcMain.handle('connection:save', async (event, address, mode) => {
  if (!fromSetup(event) || typeof address !== 'string' || address.length > 512) return { error: '无效的主机地址' };
  try { await connect(address, mode === 'cloud' ? 'cloud' : 'remote'); return {}; }
  catch (error) { return { error: error.message }; }
});

function createWindow() {
  window = new BrowserWindow({
    title: '组务 · 工作统计', width: 1210, height: 835, minWidth: 770, minHeight: 560,
    backgroundColor: '#f5f7fb', autoHideMenuBar: false, show: !process.argv.includes('--hidden'),
    ...(isWindows ? { icon: path.join(__dirname, 'worklog.ico') } : {}),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const name of ['will-navigate', 'will-redirect']) {
    window.webContents.on(name, (event, url) => { if (!allowed(url)) event.preventDefault(); });
  }
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('close', () => { if (offlineMode) offline?.pauseAll(server); });
  window.on('closed', () => { window = undefined; fullView = undefined; });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: '应用', submenu: [
      { label: '汇总主机地址', accelerator: 'CommandOrControl+,', click: () => void openSetup() },
      ...(isWindows ? [{ label: '汇总主机管理', click: () => void openHostPanel()?.catch(error => dialog.showMessageBox(window, { message: error.message })) }] : []),
      { label: '离线记录', click: () => {
        if (!offlineMode) void openOffline().catch(error => {
          require('electron').dialog.showMessageBox(window, { message: error.message });
        });
      } },
      { label: '切换桌面小窗', accelerator: 'CommandOrControl+Shift+M', click: () => {
        if (setupMode) return;
        try { setCompact(!fullView); }
        catch (error) { void dialog.showMessageBox(window, { message: error.message }); }
      } },
      { label: '重新加载', accelerator: 'CommandOrControl+R', click: () => {
        if (setupMode) return void openSetup();
        if (offlineMode) return window?.webContents.reload();
        void connect(server).catch(error => {
          if (offline.context(server)) void openOffline();
          else void openSetup(error.message);
        });
      } },
      ...(isWindows ? [{ type: 'separator' }, { label: '退出客户端', role: 'quit' }] : []),
    ] },
    { label: '编辑', submenu: [
      { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' }, { label: '全选', role: 'selectAll' },
    ] },
  ]));
}

app.on('second-instance', () => {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});

if (firstInstance) app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_details, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  offline = createOffline(app.getPath('userData'), requestOffice);
  if (isWindows) localHost = createLocalHost(app.getPath('userData'), net.fetch);
  const supplied = process.argv.find(arg => arg.startsWith('--server-url='))?.split('=').slice(1).join('=');
  createWindow();
  try {
    const configured = supplied ? { server: supplied } : JSON.parse(await readFile(path.join(app.getPath('userData'), 'server.json'), 'utf8'));
    server = parseAddress(configured.server);
    connectionMode = configured.mode === 'cloud' || (isWindows && configured.mode === 'local') ? configured.mode : 'remote';
    if (connectionMode === 'local') {
      const managed = await localHost.update('start');
      await connect(managed.address, 'local');
    } else await connect(server);
  } catch (err) {
    if (offline.context(server)) await openOffline();
    else await openSetup(err.code === 'ENOENT' ? '' : err.message);
  }
});

app.on('window-all-closed', () => app.quit());
