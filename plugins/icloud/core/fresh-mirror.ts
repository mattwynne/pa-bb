import type { Mirror } from './ports.ts';

export function canReplaceAfterCloudDeletion(mirror: Pick<Mirror, 'initialized' | 'phase' | 'blocker' | 'lastFault'> & { failure: string | null }) {
  const proof = mirror.lastFault?.evidence;
  return mirror.initialized && mirror.phase === 'failed' && mirror.blocker === 'deletion_guard' &&
    mirror.failure === 'deletion_guard' && proof?.kind === 'command_exit' && proof.exitCode === 1 &&
    proof.deletionGuard?.side === 'cloud';
}
