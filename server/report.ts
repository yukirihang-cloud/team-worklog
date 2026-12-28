import { addDays, dayStart, type DayRow, type ReportPerson, type Report, type ReportGroup, type WorkRecord } from '../src/model';

export function summarizeMembers(report: Report, people: ReportPerson[], records: WorkRecord[]) {
  const totals = new Map(people.map(person => [person.id, {
    person, dates: new Set<string>(), tasks: new Set<number>(), seconds: 0, pending: 0,
  }]));
  for (const row of report.rows) {
    if (row.recordId === null) continue;
    const item = totals.get(row.userId)!;
    item.dates.add(row.date);
    item.tasks.add(row.recordId);
    item.seconds += row.seconds;
  }
  for (const record of records) {
    if (record.segments.some(segment => segment.end_ms === null)) totals.get(record.user_id)!.pending++;
  }
  return [...totals.values()].map(({ person, dates, tasks, seconds, pending }) => ({
    ...person, days: dates.size, tasks: tasks.size, seconds, pending,
  }));
}

export function makeReport(records: WorkRecord[], from: string, to: string): Report {
  const byPersonDay = new Map<string, DayRow[]>();
  const people = new Set<number>();
  const groups = new Map<number | null, ReportGroup>();
  let pending = 0;
  let seconds = 0;

  const rangeEnd = dayStart(addDays(to, 1));
  for (const record of records) {
    if (record.segments.some(segment => segment.end_ms === null && segment.start_ms < rangeEnd)) pending++;
    const closed = record.segments.filter(segment => segment.end_ms !== null);
    for (let date = from; date <= to; date = addDays(date, 1)) {
      const start = dayStart(date);
      const end = dayStart(addDays(date, 1));
      const overlap = closed.reduce((sum, segment) =>
        sum + Math.max(0, Math.min(segment.end_ms!, end) - Math.max(segment.start_ms, start)), 0);
      if (record.mode === 'share' ? date !== record.day : overlap <= 0) continue;

      const key = record.user_id + '/' + date;
      const rows = byPersonDay.get(key) ?? [];
      rows.push({
        date, userId: record.user_id, person: record.person, recordId: record.id,
        categoryId: record.category_id, category: record.category, color: record.color,
        title: record.title, notes: record.notes, seconds: Math.max(0, overlap / 1000),
        proportion: (record.share_bp ?? 0) / 10000,
        source: record.mode === 'share' ? '手填比例' : '计时',
      });
      byPersonDay.set(key, rows);
      people.add(record.user_id);
    }
  }

  for (const rows of byPersonDay.values()) {
    const totalSeconds = rows.reduce((sum, row) => sum + row.seconds, 0);
    const remaining = Math.max(0, 1 - rows.reduce((sum, row) => sum + row.proportion, 0));
    seconds += totalSeconds;

    if (totalSeconds) {
      for (const row of rows) {
        if (row.source === '计时') row.proportion = remaining * row.seconds / totalSeconds;
      }
    } else if (remaining > 1e-9) {
      rows.push({
        ...rows[0], recordId: null, categoryId: null, category: '未分配', color: '#9ca8b9',
        title: '未分配', notes: '', seconds: 0, proportion: remaining, source: '未分配',
      });
    }

    for (const row of rows) {
      const group = groups.get(row.categoryId) ?? {
        id: row.categoryId, name: row.category, color: row.color, seconds: 0, proportion: 0, tasks: [],
      };
      group.seconds += row.seconds;
      group.proportion += row.proportion / byPersonDay.size;
      let task = group.tasks.find(item => item.title === row.title);
      if (!task) {
        task = { title: row.title, seconds: 0, proportion: 0 };
        group.tasks.push(task);
      }
      task.seconds += row.seconds;
      task.proportion += row.proportion / byPersonDay.size;
      groups.set(row.categoryId, group);
    }
  }

  return {
    from, to, days: byPersonDay.size, people: people.size, seconds, pending,
    groups: [...groups.values()].sort((a, b) => b.proportion - a.proportion)
      .map(group => ({ ...group, tasks: group.tasks.sort((a, b) => b.proportion - a.proportion) })),
    rows: [...byPersonDay.values()].flat().sort((a, b) =>
      a.date.localeCompare(b.date) || a.person.localeCompare(b.person, 'zh-CN')),
  };
}
