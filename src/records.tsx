import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Camera, ChevronLeft, ChevronRight, ClipboardList, Clock3, FileText, ImagePlus, Images, Pause, Pencil, Play, Plus, Square, Timer, Trash2, Upload, X } from 'lucide-react';
import { api, json, message, requestId, timerClientId } from './api';
import { Empty, ErrorText, Loading, Modal } from './components';
import { addDays, dayKey, duration, localInput, percent, recordedMilliseconds, type Category, type Person, type Report, type Screenshot, type WorkRecord } from './model';

interface DayData { active: WorkRecord | null; paused: WorkRecord[]; records: WorkRecord[]; report: Report }

function timestamp(value: string) {
  return Date.parse(value + ':00+08:00');
}

function timeValue(input: string, original?: number | null) {
  return original != null && input === localInput(original) ? original : timestamp(input);
}

function activeStart(record: WorkRecord) {
  return record.segments.at(-1)!.start_ms;
}

function elapsed(seconds: number) {
  const values = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return values.map(value => String(value).padStart(2, '0')).join(':');
}

function uploadImages(id: number, files: File[], requestKey = requestId()) {
  const data = new FormData();
  for (const file of files) data.append('images', file);
  return api<WorkRecord>('/records/' + id + '/screenshots', { method: 'POST', body: data, headers: { 'Idempotency-Key': requestKey } });
}

function checkFiles(files: File[], max: number) {
  if (files.length > max) throw new Error('每条任务最多保存 6 张截图');
  if (files.some(file => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024)) {
    throw new Error('请选择 8 MB 以内的 PNG、JPEG 或 WebP 图片');
  }
  return files;
}

interface EditorProps {
  date: string; record?: WorkRecord; initial: 'timer' | 'time' | 'share';
  active: WorkRecord | null; categories: Category[]; person: Person; close: () => void; changed: () => void;
}

interface TaskDraft {
  mode: EditorProps['initial']; title: string; category: number; notes: string; day: string; share: string;
  intervals: { start: string; end: string }[];
}

function readDraft(key: string): TaskDraft | undefined {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : undefined;
  } catch { return undefined; }
}

function writeDraft(key: string, draft?: TaskDraft) {
  try {
    if (draft) localStorage.setItem(key, JSON.stringify(draft));
    else localStorage.removeItem(key);
  } catch { /* The form remains usable if local storage is unavailable. */ }
}

