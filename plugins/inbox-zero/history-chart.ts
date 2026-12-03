import { folderNames, samplePeriod, type Counts } from './history-contract.ts';

type Observation = { capturedAt: number; counts: Counts };

export function populationStack({ capturedAt, counts }: Observation) {
  let total = 0;
  const bands = folderNames.map(folder => {
    const value = counts[folder];
    if (value === null) return null;
    const bottom = total;
    total += value;
    return { bottom, top: total };
  });
  return { capturedAt, bands, total, complete: bands.every(band => band !== null) };
}

export function adjacentSamples(earlier: number, later: number) {
  return Math.floor(later / samplePeriod) === Math.floor(earlier / samplePeriod) + 1;
}
