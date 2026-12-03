import { folderNames, samplePeriod, type Counts } from './history-contract.ts';
import { vancouverDate } from './vancouver.ts';

export type Folder = keyof Counts;
export type Observation = { capturedAt: number; counts: Counts; archiveEstimate?: number; historical?: true };

const day = 24 * 60 * 60 * 1000;

export function chartValue(sample: Observation, folder: Folder) {
  return sample.counts[folder] ?? (folder === 'Archive' ? sample.archiveEstimate ?? null : null);
}

export function stackSample(sample: Observation, shown: readonly Folder[]) {
  const bands: { bottom: number; top: number }[] = [];
  let total = 0;
  for (const folder of shown) {
    const value = chartValue(sample, folder);
    if (value === null) break;
    bands.push({ bottom: total, top: total + value });
    total += value;
  }
  return { sample, bands, total };
}

function timeGap(samples: readonly Observation[], index: number) {
  const earlier = samples[index - 1];
  const later = samples[index];
  const historical = earlier.historical || later.historical;
  const nominal = historical ? day : samplePeriod;
  const before = samples[index - 2];
  const after = samples[index + 1];
  // Compare with neighbours of the same cadence. Bound the reference so adjacent
  // outages can't make each other look normal.
  const sameCadence = (sample: Observation) => Boolean(sample.historical) === Boolean(historical);
  const neighbours = [
    before && sameCadence(before) && sameCadence(earlier) ? earlier.capturedAt - before.capturedAt : null,
    after && sameCadence(after) && sameCadence(later) ? after.capturedAt - later.capturedAt : null,
  ].filter(interval => interval !== null);
  const cadence = Math.max(nominal, Math.min(2 * nominal, ...(neighbours.length ? neighbours : [nominal])));
  return later.capturedAt - earlier.capturedAt > 3 * cadence;
}

type Stack = ReturnType<typeof stackSample>;
type BandPoint = { sample: Observation; band: Stack['bands'][number] };
export type HistoryBounds = { from: number; to: number };

export function plotHistory(samples: readonly Observation[], shown: readonly Folder[], daily: boolean) {
  let archiveMinimum: number | null = null;
  for (const sample of samples) {
    const value = chartValue(sample, 'Archive');
    if (value !== null) archiveMinimum = Math.min(archiveMinimum ?? value, value);
  }
  const archiveAvailable = archiveMinimum !== null;
  const selected = archiveAvailable ? shown : shown.filter(folder => folder !== 'Archive');
  const folders = selected.length ? selected : folderNames.filter(folder => folder !== 'Archive');
  const stacks = samples.map(sample => stackSample(sample, folders));
  const points = daily ? dailyRepresentatives(stacks) : samples;
  const retained = daily ? new Set(points) : undefined;
  const breaks = samples.map((_, index) => index > 0 && timeGap(samples, index));
  const series = folders.map((folder, bandIndex) => {
    const segments: BandPoint[][] = [];
    let current: BandPoint[] | undefined;
    for (const [index, { sample, bands }] of stacks.entries()) {
      const band = bands[bandIndex];
      // Run boundaries come from the original samples, even if those samples
      // are omitted by daily reduction.
      if (!band || breaks[index]) current = undefined;
      if (!band || (retained && !retained.has(sample))) continue;
      if (!current) {
        current = [];
        segments.push(current);
      }
      current.push({ sample, band });
    }
    return { folder, segments };
  });
  const maximum = stacks.reduce((max, stack) => Math.max(max, stack.total), 0);
  const axis = countAxis(folders.includes('Archive') ? archiveMinimum : null, maximum);
  return { archiveAvailable, folders, axis, points, series, deltas: rangeDeltas(samples, folderNames) };
}

function dailyRepresentatives(stacks: readonly Stack[]) {
  const daily = new Map<string, Stack>();
  for (const stack of stacks) {
    if (stack.sample.historical || !stack.bands.length) continue;
    const date = vancouverDate(stack.sample.capturedAt);
    // Prefer the observation with the most usable bands, then the latest.
    if (stack.bands.length >= (daily.get(date)?.bands.length ?? 0)) daily.set(date, stack);
  }
  const retained = new Set(daily.values());
  return stacks.filter(stack => stack.sample.historical ? stack.bands.length > 0 : retained.has(stack)).map(stack => stack.sample);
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
  const from = Math.max(bounds.from, Math.min(start, end));
  const to = Math.min(bounds.to, Math.max(start, end));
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
