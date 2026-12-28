import writeExcelFile, { type Image, type Row, type SheetData } from 'write-excel-file/node';
import { imageSize } from 'image-size';
import { PNG } from 'pngjs';
import webp from 'webp-wasm';
import type { DayRow, Report } from '../src/model';

export interface ReportImage { row: DayRow; name: string; mime: string; bytes: Uint8Array }

function header(labels: string[]): Row {
  return labels.map(value => ({ value, fontWeight: 'bold', backgroundColor: '#EAF1FB', textColor: '#152D4E', height: 24, alignVertical: 'center' }));
}

function hours(seconds: number) { return { value: seconds / 3600, format: '0.00' }; }
function proportion(value: number) { return { value, format: '0.00%' }; }
function columns(widths: number[]) { return widths.map(width => ({ width })); }

async function imagesSheet(shots: ReportImage[]) {
  const data: SheetData = [header(['日期', '成员', '工作分类', '任务', '截图文件名', '工作截图'])];
  const images: Image[] = [];
  if (!shots.length) data.push(['当前范围内没有可导出的截图']);
  for (const shot of shots) {
    const row: Row = [shot.row.date, shot.row.person, shot.row.category, shot.row.title, shot.name];
    try {
      const size = imageSize(shot.bytes);
      const { width, height } = size;
      if (!width || !height || width * height > 48_000_000) throw Error('图片尺寸超出支持范围');
      const scale = Math.min(420 / width, 230 / height, 1);
      let content: Buffer = Buffer.from(shot.bytes);
      let contentType = shot.mime;
      if (shot.mime === 'image/webp') {
        const decoded = await webp.decode(Uint8Array.from(shot.bytes).buffer);
        const png = new PNG({ width: decoded.width, height: decoded.height });
        png.data = Buffer.from(decoded.data);
        content = PNG.sync.write(png);
        contentType = 'image/png';
      }
      images.push({
        content, contentType, width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
        dpi: 96, anchor: { row: data.length + 1, column: 6 }, offsetX: 5, offsetY: 5, title: shot.name,
      });
      row.push({ value: '', height: Math.max(25, Math.ceil(height * scale * .75 + 8)) });
    } catch {
      row.push('图片格式或尺寸无法在工作簿中显示');
    }
    data.push(row);
  }
  return { sheet: '工作截图', data, images, columns: columns([15, 17, 20, 32, 29, 64]), stickyRowsCount: 1 };
}

export async function exportReport(report: Report, screenshots?: ReportImage[], teamName?: string) {
  const overview: SheetData = [
    header(['报表信息', '数值']),
    ...(teamName ? [['所属小组', teamName]] : []),
    ['起始日期', report.from], ['结束日期', report.to],
    ['有记录人数', report.people], ['有记录成员日', report.days],
    ['实际记录工时（小时）', hours(report.seconds)], ['当前未结束的计时', report.pending],
  ];

  const summary: SheetData = [header(['工作分类', '任务名称', '实际工时（小时）', '报表占比'])];
  for (const group of report.groups) {
    summary.push([{ value: group.name, fontWeight: 'bold' }, '分类小计', hours(group.seconds), proportion(group.proportion)]);
    for (const task of group.tasks) {
      summary.push([group.name, task.title, hours(task.seconds), proportion(task.proportion)]);
    }
  }

  const records: SheetData = [header(['日期', '成员', '分类', '任务', '工作内容', '记录方式', '实际工时（小时）', '当日占比'])];
  for (const row of report.rows) {
    records.push([row.date, row.person, row.category, row.title, { value: row.notes, wrap: true }, row.source, hours(row.seconds), proportion(row.proportion)]);
  }

  const members: SheetData = [header(['成员', '状态', '有记录天数', '任务数', '实际工时（小时）', '未结束计时'])];
  for (const item of report.members ?? []) {
    members.push([item.name, item.enabled ? '启用' : '停用', item.days, item.tasks, hours(item.seconds), item.pending]);
  }
  return Buffer.from(await writeExcelFile([
    { sheet: '报表信息', data: overview, columns: columns([28, 22]) },
    { sheet: '分类汇总', data: summary, columns: columns([22, 32, 23, 18]), stickyRowsCount: 1 },
    { sheet: '成员任务明细', data: records, columns: columns([16, 18, 18, 30, 45, 16, 23, 18]), stickyRowsCount: 1 },
    ...(screenshots === undefined ? [] : [await imagesSheet(screenshots)]),
    ...(report.members ? [{ sheet: '成员统计', data: members, columns: columns([22, 12, 16, 12, 22, 18]), stickyRowsCount: 1 }] : []),
  ]).toBuffer());
}
