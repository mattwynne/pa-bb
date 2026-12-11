export const modes = ['simple', 'builder'] as const;
export type Mode = typeof modes[number];

export function isMode(value: unknown): value is Mode {
  return value === 'simple' || value === 'builder';
}
