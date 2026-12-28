import { useEffect, useState, type FormEvent } from 'react';
import { FolderTree, Pencil, Plus, UserRound, Users } from 'lucide-react';
import { api, json, message } from './api';
import { Empty, ErrorText, Modal } from './components';
import type { Category, Person } from './model';

const palette = ['#4267e7', '#129984', '#a35cd0', '#df822e', '#d45372', '#247eaf', '#707de0', '#748495'];

interface Team { id: number; name: string; leader: string; username: string; members: number }

export function SettingsPage({ person, people, categories, refresh, notify }: {
  person: Person; people: Person[]; categories: Category[]; refresh: () => void; notify: (text: string) => void;
}) {
  const [section, setSection] = useState<'people' | 'categories' | 'teams'>('people');
  const [editor, setEditor] = useState<{ type: 'person'; value?: Person } | { type: 'category'; value?: Category } | { type: 'team'; value?: Team }>();
  const [teams, setTeams] = useState<Team[]>([]);
  const [error, setError] = useState('');
  const [change, setChange] = useState(0);
  useEffect(() => {
    if (section !== 'teams' || !person.is_admin) return;
    let ignore = false;
    setError('');
    void api<Team[]>('/teams').then(rows => { if (!ignore) setTeams(rows); })
      .catch(err => { if (!ignore) setError(message(err)); });
    return () => { ignore = true; };
  }, [section, change, person.is_admin]);
  return <>
    <header className="page-head"><div><div className="page-kicker">{person.team_name}</div><h1>组长设置</h1>
      <p>{section === 'teams' ? '为每个小组分配独立的组长账号，工作记录按组隔离。' : '管理本组的成员账号和工作分类。'}</p></div>
      <button className="button primary" onClick={() => setEditor({ type: section === 'people' ? 'person' : section === 'teams' ? 'team' : 'category' })}><Plus size={18} />
        {section === 'people' ? '添加成员' : section === 'teams' ? '创建小组' : '添加分类'}
      </button>
    </header>
    <section className="panel">
      <div className="panel-heading">
        <div className="segments" aria-label="组长设置分区">
          <button className={section === 'people' ? 'selected' : ''} onClick={() => setSection('people')}><Users size={17} />成员账号</button>
          <button className={section === 'categories' ? 'selected' : ''} onClick={() => setSection('categories')}><FolderTree size={17} />工作分类</button>
          {Boolean(person.is_admin) && <button className={section === 'teams' ? 'selected' : ''} onClick={() => setSection('teams')}><Users size={17} />小组管理</button>}
        </div>
      </div>
      {section === 'teams' ? <>
        <ErrorText error={error} />
        <div className="table-scroll"><table className="data-table">
          <thead><tr><th>小组名称</th><th>组长</th><th>组长账号</th><th>启用组员数</th><th className="right">操作</th></tr></thead>
          <tbody>{teams.map(team => <tr key={team.id}>
            <td><strong>{team.name}</strong>{team.id === person.team_id && <small className="muted">（本组）</small>}</td>
            <td>{team.leader}</td><td>{team.username}</td><td>{team.members}</td>
            <td className="right"><button className="link-button" onClick={() => setEditor({ type: 'team', value: team })}><Pencil size={14} />改组名</button></td>
          </tr>)}</tbody>
        </table></div>
      </> : section === 'people' ? (people.length ? <div className="table-scroll"><table className="data-table">
        <thead><tr><th>成员</th><th>登录账号</th><th>角色</th><th>状态</th><th className="right">操作</th></tr></thead>
        <tbody>{people.map(item => <tr key={item.id}>
          <td><div className="user-cell"><span className="avatar">{item.name.slice(0, 1)}</span><strong>{item.name}</strong></div></td>
          <td>{item.username}</td><td>{item.role === 'manager' ? person.is_admin && item.id === person.id ? '管理员兼组长' : '组长' : item.view_all_reports ? '成员 · 全组统计' : '成员'}</td>
          <td><span className={'status-pill ' + (item.enabled ? 'enabled' : '')}>{item.enabled ? '启用' : '停用'}</span></td>
          <td className="right">{item.role === 'member' && <button className="link-button" onClick={() => setEditor({ type: 'person', value: item })}><Pencil size={14} />编辑</button>}</td>
        </tr>)}</tbody>
      </table></div> : <Empty icon={<UserRound size={23} />}>尚无成员账号</Empty>) :
        (categories.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th>工作分类</th><th>状态</th><th className="right">操作</th></tr></thead>
          <tbody>{categories.map(item => <tr key={item.id}>
            <td><strong className="tag"><i style={{ background: item.color }} />{item.name}</strong></td>
            <td><span className={'status-pill ' + (item.enabled ? 'enabled' : '')}>{item.enabled ? '启用' : '停用'}</span></td>
            <td className="right"><button className="link-button" onClick={() => setEditor({ type: 'category', value: item })}><Pencil size={14} />编辑</button></td>
          </tr>)}</tbody>
        </table></div> : <Empty icon={<FolderTree size={23} />}>尚无工作分类</Empty>)}
    </section>
    {editor?.type === 'team' && <TeamEditor team={editor.value} close={() => setEditor(undefined)} done={() => {
      setChange(count => count + 1);
      if (editor.value?.id === person.team_id) refresh();
      notify(editor.value ? '小组名称已保存' : '小组已创建，组长可用新账号登录并添加本组成员');
      setEditor(undefined);
    }} />}
    {editor?.type === 'person' && <PersonEditor person={editor.value} close={() => setEditor(undefined)} done={() => {
      refresh(); setEditor(undefined); notify('成员账号已保存');
    }} />}
    {editor?.type === 'category' && <CategoryEditor category={editor.value} close={() => setEditor(undefined)} done={() => {
      refresh(); setEditor(undefined); notify('工作分类已保存');
    }} />}
  </>;
}

