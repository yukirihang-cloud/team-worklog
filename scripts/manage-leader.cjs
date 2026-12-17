const { existsSync } = require('node:fs');
const { resolve } = require('node:path');
const { createInterface } = require('node:readline/promises');
const { DatabaseSync } = require('node:sqlite');
const { Writable } = require('node:stream');
const { hashPassword } = require('./credentials.cjs');

function updateLeader(db, leader, fields) {
  const name = (fields.name ?? leader.name).trim();
  const username = (fields.username ?? leader.username).trim().toLowerCase();
  if (!name || name.length > 40) throw Error('显示姓名使用 1–40 个字符。');
  if (!/^[a-z0-9_.-]{2,32}$/.test(username)) throw Error('登录账号使用 2–32 位英文字母、数字、点、短横线或下划线。');
  if (fields.password !== undefined && (fields.password.length < 10 || fields.password.length > 128)) {
    throw Error('新密码使用 10–128 个字符。');
  }
  const passwordHash = fields.password === undefined ? null : hashPassword(fields.password);
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare("SELECT name,username FROM people WHERE id=? AND role='manager'").get(leader.id);
    if (!current || current.username !== leader.username || current.name !== leader.name) {
      throw Error('组长资料已被修改，请重新打开维护工具。');
    }
    if (db.prepare('SELECT 1 FROM people WHERE username=? AND id<>?').get(username, leader.id)) {
      throw Error('该登录账号已被使用。');
    }
    db.prepare('UPDATE people SET name=?,username=?,password=COALESCE(?,password) WHERE id=?')
      .run(name, username, passwordHash, leader.id);
    const signInAgain = passwordHash !== null || username !== leader.username;
    if (signInAgain) db.prepare('DELETE FROM sessions WHERE user_id=?').run(leader.id);
    db.exec('COMMIT');
    return { name, username, signInAgain };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function main() {
  const host = resolve(process.argv[2] || __dirname);
  const database = resolve(host, process.env.WORKLOG_DATA_DIR || 'data', 'worklog.sqlite');
  if (!existsSync(database)) throw Error('没找到组务数据库。请从汇总主机目录打开；如果使用自定义数据目录，请设置相同的 WORKLOG_DATA_DIR。');
  if (!process.stdin.isTTY) throw Error('请双击 MANAGE-LEADER.cmd，在主机本地窗口中操作。');
  const db = new DatabaseSync(database);
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (muted) done();
      else process.stdout.write(chunk, encoding, done);
    },
  });
  Object.defineProperty(output, 'columns', { get: () => process.stdout.columns });
  const input = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  input.on('SIGINT', () => { input.close(); });

  async function secret(prompt) {
    process.stdout.write(prompt);
    muted = true;
    try { return await input.question(''); }
    finally { muted = false; process.stdout.write('\n'); }
  }

  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    const leaders = db.prepare("SELECT id,name,username FROM people WHERE role='manager' ORDER BY id").all();
    if (!leaders.length) throw Error('尚未创建组长账号。请先在客户端初始化汇总主机。');
    let leader = leaders[0];
    if (leaders.length > 1) {
      const username = (await input.question('请输入要维护的组长账号：')).trim().toLowerCase();
      leader = leaders.find(person => person.username === username);
      if (!leader) throw Error('找不到该组长账号。');
    }
    console.log('组长账号维护');
    console.log('当前显示姓名：' + leader.name);
    console.log('当前登录账号：' + leader.username);
    console.log('1. 修改姓名或登录账号\n2. 重置忘记的密码\n直接回车退出');
    const choice = (await input.question('请选择：')).trim();
    if (!choice) return;
    let fields;
    if (choice === '1') {
      fields = {
        name: (await input.question('新显示姓名（回车保留）：')).trim() || undefined,
        username: (await input.question('新登录账号（回车保留）：')).trim() || undefined,
      };
      if (!fields.name && !fields.username) return;
    } else if (choice === '2') {
      const password = await secret('输入新密码（至少 10 个字符，输入时隐藏）：');
      const confirmation = await secret('再次输入新密码：');
      if (password !== confirmation) throw Error('两次输入的新密码不一致。');
      fields = { password };
    } else throw Error('请输入 1 或 2。');

    const result = updateLeader(db, leader, fields);
    console.log('已保存，当前登录账号：' + result.username);
    console.log(result.signInAgain ? '请使用当前账号和密码重新登录。' : '请刷新客户端查看新姓名。');
  } finally {
    input.close();
    db.close();
  }
}

module.exports = { updateLeader };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
