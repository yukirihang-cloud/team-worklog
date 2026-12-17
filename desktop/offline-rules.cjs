function isRunning(task) {
  return task.mode === 'time' && task.segments.at(-1)?.endMs === null;
}

function settle(task, now, paused) {
  const active = task.segments.at(-1);
  if (active?.endMs === null) active.endMs = Math.max(active.startMs + 1, now);
  task.paused = paused;
}

function verifyIntervals(segments, tasks, id, now) {
  if (!Array.isArray(segments) || !segments.length || segments.length > 200) throw Error('请至少填写一段有效的起止时间');
  const other = tasks.filter(task => task.id !== id && task.mode === 'time' && !task.synced).flatMap(task => task.segments);
  for (let index = 0; index < segments.length; index++) {
    const { startMs, endMs } = segments[index];
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < Date.UTC(2000, 0, 1) || endMs <= startMs || endMs > now) {
      throw Error('结束时间须晚于开始时间，且不能晚于现在');
    }
    if (index && startMs < segments[index - 1].endMs) throw Error('各计时段必须按先后顺序填写');
    if (other.some(item => startMs < (item.endMs ?? Infinity) && endMs > item.startMs)) throw Error('这段时间与其他离线任务重叠');
  }
}

function changeTask(tasks, categories, operation, value, now, createId) {
  const target = value.id && tasks.find(task => task.id === value.id && !task.synced);
  if (value.id && !target) throw Error('找不到可编辑的离线任务');
  if (target?.confirming) throw Error('这条任务正在等待同步确认，请先重试同步');
  const running = tasks.find(task => !task.synced && isRunning(task));
  if (operation === 'pause' || operation === 'stop') {
    if (!target || target.mode !== 'time') throw Error('请选择计时任务');
    settle(target, now, operation === 'pause');
    return target;
  }
  if (operation === 'resume') {
    if (!target || target.mode !== 'time' || running) throw Error('请先暂停或结束正在进行的离线任务');
    if (target.segments.length >= 200) throw Error('请新建任务继续记录');
    target.segments.push({ startMs: now, endMs: null });
    target.checkpoint = now;
    target.paused = false;
    return target;
  }
  if (operation === 'delete') {
    if (!target) throw Error('请选择要删除的任务');
    return target;
  }
  if (operation !== 'save') throw Error('无效操作');
  if (target && isRunning(target)) throw Error('请先暂停或结束这项任务');
  const title = String(value.title ?? '').trim();
  const notes = String(value.notes ?? '').trim();
  if (!title || title.length > 100 || notes.length > 4000) throw Error('请填写有效的任务名称和工作内容');
  const categoryId = Number(value.categoryId);
  if (!categories.some(category => category.id === categoryId) && target?.categoryId !== categoryId) throw Error('请选择工作分类');
  const task = { id: target?.id ?? createId(), synced: 0, title, notes, categoryId,
    mode: value.mode, paused: target?.paused ?? false, checkpoint: now };
  if (task.mode === 'timer') {
    if (running) throw Error('请先暂停或结束正在进行的离线任务');
    Object.assign(task, { mode: 'time', segments: [{ startMs: now, endMs: null }], paused: false });
  } else if (task.mode === 'time') {
    verifyIntervals(value.segments, tasks, task.id, now);
    task.segments = value.segments;
  } else if (task.mode === 'share') {
    const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value.day) || value.day > today ||
        !Number.isInteger(value.shareBp) || value.shareBp < 1 || value.shareBp > 10000) throw Error('请检查日期和占比');
    const total = tasks.filter(item => !item.synced && item.id !== task.id && item.day === value.day)
      .reduce((sum, item) => sum + item.shareBp, 0);
    if (total + value.shareBp > 10000) throw Error('当天的离线手填占比合计不能超过 100%');
    Object.assign(task, { day: value.day, shareBp: value.shareBp, paused: false });
  } else throw Error('记录方式无效');
  return task;
}

function recordData(task) {
  const record = { title: task.title, notes: task.notes, categoryId: task.categoryId, mode: task.mode };
  if (task.mode === 'time') {
    return { ...record, startMs: task.segments[0].startMs, endMs: task.segments.at(-1).endMs, segments: task.segments };
  }
  return { ...record, day: task.day, shareBp: task.shareBp };
}

module.exports = { isRunning, settle, changeTask, recordData };