function TeamEditor({ team, close, done }: { team?: Team; close: () => void; done: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = form.get('teamName');
    setBusy(true);
    setError('');
    try {
      await api(team ? '/teams/' + team.id : '/teams', json(team ? 'PATCH' : 'POST', team ? { name } : {
        name, leader: { name: form.get('name'), username: form.get('username'), password: form.get('password') },
      }));
      done();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }
  return <Modal title={team ? '修改小组名称' : '创建小组'} close={() => { if (!busy) close(); }}>
    <form onSubmit={save}>
      <fieldset className="form-body" disabled={busy}>
        <label>小组名称<input name="teamName" defaultValue={team?.name} autoFocus maxLength={40} required /></label>
        {!team && <>
          <label>组长姓名<input name="name" autoComplete="off" maxLength={40} required /></label>
          <label>组长登录账号<input name="username" autoComplete="off" placeholder="全站唯一，2–32 位英文、数字或 ._-" required minLength={2} maxLength={32} pattern="[A-Za-z0-9_.\-]{2,32}" /></label>
          <label>组长初始密码<input name="password" type="password" autoComplete="new-password" required minLength={10} maxLength={128} placeholder="至少 10 个字符" /></label>
          <p className="muted">新组会获得独立的工作分类。组长登录后可添加成员、统计和导出本组工作。</p>
        </>}
        <ErrorText error={error} />
      </fieldset>
      <div className="dialog-actions">
        <button className="button secondary" type="button" disabled={busy} onClick={close}>取消</button>
        <button className="button primary" disabled={busy}>{busy ? '正在保存…' : team ? '保存组名' : '创建小组'}</button>
      </div>
    </form>
  </Modal>;
}

function PersonEditor({ person, close, done }: { person?: Person; close: () => void; done: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name'));
    const password = String(form.get('password') ?? '');
    setBusy(true);
    try {
      await api(person ? '/people/' + person.id : '/people', json(person ? 'PATCH' : 'POST', person ?
        { name, enabled: form.has('enabled'), password: password || undefined, viewAllReports: form.has('viewAllReports') } :
        { name, username: form.get('username'), password, viewAllReports: form.has('viewAllReports') }));
      done();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }
  return <Modal title={person ? '编辑成员账号' : '添加成员账号'} close={() => { if (!busy) close(); }}>
    <form onSubmit={submit}>
      <fieldset className="form-body" disabled={busy}>
        <label>成员姓名<input name="name" autoFocus defaultValue={person?.name} maxLength={40} required /></label>
        <label>登录账号<input name="username" defaultValue={person?.username} readOnly={Boolean(person)} autoComplete="off" required minLength={2} maxLength={32} pattern="[A-Za-z0-9_.\-]{2,32}" /></label>
        <label>{person ? '重置密码（选填）' : '初始密码'}<input name="password" type="password" autoComplete="new-password" placeholder="至少 10 个字符" required={!person} minLength={10} maxLength={128} /></label>
        {person && <label className="checkbox"><input name="enabled" type="checkbox" defaultChecked={Boolean(person.enabled)} />允许该成员登录</label>}
        <label className="checkbox"><input name="viewAllReports" type="checkbox" defaultChecked={Boolean(person?.view_all_reports)} />允许查看和导出全组统计</label>
        <ErrorText error={error} />
      </fieldset>
      <div className="dialog-actions"><button className="button secondary" type="button" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy}>{busy ? '正在保存…' : '保存账号'}</button></div>
    </form>
  </Modal>;
}

function CategoryEditor({ category, close, done }: { category?: Category; close: () => void; done: () => void }) {
  const [color, setColor] = useState(category?.color ?? palette[0]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await api(category ? '/categories/' + category.id : '/categories', json(category ? 'PUT' : 'POST',
        { name: form.get('name'), enabled: form.has('enabled'), color }));
      done();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }
  return <Modal title={category ? '编辑工作分类' : '添加工作分类'} close={() => { if (!busy) close(); }}>
    <form onSubmit={submit}>
      <fieldset className="form-body" disabled={busy}>
        <label>分类名称<input name="name" defaultValue={category?.name} autoFocus required maxLength={40} /></label>
        <div><p className="field-label">标记颜色</p><div className="palette">{palette.map((item, index) => <button type="button" key={item}
          aria-label={'颜色 ' + (index + 1)} aria-pressed={color === item} className={color === item ? 'chosen' : ''} onClick={() => setColor(item)}
          style={{ background: item }} />)}</div></div>
        <label className="checkbox"><input name="enabled" type="checkbox" defaultChecked={category ? Boolean(category.enabled) : true} />在新任务中启用</label>
        <ErrorText error={error} />
      </fieldset>
      <div className="dialog-actions"><button type="button" className="button secondary" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy}>{busy ? '正在保存…' : '保存分类'}</button></div>
    </form>
  </Modal>;
}
