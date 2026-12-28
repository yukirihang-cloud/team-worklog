import { lazy, StrictMode, Suspense, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, CalendarClock, ChartNoAxesCombined, Check, ChevronDown, Clock3, LogOut, RefreshCw, Settings2, Shield, Wifi, WifiOff } from 'lucide-react';
import { version } from '../package.json';
import { api, ApiError, json, message, timerClientId } from './api';
import { ErrorText, Loading, Logo, Modal } from './components';
import { dayKey, type Category, type Person, type ReportPerson } from './model';
import { RecordsPage } from './records';
import { SettingsPage } from './settings';
import './style.css';

type Page = 'today' | 'history' | 'reports' | 'settings';
type SyncStatus = { pending?: number; synced?: number; failed?: number; error?: string; issues?: { title: string; error: string }[] };
type LocalRecords = {
  remember: (personId?: number) => Promise<unknown>; forget: () => Promise<unknown>;
  offline: (personId?: number) => Promise<{ error?: string }>;
  summary?: (personId?: number) => Promise<SyncStatus>; sync?: () => Promise<SyncStatus>;
};
type CompactResult = { compact?: boolean; error?: string };
declare global {
  interface Window {
    worklogBrowser?: LocalRecords;
    worklogDesktop?: LocalRecords & {
      manageHost?: () => Promise<{ error?: string }>;
      compact?: () => Promise<CompactResult>; setCompact?: (compact: boolean) => Promise<CompactResult>;
      onCompact?: (listener: (compact: boolean) => void) => () => void;
    };
  }
}
const ReportsPage = lazy(() => import('./reports').then(module => ({ default: module.ReportsPage })));
const nav = [
  { id: 'today', name: '今日记录', icon: Clock3 },
  { id: 'history', name: '历史记录', icon: CalendarClock },
  { id: 'reports', name: '统计报表', icon: ChartNoAxesCombined },
  { id: 'settings', name: '组长设置', icon: Settings2 },
] as const;

function Login({ setup, signIn }: { setup: boolean; signIn: (person: Person) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const values = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    try { await signIn(await api<Person>(setup ? '/bootstrap' : '/login', json('POST', values))); }
    catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }

  return <main className="auth-screen">
    <div className="auth-brand"><Logo /><small className="app-version">在线版本 v{version}</small></div>
    <div className="auth-layout">
      <div className="auth-intro">
        <div className="auth-glyph"><ChartNoAxesCombined size={49} strokeWidth={1.7} /></div>
        <h1>小组工作统计</h1>
        <p>各小组独立记录工作，按成员查看工时与任务占比。</p>
        <div className="auth-graphic" aria-hidden="true">
          <div><i /><span /><i /></div><div><i /><span /><i /></div><div><i /><span /><i /></div>
        </div>
      </div>
      <form className="auth-form" onSubmit={submit}>
        <h2>{setup ? '初始化汇总主机' : '登录组务'}</h2>
        <p>{setup ? '请使用汇总主机运行窗口显示的初始化码创建组长账号。' : '使用组长分配的个人账号登录。'}</p>
        <fieldset disabled={busy}>
          {setup && <label>初始化码<input name="code" required autoFocus autoComplete="off" /></label>}
          {setup && <label>显示姓名<input name="name" required maxLength={40} /></label>}
          <label>登录账号<input name="username" autoFocus={!setup} autoComplete="username" required maxLength={32} /></label>
          <label>密码<input name="password" type="password" autoComplete={setup ? 'new-password' : 'current-password'} required minLength={setup ? 10 : undefined} maxLength={128} placeholder={setup ? '至少 10 个字符' : undefined} /></label>
          <ErrorText error={error} />
          <button className="button primary auth-submit" disabled={busy}>{busy ? '正在处理…' : setup ? '创建组长账号' : '登录'} <ArrowRight size={17} /></button>
        </fieldset>
      </form>
    </div>
  </main>;
}

