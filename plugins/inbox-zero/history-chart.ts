import { folderNames, samplePeriod, type Counts } from './history-contract.ts';

type Observation = { capturedAt: number; counts: Counts; archiveLowerBound?: number };

export function chartValue(sample: Observation, folder: keyof Counts) {
  return sample.counts[folder] ?? (folder === 'Archive' ? sample.archiveLowerBound ?? null : null);
}

export function populationStack(sample: Observation) {
  let total = 0;
  const bands = folderNames.map(folder => {
    const value = chartValue(sample, folder);
    if (value === null) return null;
    const bottom = total;
    total += value;
    return { bottom, top: total };
  });
  return { capturedAt: sample.capturedAt, bands, total, complete: folderNames.every(folder => sample.counts[folder] !== null) };
}

export function adjacentSamples(earlier: number, later: number) {
  return Math.floor(later / samplePeriod) === Math.floor(earlier / samplePeriod) + 1;
}
