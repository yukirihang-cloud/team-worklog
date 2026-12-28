import { useEffect, useRef, useState } from 'react';
import { BarChart3, CalendarDays, ChevronDown, ChevronRight, Clock3, Download, FileSpreadsheet, ImageDown, LayoutGrid, ListTree, PieChart, Users } from 'lucide-react';
import { use, init, type EChartsType } from 'echarts/core';
import { PieChart as EChartsPie, TreemapChart } from 'echarts/charts';
import { TitleComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { api, message } from './api';
import { Empty, ErrorText, Loading, Modal } from './components';
import { canViewTeam, dayKey, duration, percent, type Period, type Person, type ReportPerson, type Report, type WorkRecord } from './model';
import { RecordDetail } from './records';
import { timeoutSignal } from './timeout';

use([EChartsPie, TreemapChart, TitleComponent, TooltipComponent, CanvasRenderer]);
const periods = { day: '日报', week: '周报', month: '月报' };
type View = 'table' | 'pie' | 'tree';

function download(url: string, filename: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
}

function Chart({ report, view, caption, registry }: {
  report: Report; view: 'pie' | 'tree'; caption: string; registry: React.RefObject<EChartsType | null>;
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const chart = init(node, undefined, { renderer: 'canvas' });
    registry.current = chart;
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(node);
    return () => { resize.disconnect(); registry.current = null; chart.dispose(); };
  }, [registry]);
  useEffect(() => {
    if (!registry.current) return;
    const series = report.groups.filter(group => group.proportion > 0);
    const data = series.map(group => ({
      name: group.name, value: Number((group.proportion * 100).toFixed(6)), itemStyle: { color: group.color },
      children: group.tasks.filter(task => task.proportion > 0).map(task => ({
        name: task.title, value: Number((task.proportion * 100).toFixed(6)),
      })),
    }));
    registry.current.setOption({
      backgroundColor: '#fff',
      animation: false,
      textStyle: { fontFamily: 'Microsoft YaHei UI, sans-serif' },
      title: { text: caption, top: 13, left: 20, textStyle: { fontSize: 14, fontWeight: 500, color: '#53647f' } },
      tooltip: { formatter: '{b} · {c}%', renderMode: 'richText', confine: true },
      series: view === 'pie' ? [{
        type: 'pie', radius: ['43%', '71%'], center: ['50%', '54%'], stillShowZeroSum: false,
        itemStyle: { borderRadius: 6, borderColor: '#fff', borderWidth: 3 },
        label: { show: true, formatter: '{b}\n{d}%', color: '#344661' }, data,
      }] : [{
        type: 'treemap', left: 20, right: 20, top: 52, bottom: 40,
        data, roam: false, nodeClick: 'zoomToNode', leafDepth: 1,
        breadcrumb: { show: true, bottom: 5 },
        label: { show: true, formatter: '{b}\n{c}%', overflow: 'truncate' },
        levels: [
          { itemStyle: { borderColor: '#fff', borderWidth: 0, gapWidth: 4 } },
          { itemStyle: { borderColor: '#fff', borderWidth: 2, gapWidth: 2 }, colorSaturation: [0.47, 0.73] },
          { itemStyle: { borderColor: '#fff', borderWidth: 2, gapWidth: 1 } },
        ],
      }],
    }, true);
  }, [report, view, caption, registry]);

  const legend = report.groups.filter(group => group.proportion > 0);
  return <><div ref={container} className="chart-area" role="img" aria-label={caption + (view === 'pie' ? '饼图' : '面积树图')} />
    <div className="chart-legend">{legend.map(group => <span key={group.id ?? 'none'}><i style={{ background: group.color }} />{group.name}<strong>{percent(group.proportion)}</strong></span>)}</div>
  </>;
}

