import type { z } from 'zod';
import { folderNames, type Counts, type historyRpc } from './history-contract.ts';
import { vancouverDate, type HistoryRange } from './vancouver.ts';

export type Folder = keyof Counts;
export type Observation = z.infer<typeof historyRpc.historyRead.output>['samples'][number];

const stackOrder = ['Trash', ...folderNames.filter(folder => folder !== 'Trash')] as const;
const day = 86_400_000;

export function chartValue(sample: Observation, folder: Folder) {
  return sample.counts[folder] ?? (folder === 'Archive' ? sample.archiveEstimate ?? null
    : folder === 'Trash' ? trashLowerBound(sample)?.lowerBound ?? null : null);
}

export function trashLowerBound(sample: Observation) {
  return sample.counts.Trash == null ? sample.trashReconstruction : undefined;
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

export function previousPeriod(range: HistoryRange | 'Custom', { from, to }: HistoryBounds) {
  if (range === 'All') return undefined;
  // The rolling selection ends at now + 1 ms to include an observation at now.
  const duration = range === '24h' ? day : to - from;
  return { from: from - duration, to: from };
}

export function plotHistory(samples: readonly Observation[], shown: readonly Folder[], daily: boolean) {
  const archiveAvailable = samples.some(sample => chartValue(sample, 'Archive') !== null);
  const trashAvailable = samples.some(sample => chartValue(sample, 'Trash') !== null);
  const available = stackOrder.filter(folder => (folder !== 'Archive' || archiveAvailable) && (folder !== 'Trash' || trashAvailable));
  const selected = available.filter(folder => shown.includes(folder));
  const folders = selected.length ? selected : available;
  const complete = samples.map(sample => stackSample(sample, folders)).filter(stack => stack !== null);
  const observations = complete.map(stack => stack.sample);
  const stacks = daily ? dailyRepresentatives(complete) : complete;
  const points = stacks.map(stack => stack.sample);
  let archiveMinimum: number | null = null;
  let maximum = 0;
  const archiveAtBottom = folders[0] === 'Archive';
  for (const stack of stacks) {
    if (archiveAtBottom) archiveMinimum = Math.min(archiveMinimum ?? Infinity, stack.bands[0]!.top);
    maximum = Math.max(maximum, stack.total);
  }
  const axis = countAxis(archiveMinimum, maximum);
  return { archiveAvailable, trashAvailable, folders, axis, observations, points, stacks };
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

export function previousFolderComparison(samples: readonly Observation[], period: HistoryBounds | undefined) {
  if (!period) return () => undefined;
  const prior = samples.slice(sampleLowerBound(samples, period.from), sampleLowerBound(samples, period.to));
  // Each folder may have its own last usable observation. Index the prior samples once for chart inspection.
  const byFolder = new Map(folderNames.map(folder => [folder, prior.filter(sample => chartValue(sample, folder) !== null)]));
  const duration = period.to - period.from;
  return (sample: Observation, folder: Folder) => {
    const current = chartValue(sample, folder);
    if (current === null) return undefined;
    const readings = byFolder.get(folder)!;
    const match = readings[sampleLowerBound(readings, sample.capturedAt - duration + 1) - 1];
    if (!match) return undefined;
    if (folder === 'Trash' && trashLowerBound(sample)?.asOf !== trashLowerBound(match)?.asOf) return undefined;
    const count = chartValue(match, folder)!;
    const archiveEstimated = folder === 'Archive' && match.counts.Archive === null;
    return { capturedAt: match.capturedAt, count, delta: current - count, ...(archiveEstimated ? { archiveEstimated } : {}) };
  };
}
