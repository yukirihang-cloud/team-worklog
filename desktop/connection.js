const form = document.querySelector('form');
const input = document.getElementById('server');
const mode = document.getElementById('mode');
const error = document.getElementById('error');
const button = form.querySelector('button');

function showError(message) {
  error.textContent = message;
  error.hidden = !message;
}

window.connection?.read().then(info => {
  if (!info) return;
  input.value = info.server;
  mode.value = info.mode === 'cloud' ? 'cloud' : 'remote';
  showError(info.error);
  document.getElementById('client-version').textContent = '客户端 v' + info.clientVersion;
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  showError('');
  button.disabled = true;
  button.textContent = '正在连接…';
  try {
    const result = await window.connection.save(input.value.trim(), mode.value);
    if (result.error) showError(result.error);
  } catch {
    showError('连接失败，请检查主机地址后重试。');
  } finally {
    button.disabled = false;
    button.textContent = '连接并打开';
  }
});