function PasswordModal({ close, done }: { close: () => void; done: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (form.get('password') !== form.get('confirm')) { setError('两次输入的新密码不一致'); return; }
    setBusy(true);
    setError('');
    try { await api('/password', json('POST', Object.fromEntries(form))); done(); }
    catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }
  return <Modal title="修改密码" close={() => { if (!busy) close(); }}>
    <form onSubmit={submit}>
      <fieldset className="form-body" disabled={busy}>
        <label>当前密码<input name="current" type="password" autoComplete="current-password" autoFocus required maxLength={128} /></label>
        <label>新密码<input name="password" type="password" autoComplete="new-password" required minLength={10} maxLength={128} /></label>
        <label>确认新密码<input name="confirm" type="password" autoComplete="new-password" required minLength={10} maxLength={128} /></label>
        <ErrorText error={error} />
      </fieldset>
      <div className="dialog-actions"><button type="button" className="button secondary" disabled={busy} onClick={close}>取消</button>
        <button className="button primary" disabled={busy}>{busy ? '正在保存…' : '保存密码'}</button></div>
    </form>
  </Modal>;
}

function App() {
  const [person, setPerson] = useState<Person | null>();
  const [setup, setSetup] = useState(false);
  const [page, setPage] = useState<Page>('today');
  const [historyDate, setHistoryDate] = useState(dayKey());
  const [categories, setCategories] = useState<Category[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [reportPeople, setReportPeople] = useState<ReportPerson[]>([]);
  const [connected, setConnected] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [toast, setToast] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [availableVersion, setAvailableVersion] = useState('');
  const [pendingSync, setPendingSync] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>();
  const [compact, setCompact] = useState(false);
  const personId = person?.id;
  const desktop = window.worklogDesktop;
  const local = desktop ?? window.worklogBrowser;

  useEffect(() => {
    function update(enabled: boolean) {
      setCompact(enabled);
      if (enabled) setPage('today');
    }
    const detach = desktop?.onCompact?.(update);
    let disposed = false;
    void desktop?.compact?.().then(result => { if (!disposed && !result.error) update(Boolean(result.compact)); });
    return () => { disposed = true; detach?.(); };
  }, [desktop]);

  async function openOffline() {
    try {
      const result = await local?.offline(personId);
      if (result?.error) setError(result.error);
    } catch (err) { setError(message(err)); }
  }

  async function toggleCompact() {
    try {
      const result = await desktop?.setCompact?.(!compact);
      if (result?.error) setError(result.error);
    } catch (err) { setError(message(err)); }
  }

  useEffect(() => {
    setPendingSync(0);
    setSyncStatus(undefined);
  }, [personId]);

  useEffect(() => {
    if (!personId || !local) return;
    let cancelled = false;
    async function check() {
      try {
        const result = await local?.summary?.(personId);
        if (!cancelled && result?.pending !== undefined) setPendingSync(result.pending);
      } catch { /* The sync action reports connection errors when requested. */ }
    }
    if (connected) void local.remember(personId).then(check).catch(() => { void check(); });
    else void check();
    window.addEventListener('worklog:offline-change', check);
    window.addEventListener('pageshow', check);
    const timer = setInterval(check, 15000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('worklog:offline-change', check);
      window.removeEventListener('pageshow', check);
    };
  }, [personId, connected, local]);

  async function uploadOffline() {
    if (syncing || !local?.sync) return;
    setSyncing(true);
    setSyncStatus(undefined);
    try {
      const result = await local.sync();
      setSyncStatus(result);
      if (result.pending !== undefined) setPendingSync(result.pending);
      if (result.synced) setRefresh(value => value + 1);
    } catch (err) {
      setSyncStatus({ error: message(err) });
    } finally { setSyncing(false); }
  }

  useEffect(() => {
    if (!personId) return;
    const scheme = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    function connect() {
      if (closed) return;
      socket = new WebSocket(scheme + window.location.host + '/api/timer/presence?client=' + timerClientId);
      socket.onopen = () => window.dispatchEvent(new Event('worklog:timer-reconnected'));
      socket.onclose = () => { if (!closed) retry = setTimeout(connect, 2000); };
    }

    function leave() {
      closed = true;
      clearTimeout(retry);
      navigator.sendBeacon('/api/timer/disconnect', new Blob([JSON.stringify({ clientId: timerClientId })], { type: 'application/json' }));
      socket?.close(1000);
    }

    function restore(event: PageTransitionEvent) {
      if (!event.persisted || !closed) return;
      closed = false;
      connect();
    }

    connect();
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      closed = true;
      clearTimeout(retry);
      socket?.close(1000);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, [personId]);

  useEffect(() => {
    function connection(event: Event) { setConnected((event as CustomEvent<boolean>).detail); }
    function logout() { setPerson(null); setPage('today'); setAccountOpen(false); setShowPassword(false); }
    function offline() { setConnected(false); }
    window.addEventListener('worklog:connection', connection);
    window.addEventListener('worklog:logout', logout);
    window.addEventListener('offline', offline);
    const checkVersion = () => {
      void api<{ version?: string }>('/health').then(result => {
        setAvailableVersion(result.version && result.version !== version ? result.version : '');
      }).catch(() => {});
    };
    checkVersion();
    const timer = setInterval(checkVersion, 15000);
    return () => {
      window.removeEventListener('worklog:connection', connection);
      window.removeEventListener('worklog:logout', logout);
      window.removeEventListener('offline', offline);
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let ignore = false;
    async function load() {
      try {
        const value = await api<Person>('/me').catch(err => {
          if (err instanceof ApiError && err.status === 401) return null;
          throw err;
        });
        const info = value ? { required: false } : await api<{ required: boolean }>('/bootstrap');
        if (!ignore) { setPerson(value); setSetup(info.required); setError(''); }
      } catch (err) { if (!ignore) setError(message(err)); }
    }
    void load();
    return () => { ignore = true; };
  }, [refresh]);

  useEffect(() => {
    if (!person) return;
    let ignore = false;
    const load = async () => {
      try {
        const [allCategories, allPeople, reportMembers, self] = await Promise.all([api<Category[]>('/categories'),
          person.role === 'manager' ? api<Person[]>('/people') : Promise.resolve([]),
          api<ReportPerson[]>('/report-people'), api<Person>('/me')]);
        if (!ignore) {
          setCategories(allCategories); setPeople(allPeople); setReportPeople(reportMembers); setError('');
          if (self.view_all_reports !== person.view_all_reports || self.name !== person.name ||
            self.team_name !== person.team_name || self.is_admin !== person.is_admin) setPerson(self);
        }
      } catch (err) { if (!ignore) setError(message(err)); }
    };
    void load();
    const timer = setInterval(load, 30_000);
    return () => { ignore = true; clearInterval(timer); };
  }, [person, refresh]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  async function signOut() {
    try {
      await api('/logout', json('POST', { clientId: timerClientId }));
      await local?.forget().catch(() => {});
      setPerson(null); setSetup(false); setPage('today'); setAccountOpen(false);
    } catch (err) { setError(message(err)); }
  }

  if (person === undefined) return <main className="auth-screen auth-loading">
    <Logo />
    <small className="app-version">在线版本 v{version}</small>
    {error ? <><ErrorText error={error} /><button className="button primary" onClick={() => setRefresh(value => value + 1)}>重新连接</button>
      {local && <button className="button secondary" onClick={() => void openOffline()}>进入离线记录</button>}</> : <Loading />}
  </main>;
  if (!person) return <Login setup={setup} signIn={async value => {
    if (window.worklogBrowser) await window.worklogBrowser.remember(value.id).catch(() => {});
    setPerson(value); setSetup(false); setError('');
  }} />;

  return <div className={'app-layout' + (compact ? ' compact' : '')}>
    <aside className="sidebar">
      <Logo />
      <nav aria-label="主导航">
        {nav.filter(item => item.id !== 'settings' || person.role === 'manager').map(item =>
          <button key={item.id} aria-label={item.name} title={item.name} className={page === item.id ? 'nav-active' : ''} aria-current={page === item.id ? 'page' : undefined}
            onClick={() => { setPage(item.id); setAccountOpen(false); }}>
            <item.icon size={19} strokeWidth={1.9} /><span>{item.name}</span>
          </button>)}
      </nav>
      <div className="sidebar-bottom">
        <div className={'connection ' + (connected ? '' : 'disconnected')}>{connected ? <Wifi size={16} /> : <WifiOff size={16} />}
          <span>{connected ? '汇总主机已连接' : '汇总主机未连接'}</span>
        </div>
        <div className="sidebar-account">
          {accountOpen && <div className="account-menu">
            <button onClick={() => { setShowPassword(true); setAccountOpen(false); }}><Shield size={16} />修改密码</button>
            <button onClick={() => void signOut()}><LogOut size={16} />退出登录</button>
          </div>}
          <button className="account-button" aria-label="账号菜单" onClick={() => setAccountOpen(value => !value)} aria-expanded={accountOpen}>
            <span className="avatar">{person.name.slice(0, 1)}</span><span className="account-name"><strong>{person.name}</strong>
              <small title={person.team_name}>{person.is_admin ? '管理员' : person.role === 'manager' ? '组长' : '组员'} · {person.team_name}</small></span>
            <ChevronDown size={16} />
          </button>
        </div>
        <small className="app-version sidebar-version" title="在线版本">v{version}</small>
      </div>
    </aside>
    <main className="content">
      {desktop?.setCompact && <div className="workspace-view">
        {compact && <div><strong>组务</strong><span>{person.name} · v{version}</span></div>}
        <button className="button secondary small" onClick={() => void toggleCompact()}>{compact ? '打开完整工作台' : '桌面小窗'}</button>
      </div>}
      {connected && availableVersion && <div className="update-banner" role="status"><RefreshCw size={17} />
        汇总主机已更新到 {availableVersion}。保存正在填写的内容后即可刷新。
        <button className="link-button" onClick={() => window.location.reload()}>刷新应用</button>
      </div>}
      {!connected && <div className="connection-banner" role="status"><WifiOff size={18} />暂时连不上汇总主机。
        {local && <button className="link-button" onClick={() => void openOffline()}>进入离线记录</button>}
        <button className="link-button" onClick={() => setRefresh(value => value + 1)}>重新连接</button></div>}
      {page === 'today' && local?.sync && <section className="online-sync">
        <div className="online-sync-actions">
          <span>本机待同步 <strong>{pendingSync}</strong> 项</span>
          <button className="button secondary small" disabled={syncing || !connected || pendingSync === 0}
            onClick={() => void uploadOffline()}>{syncing ? '正在同步…' : '一键同步'}</button>
          <button className="link-button" onClick={() => void openOffline()}>离线记录</button>
        </div>
        {syncStatus && <div role="status" className="online-sync-result">
          {syncStatus.error || ('已同步 ' + (syncStatus.synced ?? 0) + ' 项。' + (syncStatus.failed ? '有记录需要处理。' : ''))}
          {syncStatus.issues?.length ? <ul>{syncStatus.issues.map((issue, index) =>
            <li key={index}>{issue.title} · {issue.error}</li>)}</ul> : null}
        </div>}
      </section>}
      {page === 'today' && !local && !window.isSecureContext && <div className="online-sync">通过 HTTPS 访问工作台即可启用网页版离线记录和一键同步。</div>}
      <ErrorText error={error} />
      {(page === 'today' || page === 'history') && <RecordsPage key={page} person={person} today={page === 'today'} historyDate={historyDate}
        compact={compact} refresh={refresh}
        setHistoryDate={setHistoryDate} categories={categories} notify={setToast} openToday={() => setPage('today')} />}
      {page === 'reports' && <Suspense fallback={<Loading />}><ReportsPage key={'reports/' + refresh + '/' + person.view_all_reports} person={person} people={reportPeople} notify={setToast} /></Suspense>}
      {page === 'settings' && person.role === 'manager' && <>
        {Boolean(person.is_admin) && desktop?.manageHost && <div className="online-sync-actions host-settings-action"><button className="button secondary small" onClick={() => {
          void desktop.manageHost?.().then(result => { if (result.error) setError(result.error); });
        }}>汇总主机管理</button></div>}
        <SettingsPage person={person} people={people} categories={categories} refresh={() => setRefresh(value => value + 1)} notify={setToast} />
      </>}
    </main>
    {toast && <div className="toast" role="status"><Check size={18} />{toast}</div>}
    {showPassword && <PasswordModal close={() => setShowPassword(false)} done={() => { setShowPassword(false); setToast('密码已更新'); }} />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
