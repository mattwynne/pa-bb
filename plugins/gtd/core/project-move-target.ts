import { posix } from 'node:path';
import type { ProjectStatus } from './model.ts';

export function statusMoveDestination(projects: string, owner: string, status: ProjectStatus, entries: Iterable<string>) {
  const names = status === 'done' ? ['done', 'completed'] : [status];
  const dirs = [...entries].filter(path => posix.dirname(path) === projects && names.includes(posix.basename(path).toLowerCase()));
  if (!dirs.length) return { reason: 'status_folder_missing' } as const;
  if (dirs.length > 1) return { reason: 'status_folder_ambiguous' } as const;
  return { stem: dirs[0] + '/' + posix.basename(owner, '.md') } as const;
}

export function hasProjectCompanion(owner: string, entries: ReadonlySet<string>) {
  return entries.has(owner.slice(0, -3));
}
