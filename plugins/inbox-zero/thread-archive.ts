/**
 * Outcome of archiving a BB Thread. Busy and dependent mean nothing was dispatched and the Thread can be tried again
 * later. Unavailable means a read failed before dispatch. Unconfirmed means BB could not confirm the result.
 */
export type ThreadArchiveOutcome = 'archived' | 'busy' | 'dependent' | 'unconfirmed' | 'unavailable';
type Bound = { archivedAt?: number | null; status: string };
type Live = { archived?: boolean; idle?: boolean; interaction?: boolean; pending: unknown[] };

/**
 * Archive a Thread only when BB reports it as exactly idle, with no queued work, pending interaction or
 * dependents. The Thread is read again after the slow dependents scan, just before dispatch. A dispatched archive
 * is read back, never repeated.
 */
export async function archiveWhenIdle(io: {
  bound(): Promise<Bound | undefined>; state(): Promise<Live>; dependents(): Promise<boolean>; archive(): Promise<void>;
}): Promise<ThreadArchiveOutcome> {
  let dispatched = false;
  try {
    const thread = await io.bound();
    if (!thread) return 'unconfirmed';
    if (thread.archivedAt != null) return 'archived';
    if (thread.status !== 'idle') return 'busy';
    const quiet = async () => {
      const live = await io.state();
      return live.archived ? 'archived' as const : !live.idle || live.interaction ? 'busy' as const :
        live.pending.length ? 'dependent' as const : undefined;
    };
    const before = await quiet();
    if (before) return before;
    if (await io.dependents()) return 'dependent';
    const after = await quiet();
    if (after) return after;
    dispatched = true;
    await io.archive();
  } catch {
    if (!dispatched) return 'unavailable';
  }
  try { return (await io.bound())?.archivedAt != null ? 'archived' : 'unconfirmed'; }
  catch { return 'unconfirmed'; }
}
