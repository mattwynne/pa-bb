import { flowBounds, type FlowBounds } from './flow-contract.ts';
import { addDays, historyRanges, shortVancouverDate, shortVancouverTime, vancouverDate, vancouverMidnight, vancouverTime, type HistoryRange } from './vancouver.ts';

export type Selection = { kind: 'preset'; range: HistoryRange } | { kind: 'custom'; bounds: FlowBounds };
export const defaultSelection: Selection = { kind: 'preset', range: 'All' };
const day = 86_400_000;
const hour = 3_600_000;
const calendarIndex = (date: string) => Date.parse(date + 'T00:00:00Z') / day;

export function parseSelection(path: string): Selection | undefined {
  const preset = historyRanges.find(value => value === path);
  if (preset) return { kind: 'preset', range: preset };
  const match = /^custom\/(0|[1-9]\d{0,14})\/(0|[1-9]\d{0,14})$/.exec(path);
  if (!match) return;
  const bounds = flowBounds.safeParse({ from: Number(match[1]), to: Number(match[2]) });
  if (bounds.success) return { kind: 'custom', bounds: bounds.data };
}

export function selectionPath(selection: Selection) {
  return selection.kind === 'preset' ? selection.range : `custom/${selection.bounds.from}/${selection.bounds.to}`;
}

export function customDates(start: string, end: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || end < start) return;
  try {
    vancouverMidnight(end);
    const bounds = flowBounds.safeParse({ from: vancouverMidnight(start), to: vancouverMidnight(addDays(end, 1)) });
    return bounds.data;
  } catch { return undefined; }
}

export function calendarDays({ from, to }: FlowBounds) {
  const position = (at: number) => {
    const date = vancouverDate(at);
    const start = vancouverMidnight(date);
    const end = date >= '2026-03-09' ? start + day : vancouverMidnight(addDays(date, 1));
    return { index: calendarIndex(date), fraction: (at - start) / (end - start) };
  };
  const start = position(from), end = position(to);
  return (end.index - start.index) + (end.fraction - start.fraction);
}

export function flowBins({ from, to }: FlowBounds): FlowBounds[] {
  const bins: FlowBounds[] = [];
  let start = from;
  if (to - from <= 25 * hour) {
    const step = 2 * hour;
    for (let next = (Math.floor(from / step) + 1) * step; next < to; next += step) {
      bins.push({ from: start, to: next });
      start = next;
    }
  } else {
    const first = calendarIndex(vancouverDate(from));
    const last = calendarIndex(vancouverDate(to - 1));
    const step = Math.ceil((last - first + 1) / 30);
    for (let index = (Math.floor(first / step) + 1) * step; index <= last; index += step) {
      const next = vancouverMidnight(new Date(index * day).toISOString().slice(0, 10));
      bins.push({ from: start, to: next });
      start = next;
    }
  }
  bins.push({ from: start, to });
  return bins;
}

export function exactVancouver(at: number) {
  const date = vancouverTime(at);
  const utc = new Date(at);
  const seconds = utc.toISOString().slice(17, 23).replace(/\.000$/, '');
  const local = date + ':' + seconds;
  const offset = Math.round((Date.parse(local.replace(' ', 'T') + 'Z') - at) / 60_000);
  return `${local} UTC${offset < 0 ? '−' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
}

export function rangeLabel({ from, to }: FlowBounds, rolling: boolean) {
  const timedStart = rolling || from !== vancouverMidnight(vancouverDate(from));
  const timedEnd = rolling || to !== vancouverMidnight(vancouverDate(to));
  const last = rolling || !timedEnd ? to - 1 : to;
  const start = vancouverDate(from);
  const end = vancouverDate(last);
  const endLabel = shortVancouverDate(last, true);
  const startLabel = shortVancouverDate(from, start.slice(0, 4) !== end.slice(0, 4));
  if (start === end) {
    if (!timedStart && !timedEnd) return endLabel;
    return `${endLabel}, ${shortVancouverTime(from)} – ${timedEnd ? shortVancouverTime(last) : 'midnight'}`;
  }
  const first = timedStart ? `${startLabel}, ${shortVancouverTime(from)}` : startLabel;
  const final = timedEnd ? `${endLabel}, ${shortVancouverTime(last)}` : endLabel;
  return `${first} – ${final}`;
}