function ReportTable({ report, person, viewTask }: { report: Report; person: Person; viewTask: (id: number) => void }) {
  return <div className="report-table">
    <div className="report-grid report-header"><span>工作分类 / 任务</span><span>实际工时</span><span>报表占比</span></div>
    {report.groups.map(group => <details className="report-group" key={group.id ?? 'unallocated'}>
      <summary className="report-grid"><span><ChevronRight size={17} /><i style={{ background: group.color }} />{group.name}</span>
        <span>{duration(group.seconds)}</span><span><strong>{percent(group.proportion)}</strong></span>
      </summary>
      {group.tasks.map(task => <details className="report-task" key={task.title}>
        <summary className="report-grid"><span><ChevronRight size={15} />{task.title}</span>
          <span>{duration(task.seconds)}</span><span>{percent(task.proportion)}</span>
        </summary>
        <div className="table-scroll"><table className="data-table inner-table">
          <thead><tr><th>日期</th><th>成员</th><th>用时</th><th>成员当日占比</th><th className="right">任务详情</th></tr></thead>
          <tbody>{report.rows.filter(row => row.categoryId === group.id && row.title === task.title).map(row =>
            <tr key={row.date + '/' + row.userId + '/' + row.recordId}>
              <td>{row.date}</td><td>{row.person}</td><td>{row.source === '计时' ? duration(row.seconds) : '—'}</td><td>{percent(row.proportion)}</td>
              <td className="right">{row.recordId !== null && (person.role === 'manager' || row.userId === person.id) &&
                <button className="link-button" onClick={() => viewTask(row.recordId!)}>查看</button>}</td>
            </tr>)}</tbody>
        </table></div>
      </details>)}
    </details>)}
  </div>;
}

