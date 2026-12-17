import { useState, type FormEvent } from 'react';
import { FolderTree, Pencil, Plus, UserRound, Users } from 'lucide-react';
import { api, json, message } from './api';
import { Empty, ErrorText, Modal } from './components';
import type { Category, Person } from './model';

const palette = ['#4267e7', '#129984', '#a35cd0', '#df822e', '#d45372', '#247eaf', '#707de0', '#748495'];

export function SettingsPage({ people, categories, refresh, notify }: {
  people: Person[]; categories: Category[]; refresh: () => void; notify: (text: string) => void;
}) {
  const [section, setSection] = useState<'people' | 'categories'>('people');
  const [editor, setEditor] = useState<{ type: 'person'; value?: Person } | { type: 'category'; value?: Category }>();
  return <>
    <header className="page-head"><div><div className="page-kicker">团队管理</div><h1>组长设置</h1><p>管理成员登录账号和全组统一使用的工作分类。</p></div>
      <button className="button primary" onClick={() => setEditor({ type: section === 'people' ? 'person' : 'category' })}><Plus size={18} />
        {section === 'people' ? '添加成员' : '添加分类'}
      </button>
    </header>
    <section className="panel">
      <div className="panel-heading">
        <div className="segments">
          <button className={section === 'people' ? 'selected' : ''} onClick={() => setSection('people')}><Users size={17} />成员账号</button>
          <button className={section === 'categories' ? 'selected' : ''} onClick={() => setSection('categories')}><FolderTree size={17} />工作分类</button>
        </div>
      </div>
      {section === 'people' ? (people.length ? <div className="table-scroll"><table className="data-table">
        <thead><tr><th>成员</th><th>登录账号</th><th>角色</th><th>状态</th><th className="right">操作</th></tr></thead>
        <tbody>{people.map(item => <tr key={item.id}>
          <td><div className="user-cell"><span className="avatar">{item.name.slice(0, 1)}</span><strong>{item.name}</strong></div></td>
          <td>{item.username}</td><td>{item.role === 'manager' ? '组长' : item.view_all_reports ? '成员 · 全组统计' : '成员'}</td>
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
    {editor?.type === 'person' && <PersonEditor person={editor.value} close={() => setEditor(undefined)} done={() => {
      refresh(); setEditor(undefined); notify('成员账号已保存');
    }} />}
    {editor?.type === 'category' && <CategoryEditor category={editor.value} close={() => setEditor(undefined)} done={() => {
      refresh(); setEditor(undefined); notify('工作分类已保存');
    }} />}
  </>;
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
