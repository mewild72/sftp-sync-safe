import type { HistoryEntry } from '../types';

export interface DayGroup<T> {
  /** YYYY-MM-DD, local time. */
  day: string;
  /** "Today", "Yesterday" or the date. */
  label: string;
  items: T[];
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function timeOfDay(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Groups newest-first items by local day, keeping their order. */
export function groupByDay<T>(items: T[], timeOf: (item: T) => string, now: Date = new Date()): DayGroup<T>[] {
  const today = dayKey(now);
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  const yesterday = dayKey(y);
  const groups: DayGroup<T>[] = [];
  const byDay = new Map<string, DayGroup<T>>();
  for (const item of items) {
    const t = new Date(timeOf(item));
    const day = Number.isNaN(t.getTime()) ? 'unknown' : dayKey(t);
    let g = byDay.get(day);
    if (!g) {
      const label = day === today ? 'Today' : day === yesterday ? 'Yesterday' : day === 'unknown' ? 'Unknown date' : day;
      g = { day, label, items: [] };
      byDay.set(day, g);
      groups.push(g);
    }
    g.items.push(item);
  }
  return groups;
}

const ACTION_LABELS: Record<HistoryEntry['action'], string> = {
  upload: 'Uploaded',
  download: 'Downloaded',
  deleteRemote: 'Deleted on server',
  deleteLocal: 'Deleted locally',
  mkdirRemote: 'Created folder on server',
  mkdirLocal: 'Created local folder',
  deploy: 'Deployed',
  rollback: 'Rolled back',
};

/** Tree label and description for one history entry. */
export function describeEntry(e: HistoryEntry): { label: string; description: string; tooltip: string } {
  const what = e.rel || (e.commit ? e.commit.slice(0, 7) : '');
  const verb = ACTION_LABELS[e.action] ?? e.action;
  const result = e.result === 'ok' ? '' : e.result === 'failed' ? 'FAILED' : 'skipped';
  const t = new Date(e.time);
  const time = Number.isNaN(t.getTime()) ? '' : timeOfDay(t);
  const description = [result, time, e.profile].filter(Boolean).join(' · ');
  const tooltip = [`${verb} ${what}`, e.message, e.commit ? `commit ${e.commit}` : '', `${e.profile}, ${e.time}`]
    .filter(Boolean)
    .join('\n');
  return { label: what ? `${what}` : verb, description: `${verb.toLowerCase()} ${description}`.trim(), tooltip };
}

/** Merges several newest-first lists into one newest-first list. */
export function mergeNewestFirst<T>(lists: T[][], timeOf: (item: T) => string): T[] {
  return lists.flat().sort((a, b) => Date.parse(timeOf(b)) - Date.parse(timeOf(a)));
}
