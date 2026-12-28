export type Role = 'manager' | 'member';
export type Mode = 'time' | 'share';
export type Period = 'day' | 'week' | 'month';

export interface Person {
  id: number; username: string; name: string; role: Role; enabled: number; view_all_reports?: number;
  team_id: number; team_name: string; is_admin: number;
}
export type ReportPerson = Pick<Person, 'id' | 'name' | 'enabled'>;
export function canViewTeam(person: Person) { return person.role === 'manager' || Boolean(person.view_all_reports); }
export interface Category { id: number; name: string; color: string; enabled: number }
export interface Screenshot { id: number; name: string }
export interface TimeSegment { start_ms: number; end_ms: number | null }

export interface WorkRecord {
  id: number;
  user_id: number;
  person: string;
  category_id: number;
  category: string;
  color: string;
  title: string;
  notes: string;
  mode: Mode;
  day: string | null;
  start_ms: number | null;
  end_ms: number | null;
  share_bp: number | null;
  revision: number;
  paused: number;
  segments: TimeSegment[];
  screenshots: Screenshot[];
}

export function recordedMilliseconds(segments: TimeSegment[], now?: number) {
  return segments.reduce((total, segment) =>
    total + Math.max(0, (segment.end_ms ?? now ?? segment.start_ms) - segment.start_ms), 0);
}

export interface DayRow {
  date: string;
  userId: number;
  person: string;
  recordId: number | null;
  categoryId: number | null;
  category: string;
  color: string;
  title: string;
  notes: string;
  seconds: number;
  proportion: number;
  source: '计时' | '手填比例' | '未分配';
}

export interface ReportGroup {
  id: number | null;
  name: string;
  color: string;
  seconds: number;
  proportion: number;
  tasks: { title: string; seconds: number; proportion: number }[];
}

export interface Report {
  members?: (ReportPerson & { days: number; tasks: number; seconds: number; pending: number })[];
  from: string;
  to: string;
  days: number;
  people: number;
  seconds: number;
  pending: number;
  groups: ReportGroup[];
  rows: DayRow[];
}

export const DAY_MS = 86_400_000;
const OFFSET_MS = 8 * 3_600_000;

export function localInput(timestamp = Date.now()) {
  return new Date(timestamp + OFFSET_MS).toISOString().slice(0, 16);
}

export function dayKey(timestamp = Date.now()) {
  return localInput(timestamp).slice(0, 10);
}

export function dayStart(date: string) {
  return Date.parse(date + 'T00:00:00+08:00');
}

export function addDays(date: string, days: number) {
  return dayKey(dayStart(date) + days * DAY_MS);
}

export function dateRange(period: Period, date: string) {
  if (period === 'week') {
    const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
    const from = addDays(date, -((weekday + 6) % 7));
    return { from, to: addDays(from, 6) };
  }
  if (period === 'month') {
    const from = date.slice(0, 7) + '-01';
    const nextMonth = new Date(from + 'T00:00:00Z');
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    return { from, to: addDays(nextMonth.toISOString().slice(0, 10), -1) };
  }
  return { from: date, to: date };
}

export function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  if (seconds > 0 && minutes === 0) return '< 1 分钟';
  if (minutes < 60) return minutes + ' 分钟';
  const remainder = minutes % 60;
  return Math.floor(minutes / 60) + ' 小时' + (remainder ? ' ' + remainder + ' 分钟' : '');
}

export function percent(value: number) {
  return new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(value);
}
