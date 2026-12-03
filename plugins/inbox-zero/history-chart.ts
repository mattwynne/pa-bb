import { samplePeriod, type Counts } from './history-contract.ts';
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
    if (value === null) return null;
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

export function stackSegments(samples: readonly Observation[], shown: readonly Folder[]) {
  type Stack = NonNullable<ReturnType<typeof stackSample>>;
  const segments: Stack[][] = [];
  let current: Stack[] | undefined;
  for (const [index, sample] of samples.entries()) {
    const point = stackSample(sample, shown);
    if (!point) { current = undefined; continue; }
    if (!current || timeGap(samples, index)) {
      current = [];
      segments.push(current);
    }
    current.push(point);
  }
  return segments;
}

export function dailyLiveSamples<T extends Observation>(samples: readonly T[]): T[] {
  const latest = new Map<string, T>();
  const days = samples.map(sample => {
    if (sample.historical) return null;
    const date = vancouverDate(sample.capturedAt);
    latest.set(date, sample);
    return date;
  });
  return samples.filter((sample, index) => {
    const date = days[index];
    return date === null || latest.get(date) === sample;
  });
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

export function nearestSample(samples: readonly Observation[], at: number) {
  if (!samples.length) return -1;
  let low = 0;
  let high = samples.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid].capturedAt < at) low = mid + 1;
    else high = mid;
  }
  return low > 0 && at - samples[low - 1].capturedAt <= samples[low].capturedAt - at ? low - 1 : low;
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