export function ReportsPage({ person, people, notify }: { person: Person; people: ReportPerson[]; notify: (text: string) => void }) {
  const [period, setPeriod] = useState<Period>('week');
  const [date, setDate] = useState(dayKey());
  const [member, setMember] = useState(canViewTeam(person) ? 'all' : String(person.id));
  const [view, setView] = useState<View>('table');
  const [result, setResult] = useState<{ key: string; report: Report }>();
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportOptions, setExportOptions] = useState(false);
  const [includeImages, setIncludeImages] = useState(false);
  const [detail, setDetail] = useState<WorkRecord>();
  const chart = useRef<EChartsType | null>(null);
  const query = '?' + new URLSearchParams({ period, date, member });
  const report = result?.key === query ? result.report : undefined;
  const scope = member === 'all' ? '全组' : people.find(item => String(item.id) === member)?.name ?? person.name;

  useEffect(() => {
    let stopped = false;
    setError('');
    async function refresh() {
      try {
        const data = await api<Report>('/reports' + query);
        if (!stopped) { setResult({ key: query, report: data }); setError(''); }
      } catch (err) { if (!stopped) setError(message(err)); }
    }
    void refresh();
    const timer = setInterval(refresh, 30_000);
    return () => { stopped = true; clearInterval(timer); };
  }, [query]);

  async function excel() {
    if (!report) return;
    setExporting(true);
    try {
      const response = await fetch('/api/reports/export' + query + '&images=' + Number(includeImages), { cache: 'no-store', signal: timeoutSignal(90000) });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || '导出失败，请检查连接或重新登录');
      }
      const link = URL.createObjectURL(await response.blob());
      download(link, person.team_name + '_' + scope + periods[period] + '_' + report.from + (includeImages ? '_带截图' : '') + '.xlsx');
      setTimeout(() => URL.revokeObjectURL(link), 15000);
      notify('已生成 Excel 报表');
      setExportOptions(false);
    } catch (err) { setError(message(err)); }
    finally { setExporting(false); }
  }

  function png() {
    if (!chart.current || !report) return;
    const url = chart.current.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#fff' });
    download(url, scope + periods[period] + '_' + report.from + '.png');
    notify('已生成 PNG 图表');
  }

  async function viewTask(id: number) {
    try { setDetail(await api<WorkRecord>('/records/' + id)); }
    catch (err) { setError(message(err)); }
  }

  return <>
    <header className="page-head"><div><div className="page-kicker">{person.team_name} · 数据分析</div><h1>统计报表</h1><p>按日期和成员查看工作内容分布。</p></div>
      <div className="head-actions">
        {view !== 'table' && <button className="button secondary" disabled={!report?.groups.length} onClick={png}><ImageDown size={17} />导出 PNG</button>}
        <button className="button primary" disabled={exporting || !report} onClick={() => { setError(''); setExportOptions(true); }}><Download size={17} />导出 Excel</button>
      </div>
    </header>
    <section className="panel report-filters">
      <div className="segments" aria-label="报表周期">{(Object.keys(periods) as Period[]).map(key =>
        <button className={period === key ? 'selected' : ''} key={key} onClick={() => setPeriod(key)}>{periods[key]}</button>)}</div>
      <label className="inline-label"><CalendarDays size={17} /><input type="date" aria-label="报表日期" max={dayKey()} value={date}
        onChange={event => { if (event.target.value) setDate(event.target.value); }} /></label>
      {canViewTeam(person) && <label className="inline-label"><Users size={17} /><select value={member} aria-label="统计成员" onChange={event => setMember(event.target.value)}>
        <option value="all">全组成员</option>{people.map(item => <option value={item.id} key={item.id}>{item.name}{item.enabled ? '' : '（停用）'}</option>)}
      </select><ChevronDown size={15} /></label>}
      {report && <span className="report-range">{report.from === report.to ? report.from : report.from + ' 至 ' + report.to}</span>}
    </section>
    {exportOptions && <Modal title="导出 Excel" close={() => { if (!exporting) setExportOptions(false); }}>
      <fieldset className="form-body" aria-label="导出内容" disabled={exporting}>
        <label className="checkbox export-option">
          <input type="radio" name="images" checked={!includeImages} onChange={() => setIncludeImages(false)} />
          <span>不带截图</span>
        </label>
        <label className="checkbox export-option">
          <input type="radio" name="images" checked={includeImages} onChange={() => setIncludeImages(true)} />
          <span>带截图（嵌入独立分表）</span>
        </label>
        {person.role !== 'manager' && canViewTeam(person) && includeImages && <p className="muted">全组统计授权仅涵盖统计数据，Excel 会嵌入您自己的截图。</p>}
        <ErrorText error={error} />
      </fieldset>
      <div className="dialog-actions">
        <button className="button secondary" disabled={exporting} onClick={() => setExportOptions(false)}>取消</button>
        <button className="button primary" disabled={exporting} onClick={() => void excel()}>{exporting ? '正在导出…' : '确认导出'}</button>
      </div>
    </Modal>}
    <section className="metrics">
      <div className="metric"><span className="metric-icon blue"><Clock3 size={19} /></span><div><span>实际工时</span><strong>{report ? duration(report.seconds) : '—'}</strong></div></div>
      <div className="metric"><span className="metric-icon green"><Users size={19} /></span><div><span>有记录人数</span><strong>{report?.people ?? '—'}<small> 人</small></strong></div></div>
      <div className="metric"><span className="metric-icon violet"><CalendarDays size={19} /></span><div><span>有记录成员日</span><strong>{report?.days ?? '—'}<small> 天</small></strong></div></div>
    </section>
    {report?.members && <section className="panel member-summary">
      <div className="panel-heading"><h2>成员统计</h2></div>
      <div className="table-scroll"><table className="data-table">
        <thead><tr><th>成员</th><th>有记录天数</th><th>任务数</th><th>实际工时</th><th>未结束计时</th><th>操作</th></tr></thead>
        <tbody>{report.members.map(item => <tr key={item.id}>
          <th scope="row">{item.name}{item.enabled ? '' : '（停用）'}</th>
          <td>{item.days}</td><td>{item.tasks}</td><td>{duration(item.seconds)}</td><td>{item.pending}</td>
          <td><button className="link-button" onClick={() => setMember(String(item.id))}>查看个人</button></td>
        </tr>)}</tbody>
      </table></div>
    </section>}
    <section className="panel">
      <div className="panel-heading"><div><h2>工作占比</h2><p>按成员的每个有记录日等权计算{report?.pending ? ' · ' + report.pending + ' 项计时尚未结束' : ''}</p></div>
        <div className="segments view-tabs" aria-label="报表视图">
          <button className={view === 'table' ? 'selected' : ''} onClick={() => setView('table')}><ListTree size={16} />表格</button>
          <button className={view === 'pie' ? 'selected' : ''} onClick={() => setView('pie')}><PieChart size={16} />饼图</button>
          <button className={view === 'tree' ? 'selected' : ''} onClick={() => setView('tree')}><LayoutGrid size={16} />树状图</button>
        </div>
      </div>
      <ErrorText error={error} />
      {!report && !error && <Loading />}
      {report && !report.groups.length && <Empty icon={<BarChart3 size={24} />}>所选范围内暂无可统计的记录</Empty>}
      {report && report.groups.length > 0 && (view === 'table' ? <ReportTable report={report} person={person} viewTask={id => void viewTask(id)} /> :
        <Chart report={report} view={view} caption={scope + periods[period] + ' · ' + report.from + (report.from === report.to ? '' : ' 至 ' + report.to)} registry={chart} />)}
      <div className="report-foot"><FileSpreadsheet size={16} /> <span>Excel 包含分类汇总和成员任务明细</span></div>
    </section>
    {detail && <RecordDetail initial={detail} person={person} close={() => setDetail(undefined)} changed={() => {}} />}
  </>;
}
