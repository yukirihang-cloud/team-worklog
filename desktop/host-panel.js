const panel = window.hostPanel;
const byId = id => document.getElementById(id);
const statuses = { running: '运行中', stopped: '已停止', conflict: '端口冲突', invalid: '绑定配置有误' };
let current;
let busy = false;

function feedback(message = '', failed = false) {
  byId('feedback').textContent = message;
  byId('feedback').classList.toggle('error', failed);
}

function buttons() {
  document.querySelectorAll('button').forEach(button => { button.disabled = busy; });
  byId('start').disabled = busy || current?.status === 'running';
  byId('stop').disabled = busy || !current?.managed;
  byId('connect').disabled = busy || current?.status !== 'running';
}

function render(result) {
  current = result;
  byId('enroll').hidden = result.status !== 'unconfigured';
  byId('controls').hidden = result.status === 'unconfigured';
  byId('host-status').textContent = statuses[result.status] || '';
  byId('host-version').textContent = result.version ? 'v' + result.version : '—';
  byId('host-address').textContent = result.address || '—';
  byId('host-directory').textContent = result.directory || '—';
  byId('host-log').textContent = result.log || '—';
  byId('host-note').textContent = result.issue || (result.status === 'running' && !result.managed ?
    '当前实例由原入口启动。原实例停止后，客户端会接管下一次启动。' : '关闭客户端后，汇总服务会继续运行。');
  const host = byId('host');
  host.replaceChildren(...[...new Set([result.host, ...result.addresses])].map(address => {
    const option = document.createElement('option');
    option.value = address;
    option.textContent = address;
    return option;
  }));
  host.value = result.host;
  byId('port').value = result.port;
}

async function action(run, success) {
  if (busy) return;
  busy = true;
  buttons();
  feedback('正在检查汇总主机…');
  try {
    const result = await run();
    if (result?.error) throw Error(result.error);
    if (result?.status) render(result);
    feedback(success);
  } catch (error) {
    feedback(error.message, true);
  } finally {
    busy = false;
    buttons();
  }
}

byId('enroll').addEventListener('submit', event => {
  event.preventDefault();
  if (!window.confirm('允许这台电脑以后自动启动所选的组务汇总主机？')) return;
  void action(() => panel.enable(byId('directory').value.trim(), byId('data-dir').value.trim()), '已启用本机汇总。');
});
byId('choose').onclick = () => action(async () => {
  const result = await panel.pick();
  if (result?.directory) byId('directory').value = result.directory;
  return result;
});
byId('start').onclick = () => action(() => panel.action('start'), '汇总主机已运行。');
byId('stop').onclick = () => {
  if (window.confirm('现在停止汇总主机？组员可继续在离线工作台记录。')) {
    void action(() => panel.action('stop'), '汇总主机已停止。');
  }
};
byId('repair').onclick = () => action(() => panel.action('repair'), '检查完成，汇总主机已运行。');
byId('connect').onclick = () => action(() => panel.connect());
byId('binding').addEventListener('submit', event => {
  event.preventDefault();
  const host = byId('host').value;
  const port = Number(byId('port').value);
  if ((host !== current.host || port !== current.port) &&
      !window.confirm('变更绑定后，组员可能需要更新汇总主机地址。已安排同步离线记录并继续？')) return;
  void action(() => panel.action('repair', { host, port }), '绑定设置已生效。');
});

if (panel) void action(() => panel.status());
else {
  feedback('请在组务 Windows 客户端中打开汇总主机管理。', true);
  byId('enroll').hidden = true;
}
