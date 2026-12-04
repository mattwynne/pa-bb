import { folderNames, type Counts } from './history-contract.ts';
import { vancouverDate, vancouverTime, type HistoryRange } from './vancouver.ts';

export type Folder = keyof Counts;
export type Observation = { capturedAt: number; counts: Counts; archiveEstimate?: number; historical?: true };

const hour = 3_600_000;
const dayMonth = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const monthYear = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });

export function chartValue(sample: Observation, folder: Folder) {
  return sample.counts[folder] ?? (folder === 'Archive' ? sample.archiveEstimate ?? null : null);
}

export function stackSample(sample: Observation, shown: readonly Folder[]) {
  const bands: ({ bottom: number; top: number } | null)[] = [];
  let total = 0;
  for (const folder of shown) {
    const value = chartValue(sample, folder);
    if (value === null) {
      if (folder !== 'Trash') return null;
      bands.push(null);
      continue;
    }
    bands.push({ bottom: total, top: total + value });
    total += value;
  }
  return bands.some(Boolean) ? { sample, bands, total } : null;
}

export type HistoryBounds = { from: number; to: number };

export function rangeStartLabel(range: HistoryRange | 'Custom', { from, to }: HistoryBounds) {
  const span = to - from;
  if (range === 'Custom' ? span <= 25 * hour : range === '24h') return vancouverTime(from).slice(-5);
  const date = Date.parse(vancouverDate(from) + 'T00:00:00Z');
  const long = range === 'Custom' ? span > 100 * 24 * hour : range === 'All' || range === '1Y' || range === '2Y';
  return (long ? monthYear : dayMonth).format(date);
}

export function plotHistory(samples: readonly Observation[], shown: readonly Folder[], daily: boolean) {
  const archiveAvailable = samples.some(sample => chartValue(sample, 'Archive') !== null);
  const trashAvailable = samples.some(sample => chartValue(sample, 'Trash') !== null);
  const available = folderNames.filter(folder => (folder !== 'Archive' || archiveAvailable) && (folder !== 'Trash' || trashAvailable));
  const selected = shown.filter(folder => available.includes(folder));
  const folders = selected.length ? selected : available;
  const complete = samples.map(sample => stackSample(sample, folders)).filter(stack => stack !== null);
  const observations = complete.map(stack => stack.sample);
  const stacks = daily ? dailyRepresentatives(complete) : complete;
  const points = stacks.map(stack => stack.sample);
  let archiveMinimum: number | null = null;
  let maximum = 0;
  const archiveIndex = folders.indexOf('Archive');
  for (const stack of stacks) {
    if (archiveIndex !== -1) archiveMinimum = Math.min(archiveMinimum ?? Infinity, stack.bands[archiveIndex]!.top);
    maximum = Math.max(maximum, stack.total);
  }
  const axis = countAxis(archiveMinimum, maximum);
  return { archiveAvailable, trashAvailable, folders, axis, observations, points, stacks, deltas: rangeDeltas(samples, folderNames) };
}

function dailyRepresentatives(stacks: readonly NonNullable<ReturnType<typeof stackSample>>[]) {
  const daily = new Map<string, typeof stacks[number]>();
  for (const stack of stacks) {
    if (!stack.sample.historical) daily.set(vancouverDate(stack.sample.capturedAt), stack);
  }
  const retained = new Set(daily.values());
  return stacks.filter(stack => stack.sample.historical || retained.has(stack));
}

export function countAxis(archiveMinimum: number | null, maximum: number) {
  const floor = archiveMinimum ?? 0;
  const span = Math.max(1, (maximum - floor) / 4);
  const magnitude = 10 ** Math.floor(Math.log10(span));
  const fraction = span / magnitude;
  const step = (fraction < 1.5 ? 1 : fraction < 3.5 ? 2 : fraction < 7.5 ? 5 : 10) * magnitude;
  const min = Math.floor(floor / step) * step;
  const max = Math.max(min + step, Math.ceil(maximum / step) * step);
  const ticks = Array.from({ length: Math.round((max - min) / step) + 1 }, (_, index) => min + step * index);
  return { min, max, ticks };
}

function sampleLowerBound(samples: readonly Observation[], at: number) {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid].capturedAt < at) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function exactSample(samples: readonly Observation[], at: number) {
  const index = sampleLowerBound(samples, at);
  return samples[index]?.capturedAt === at ? index : -1;
}

export function nearestSample(samples: readonly Observation[], at: number) {
  if (!samples.length) return -1;
  const index = Math.min(samples.length - 1, sampleLowerBound(samples, at));
  return index > 0 && at - samples[index - 1].capturedAt <= samples[index].capturedAt - at ? index - 1 : index;
}

export function brushBounds(samples: readonly Observation[], bounds: HistoryBounds, start: number, end: number) {
  const from = Math.max(bounds.from, Math.ceil(Math.min(start, end)));
  const to = Math.min(bounds.to, Math.ceil(Math.max(start, end)));
  if (from >= to || sampleLowerBound(samples, to) - sampleLowerBound(samples, from) < 2) return undefined;
  return { from, to };
}

export function rangeDeltas(samples: readonly Observation[], folders: readonly Folder[]) {
  return folders.map(folder => {
    let first: number | undefined;
    let last: number | undefined;
    for (const sample of samples) {
      const value = chartValue(sample, folder);
      if (value === null) continue;
      if (first === undefined) first = value;
      else last = value;
    }
    return first === undefined || last === undefined ? null : last - first;
  });
}
