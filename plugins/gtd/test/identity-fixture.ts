import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export const projectPath = (index: number) => `Sample/Plans/Active/Project ${String(index).padStart(3, '0')}.md`;
export const areaPath = (index: number) => `Sample/Domains/Area ${index}.md`;
export const nestedPath = (index: number) => `Sample/Domains/Area 0/Level/Target ${index}.md`;
export const unresolved = ['[[Domains/Area 1]]', '[[Domains/Previous/Area 8]]'];
export const syntheticSource = { vaultId: 'fixture', name: 'Generated', cloudConnected: false, enabled: false,
  phase: 'paused', failure: null, lastSuccess: null };
export const syntheticSettings = { vaultId: 'fixture/Sample', projectsFolder: 'Plans', areasFolder: 'Domains' };
export const syntheticDirectory = { fingerprint: digest('generated directory'), legacyPending: false };
export const syntheticLocations = { incomplete: false, vaults: [{ id: 'fixture', root: 'Sample', name: 'Generated' }] };

export function identityFixture() {
  const notes = new Map<string, { properties: Record<string, unknown>; hash: string }>();
  const folders = new Set<string>();
  const put = (path: string, properties: Record<string, unknown>, body = '') => {
    for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) folders.add(parent);
    notes.set(path, { properties, hash: digest(JSON.stringify(properties) + body) });
  };
  for (let i = 0; i < 155; i++) {
    const area = i === 7 ? unresolved : i === 0 ? ['[[Domains/Area 0/Level/Target 0|A target]]', areaPath(1)]
      : i < 7 ? nestedPath(i % 5) : i === 8 ? [] : i === 9 ? null : undefined;
    put(projectPath(i), { ...(area !== undefined && { area }), ...(i < 30 && { aliases: [`Alternate ${i}`] }) });
  }
  for (let i = 0; i < 12; i++) put(areaPath(i), {});
  for (let i = 0; i < 5; i++) put(nestedPath(i), {});
  for (let i = 0; i < 148; i++) put(`Sample/People/Person ${i}.md`, {});
  for (let i = 0; i < 10; i++) put(`Sample/Contexts/Context ${i}.md`, {});
  return { notes, folders, put };
}