function RecordEditor({ date, record, initial, active, categories, person, close, changed }: EditorProps) {
  const draftKey = 'worklog:draft:' + person.id + ':' + person.username + ':' +
    (record ? record.id + '/' + record.revision : initial === 'timer' ? 'timer' : 'manual');
  const [restored] = useState(() => readDraft(draftKey));
  const [mode, setMode] = useState(restored?.mode ?? record?.mode ?? initial);
  const [title, setTitle] = useState(restored?.title ?? record?.title ?? '');
  const [category, setCategory] = useState(restored?.category ?? record?.category_id ?? categories.find(item => item.enabled)?.id ?? 0);
  const [notes, setNotes] = useState(restored?.notes ?? record?.notes ?? '');
  const [day, setDay] = useState(restored?.day ?? record?.day ?? date);
  const [intervals, setIntervals] = useState(() => restored?.intervals ?? (record?.segments.length ? record.segments.map(segment => ({
    start: localInput(segment.start_ms), end: localInput(segment.end_ms ?? undefined),
  })) : [{ start: date + 'T09:00', end: date + 'T10:00' }]));
  const [share, setShare] = useState(restored?.share ?? (record?.share_bp ? String(record.share_bp / 100) : ''));
  const [files, setFiles] = useState<File[]>([]);
  const [persisted, setPersisted] = useState<WorkRecord | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const recordKey = useRef(requestId());
  const screenshotKey = useRef(requestId());
  const savedCount = record?.screenshots.length ?? 0;

  useEffect(() => {
    if (!persisted && (title.trim() || notes.trim())) writeDraft(draftKey, { mode, title, category, notes, day, intervals, share });
    else writeDraft(draftKey);
  }, [draftKey, persisted, mode, title, category, notes, day, intervals, share]);

  function addFiles(incoming: File[]) {
    try { setFiles(checkFiles([...files, ...incoming], 6 - savedCount)); setError(''); }
    catch (err) { setError(message(err)); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    try {
      let saved = persisted;
      if (!saved) {
        const meta = { title, categoryId: category, notes };
        if (mode === 'timer') {
          saved = await api<WorkRecord>('/timer/start', { ...json('POST', { ...meta, switchFrom: active?.id, clientId: timerClientId }),
            headers: { 'Idempotency-Key': recordKey.current } });
        } else {
          const segments = intervals.map((item, index) => ({
            startMs: timeValue(item.start, record?.segments[index]?.start_ms),
            endMs: timeValue(item.end, record?.segments[index]?.end_ms),
          }));
          const payload = mode === 'time' ?
            { ...meta, mode, startMs: segments[0].startMs, endMs: segments.at(-1)!.endMs, segments } :
            { ...meta, mode, day, shareBp: Math.round(Number(share) * 100) };
          saved = await api<WorkRecord>(record ? '/records/' + record.id : '/records',
            { ...json(record ? 'PUT' : 'POST', { ...payload, revision: record?.revision }),
              headers: { 'Idempotency-Key': recordKey.current } });
        }
        writeDraft(draftKey);
        setPersisted(saved);
        changed();
      }
      if (files.length) {
        try { await uploadImages(saved.id, files, screenshotKey.current); }
        catch (err) { throw new Error('任务已保存，截图上传失败。' + message(err)); }
      }
      changed();
      close();
    } catch (err) {
      setError(message(err));
    } finally { setPending(false); }
  }

  return <Modal title={record ? '编辑任务' : initial === 'timer' ? '开始计时' : '手动补录'} close={() => { if (!pending) close(); }}>
    <form onSubmit={submit} onPaste={event => {
      const pasted = [...event.clipboardData.files];
      if (pasted.length && !pending) { event.preventDefault(); addFiles(pasted); }
    }}>
      <fieldset disabled={pending || Boolean(persisted)} className="form-body">
        {restored && <p className="muted">已恢复上次填写的草稿。</p>}
        {initial !== 'timer' && <div className="segments">
          <button type="button" className={mode === 'time' ? 'selected' : ''} onClick={() => setMode('time')}>起止时间</button>
          <button type="button" className={mode === 'share' ? 'selected' : ''} onClick={() => setMode('share')}>手填占比</button>
        </div>}
        <label>任务名称<input autoFocus required maxLength={100} value={title} onChange={event => setTitle(event.target.value)} placeholder="例如：整理项目交付资料" /></label>
        <label>工作分类<select value={category} onChange={event => setCategory(Number(event.target.value))} required>
          <option value="0" disabled>请选择工作分类</option>
          {categories.filter(item => item.enabled || item.id === record?.category_id).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        {mode === 'time' && intervals.map((item, index) => <div className="field-pair" key={index}>
          <label>{intervals.length > 1 ? '第 ' + (index + 1) + ' 段开始时间' : '开始时间'}
            <input type="datetime-local" required max={localInput()} value={item.start} onChange={event =>
              setIntervals(intervals.map((other, position) => position === index ? { ...other, start: event.target.value } : other))} /></label>
          <label>{intervals.length > 1 ? '第 ' + (index + 1) + ' 段结束时间' : '结束时间'}
            <input type="datetime-local" required max={localInput()} value={item.end} onChange={event =>
              setIntervals(intervals.map((other, position) => position === index ? { ...other, end: event.target.value } : other))} /></label>
        </div>)}
        {mode === 'share' && <div className="field-pair">
          <label>记录日期<input type="date" required max={dayKey()} value={day} onChange={event => setDay(event.target.value)} /></label>
          <label>占当天工作比例（%）<input type="number" min="0.01" max="100" step="0.01" required value={share} onChange={event => setShare(event.target.value)} placeholder="例如 25" /></label>
        </div>}
        <label>工作内容 <span className="optional">选填</span>
          <textarea rows={3} maxLength={4000} value={notes} onChange={event => setNotes(event.target.value)} placeholder="记录进展、结果或需要跟进的事项" />
        </label>
      </fieldset>
      <div className="form-attachments">
        <label className="upload-zone"><ImagePlus size={19} /><span>添加截图 <small>可直接粘贴，每张最多 8 MB</small></span>
          <input type="file" accept="image/png,image/jpeg,image/webp" multiple disabled={pending} onChange={event => {
            addFiles([...event.target.files ?? []]); event.target.value = '';
          }} />
        </label>
        {files.length > 0 && <div className="file-list">{files.map((file, index) => <span key={index}>{file.name}
          <button type="button" aria-label={'移除 ' + file.name} disabled={pending} onClick={() => setFiles(files.filter((_, i) => i !== index))}><X size={15} /></button>
        </span>)}</div>}
        <ErrorText error={error} />
      </div>
      <div className="dialog-actions"><button type="button" className="button secondary" onClick={() => { writeDraft(draftKey); close(); }} disabled={pending}>{persisted ? '关闭' : '取消'}</button>
        <button className="button primary" disabled={pending || (!category && !persisted)}>
          {pending ? '正在保存…' : persisted ? (files.length ? '重试上传截图' : '完成') : mode === 'timer' ? (active ? '结束当前任务并开始' : '开始计时') : '保存记录'}
        </button>
      </div>
    </form>
  </Modal>;
}

export function RecordDetail({ initial, person, close, edit, resume, changed }: {
  initial: WorkRecord; person: Person; close: () => void; edit?: (row: WorkRecord) => void; resume?: (row: WorkRecord) => void; changed: () => void;
}) {
  const [row, setRow] = useState(initial);
  const [image, setImage] = useState<Screenshot | null>(null);
  const [updating, setUpdating] = useState(false);
  const [assetVersion, setAssetVersion] = useState(0);
  const [deleteRecord, setDeleteRecord] = useState(false);
  const [removeShot, setRemoveShot] = useState<Screenshot | null>(null);
  const [error, setError] = useState('');
  const own = row.user_id === person.id && Boolean(edit);
  const usable = row.mode === 'share' || row.end_ms !== null;
  const fileInput = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const replaceId = useRef<number | null>(null);

  async function update(operation: () => Promise<WorkRecord | void>) {
    if (updating) return;
    setUpdating(true);
    setError('');
    try {
      const result = await operation();
      if (result) { setRow(result); setAssetVersion(value => value + 1); }
      changed();
    } catch (err) { setError(message(err)); }
    finally { setUpdating(false); }
  }

  function add(files: File[]) {
    if (!files.length) return;
    void update(() => uploadImages(row.id, checkFiles(files, 6 - row.screenshots.length)));
  }

  const screenshotSrc = (id: number) => '/api/screenshots/' + id + '?v=' + assetVersion;
  return <Modal title="任务详情" close={() => { if (!updating) close(); }} wide>
    <div className="detail-body" onPaste={event => {
      const files = [...event.clipboardData.files];
      if (files.length && own) { event.preventDefault(); add(files); }
    }}>
      <h3>{row.title}</h3>
      <div className="detail-meta"><span className="tag"><i style={{ background: row.color }} />{row.category}</span>
        <span>{row.person}</span>
        {row.mode === 'share' ? <span>{row.day} · {percent((row.share_bp ?? 0) / 10000)}</span> :
          <span>{row.paused ? '已暂停' : row.end_ms === null ? '计时中' : '已结束'} · 已保存 {duration(recordedMilliseconds(row.segments) / 1000)}</span>}
      </div>
      {row.mode === 'time' && <ul className="segment-times">{row.segments.map(segment => <li key={segment.start_ms}>
        {localInput(segment.start_ms).replace('T', ' ')} 至 {segment.end_ms === null ? '现在' : localInput(segment.end_ms).replace('T', ' ')}
      </li>)}</ul>}
      <div className="detail-notes"><h4>工作内容</h4><p>{row.notes || '暂无记录'}</p></div>
      <div className="section-head"><h4>工作截图 <span className="optional">{row.screenshots.length}</span></h4>
        {own && <button className="button secondary small" disabled={updating || row.screenshots.length >= 6} onClick={() => fileInput.current?.click()}><Upload size={14} />添加截图</button>}
      </div>
      <input ref={fileInput} hidden type="file" multiple accept="image/png,image/jpeg,image/webp" onChange={event => {
        add([...event.target.files ?? []]); event.target.value = '';
      }} />
      <input ref={replaceInput} hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={event => {
        const file = event.target.files?.[0];
        const id = replaceId.current;
        event.target.value = '';
        if (!file || !id) return;
        void update(() => {
          const body = new FormData();
          body.append('image', checkFiles([file], 1)[0]);
          return api<WorkRecord>('/screenshots/' + id, { method: 'PUT', body });
        });
      }} />
      {row.screenshots.length ? <div className="image-grid">{row.screenshots.map(shot => <div className="image-tile" key={shot.id}>
        <button className="image-preview" title={shot.name} onClick={() => setImage(shot)}>
          <img src={screenshotSrc(shot.id)} alt={shot.name} />
        </button>
        <div className="image-label"><span>{shot.name}</span>{own && <div>
          <button className="icon-button" aria-label={'替换 ' + shot.name} disabled={updating} onClick={() => {
            replaceId.current = shot.id; replaceInput.current?.click();
          }}><Pencil size={14} /></button>
          <button className="icon-button" aria-label={'删除 ' + shot.name} disabled={updating} onClick={() => setRemoveShot(shot)}><Trash2 size={14} /></button>
        </div>}</div>
      </div>)}</div> : <p className="muted">{own ? '暂无截图。可选择图片或直接粘贴。' : '暂无截图'}</p>}
      <ErrorText error={error} />
    </div>
    <div className="dialog-actions spread">
      {own ? <button className="button subtle-danger" disabled={updating} onClick={() => setDeleteRecord(true)}><Trash2 size={16} />删除任务</button> : <span />}
      {own && usable ? <div className="head-actions">
        <button className={'button ' + (row.mode === 'time' ? 'secondary' : 'primary')} disabled={updating} onClick={() => edit?.(row)}><Pencil size={16} />编辑任务</button>
        {row.mode === 'time' && resume && <button className="button primary" disabled={updating} onClick={() => resume(row)}><Play size={16} />继续计时</button>}
      </div> :
        <button className="button secondary" onClick={close} disabled={updating}>关闭</button>}
    </div>
    {image && <Modal title={image.name} close={() => setImage(null)} wide>
      <div className="full-image"><img src={screenshotSrc(image.id)} alt={image.name} /></div>
    </Modal>}
    {(deleteRecord || removeShot) && <Modal title={deleteRecord ? '删除任务' : '删除截图'} close={() => { setDeleteRecord(false); setRemoveShot(null); }}>
      <div className="confirm-text">{deleteRecord ? '此操作会移除这条任务及其截图，并重新计算报表。' : '确定移除此截图？'}</div>
      <div className="dialog-actions"><button className="button secondary" onClick={() => { setDeleteRecord(false); setRemoveShot(null); }}>取消</button>
        <button className="button danger" onClick={() => {
          const screenshot = removeShot;
          setRemoveShot(null);
          setDeleteRecord(false);
          void update(async () => {
            if (screenshot) return api<WorkRecord>('/screenshots/' + screenshot.id, json('DELETE'));
            await api('/records/' + row.id + '?revision=' + row.revision, json('DELETE'));
            close();
          });
        }}>确认删除</button>
      </div>
    </Modal>}
  </Modal>;
}

function TimerCard({ active, detail, start, finish, busy }: {
  active: WorkRecord | null; detail: () => void; start: () => void; finish: (action: 'pause' | 'stop') => void; busy: boolean;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const tick = window.setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(tick);
  }, [active]);

  const overnight = active && dayKey(activeStart(active)) !== dayKey(now);
  return <section className="timer-card">
    <div className="timer-info">
      <span className="timer-caption"><span className={'status-dot ' + (active ? 'live' : '')} />{overnight ? '跨日 · 待确认' : active ? '正在计时' : '计时器'}</span>
      {active ? <button className="timer-title link-button" onClick={detail}>{active.title}</button> : <h2>开始记录一项任务</h2>}
      <p>{active ? (overnight ? '请确认实际暂停或结束时间，系统会按日期拆分工时。' : active.category + ' · 本段 ' + localInput(activeStart(active)).slice(11) + ' 开始') :
        '选择工作分类，开始后自动累计用时。'}</p>
    </div>
    <div className="timer-action">
      <div className="timer-clock" aria-label="已计时时间">{elapsed(active ? Math.floor(recordedMilliseconds(active.segments, now) / 1000) : 0)}</div>
      {active ? <div className="timer-buttons">
        {!overnight && <button className="button timer-secondary" onClick={start} disabled={busy}>切换任务</button>}
        <button className="button timer-secondary" onClick={() => finish('pause')} disabled={busy}><Pause size={16} />暂停计时</button>
        <button className="button timer-main stop-button" onClick={() => finish('stop')} disabled={busy}><Square size={15} fill="currentColor" />结束计时</button>
      </div> : <button className="button timer-main" onClick={start} disabled={busy}><Timer size={18} />开始计时</button>}
    </div>
  </section>;
}

export function RecordsPage({ person, today, historyDate, setHistoryDate, categories, notify, openToday, compact, refresh }: {
  person: Person; today: boolean; historyDate: string; setHistoryDate: (date: string) => void; categories: Category[];
  notify: (text: string) => void; openToday: () => void; compact: boolean; refresh: number;
}) {
  const [currentDay, setCurrentDay] = useState(dayKey());
  const [data, setData] = useState<DayData>();
  const [stamp, setStamp] = useState(0);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<WorkRecord>();
  const [editor, setEditor] = useState<{ initial: EditorProps['initial']; record?: WorkRecord }>();
  const [confirm, setConfirm] = useState<{ task: WorkRecord; action: 'pause' | 'stop' | 'resume'; switchFrom?: number }>();
  const [endTime, setEndTime] = useState('');
  const [stopError, setStopError] = useState('');
  const [stopping, setStopping] = useState(false);
  const date = today ? currentDay : historyDate;
  const changed = () => setStamp(value => value + 1);

  useEffect(() => {
    const timer = setInterval(() => setCurrentDay(dayKey()), 10_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    let disposed = false;
    const load = async () => {
      try {
        const result = await api<DayData>('/records?day=' + date);
        if (!disposed) { setData(result); setError(''); }
      } catch (err) { if (!disposed) setError(message(err)); }
    };
    void load();
    window.addEventListener('worklog:timer-reconnected', load);
    const timer = setInterval(load, 30_000);
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('worklog:timer-reconnected', load); };
  }, [date, stamp, refresh]);

  async function updateTimer(task: WorkRecord, action: 'pause' | 'stop' | 'resume', end?: string, switchFrom?: number) {
    if (stopping) return;
    setStopping(true);
    setStopError('');
    try {
      await api('/timer/' + task.id + '/' + action, json('POST', { endMs: end ? timestamp(end) : undefined, switchFrom,
        revision: task.revision, clientId: timerClientId }));
      setConfirm(undefined);
      setDetail(undefined);
      notify(action === 'resume' ? '已继续计时' : action === 'pause' ? '计时已暂停' : '计时已结束，报表已更新');
      changed();
      if (action === 'resume' && !today) openToday();
    } catch (err) { setStopError(message(err)); changed(); }
    finally { setStopping(false); }
  }

  function finish(task: WorkRecord, action: 'pause' | 'stop') {
    if (task.end_ms === null && dayKey(activeStart(task)) !== dayKey()) {
      setEndTime(localInput());
      setStopError('');
      setConfirm({ task, action });
    } else {
      void updateTimer(task, action);
    }
  }

  function resume(task: WorkRecord) {
    setDetail(undefined);
    if (data?.active) {
      setStopError('');
      setConfirm({ task, action: 'resume', switchFrom: data.active.id });
    } else {
      void updateTimer(task, 'resume');
    }
  }

  const visible = data?.report.from === date ? data : undefined;
  const dateLabel = new Intl.DateTimeFormat('zh-CN', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'Asia/Shanghai' })
    .format(new Date(date + 'T12:00:00+08:00'));

  return <>
    <header className="page-head">
      <div><div className="page-kicker">{today ? dateLabel : '个人工作台'}</div><h1>{today ? '今日记录' : '历史记录'}</h1>
        <p>{today ? '记录任务、工作内容和占用时间。' : '按日期查看与修正任务记录。'}</p></div>
      <button className="button primary" onClick={() => setEditor({ initial: 'share' })}><Plus size={18} />手动补录</button>
    </header>
    {today && <TimerCard active={data?.active ?? null} busy={stopping} detail={() => { if (data?.active) setDetail(data.active); }}
      start={() => setEditor({ initial: 'timer' })} finish={action => { if (data?.active) finish(data.active, action); }} />}
    {today && Boolean(data?.paused.length) && <section className="panel paused-panel" aria-label="已暂停的任务">
      {data?.paused.map(task => <div className="paused-task" key={task.id}>
        <div><span className="status-pill">已暂停</span> <button className="link-button" onClick={() => setDetail(task)}>{task.title}</button>
          <span className="muted">{duration(recordedMilliseconds(task.segments) / 1000)}</span></div>
        <div className="head-actions">
          <button className="button secondary small" disabled={stopping} onClick={() => finish(task, 'stop')}>结束任务</button>
          <button className="button primary small" disabled={stopping} onClick={() => resume(task)}><Play size={15} />继续计时</button>
        </div>
      </div>)}
    </section>}
    {!confirm && <ErrorText error={stopError} />}
    {compact && <ErrorText error={error} />}
    {compact && !data?.active && !data?.paused.length && (visible?.records.filter(task => task.mode === 'time' && task.end_ms !== null)
      .slice(0, 2).map(task => <div key={task.id} className="compact-recent">
        <button className="link-button compact-task-title" onClick={() => setDetail(task)}>{task.title}</button>
        <button className="button secondary small" disabled={stopping} onClick={() => resume(task)}>继续计时</button>
      </div>))}
    {!compact && <><section className="metrics">
      <div className="metric"><span className="metric-icon blue"><ClipboardList size={19} /></span><div><span>已记录任务</span><strong>{visible?.records.length ?? '—'}<small> 项</small></strong></div></div>
      <div className="metric"><span className="metric-icon green"><Clock3 size={19} /></span><div><span>实际工时</span><strong>{visible ? duration(visible.report.seconds) : '—'}</strong></div></div>
      <div className="metric"><span className="metric-icon violet"><Images size={19} /></span><div><span>工作截图</span><strong>{visible?.records.reduce((sum, item) => sum + item.screenshots.length, 0) ?? '—'}<small> 张</small></strong></div></div>
    </section>
    <section className="panel">
      <div className="panel-heading">
        <div><h2>任务明细</h2><p>{today ? '已保存的任务会自动参与统计' : dateLabel}</p></div>
        {!today && <div className="date-control">
          <button className="icon-button" aria-label="前一天" onClick={() => setHistoryDate(addDays(date, -1))}><ChevronLeft size={19} /></button>
          <input aria-label="记录日期" type="date" value={date} max={dayKey()} onChange={event => { if (event.target.value) setHistoryDate(event.target.value); }} />
          <button className="icon-button" aria-label="后一天" disabled={date >= dayKey()} onClick={() => setHistoryDate(addDays(date, 1))}><ChevronRight size={19} /></button>
        </div>}
      </div>
      <ErrorText error={error} />
      {!visible && !error && <Loading />}
      {visible && visible.report.rows.length === 0 && <Empty icon={<FileText size={23} />}>这一天还没有已完成的任务记录</Empty>}
      {visible && visible.report.rows.length > 0 && <div className="table-scroll"><table className="data-table">
        <thead><tr><th>任务名称</th><th>工作分类</th><th>记录方式</th><th>工时</th><th>占比</th><th className="right">详情</th></tr></thead>
        <tbody>{visible.report.rows.map(item => {
          const row = visible.records.find(record => record.id === item.recordId);
          return <tr key={item.recordId ?? 'unallocated'}>
            <td><span className="task-name">{item.title}</span>{Boolean(row?.screenshots.length) && <span className="inline-image"><Camera size={14} />{row?.screenshots.length}</span>}</td>
            <td><span className="tag"><i style={{ background: item.color }} />{item.category}</span></td>
            <td>{item.source}</td><td>{item.source === '计时' ? duration(item.seconds) : '—'}</td>
            <td><div className="share-cell"><span className="share-track"><i style={{ width: percent(item.proportion), background: item.color }} /></span><strong>{percent(item.proportion)}</strong></div></td>
            <td className="right">{row && <div className="row-actions">
              {row.mode === 'time' && row.end_ms !== null && !row.paused && <button className="link-button" disabled={stopping} onClick={() => resume(row)}>继续计时</button>}
              <button className="link-button" onClick={() => setDetail(row)}>查看</button>
            </div>}</td>
          </tr>;
        })}</tbody>
      </table></div>}
    </section></>}
    {editor && <RecordEditor {...editor} date={date} active={data?.active ?? null} categories={categories} person={person}
      close={() => setEditor(undefined)} changed={changed} />}
    {detail && <RecordDetail initial={detail} person={person} close={() => setDetail(undefined)} changed={changed} resume={resume}
      edit={record => { setDetail(undefined); setEditor({ initial: record.mode, record }); }} />}
    {confirm && <Modal title={confirm.action === 'resume' ? '切换并继续计时' : confirm.action === 'pause' ? '确认暂停时间' : '确认结束时间'}
      close={() => { if (!stopping) setConfirm(undefined); }}>
      <form onSubmit={event => {
        event.preventDefault();
        void updateTimer(confirm.task, confirm.action, confirm.action === 'resume' ? undefined : endTime, confirm.switchFrom);
      }}>
        <div className="form-body">{confirm.action === 'resume' ?
          <p className="muted">结束当前任务「{data?.active?.title}」并继续「{confirm.task.title}」？</p> :
          <><p className="muted">{confirm.task.title} · 本段从 {localInput(activeStart(confirm.task)).replace('T', ' ')} 开始</p>
            <label>{confirm.action === 'pause' ? '实际暂停时间' : '实际结束时间'}
              <input type="datetime-local" required value={endTime} max={localInput()} onChange={event => setEndTime(event.target.value)} />
            </label></>}
          <ErrorText error={stopError} />
        </div>
        <div className="dialog-actions"><button className="button secondary" type="button" onClick={() => setConfirm(undefined)} disabled={stopping}>取消</button>
          <button className="button primary" disabled={stopping}>{stopping ? '正在保存…' : confirm.action === 'resume' ? '确认切换' : '确认'}</button></div>
      </form>
    </Modal>}
  </>;
}
