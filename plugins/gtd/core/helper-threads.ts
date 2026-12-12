import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { bbLimits, unending, withinBb } from '../adapters/time-limit.ts';

type Helper = 'action_project_name' | 'person_bio_research';
const quiet = { warn: () => {} };
const safeId = (threadId: string) => /^thr_[a-z0-9]{1,64}$/.test(threadId) ? threadId : 'unknown';

/** Archives or stops a hidden helper thread within 5 seconds, as BB is sent it today: done, or unavailable (with its line). */
export async function endHelper(bb: BbPluginApi, operation: 'threads.archive' | 'threads.stop', threadId: string, log: Pick<BbPluginApi['log'], 'warn'> = bb.log) {
  const signal = AbortSignal.timeout(5_000);
  await withinBb(log, operation, bbLimits.helper, unending, () =>
    operation === 'threads.archive' ? bb.sdk.threads.archive({ threadId, signal }) : bb.sdk.threads.stop({ threadId, signal }), { cancels: false });
}

/**
 * Starts a hidden helper thread within the start's limit, or until its request ends, whichever is first (Plan 074). When BB
 * answers after GTD stopped waiting, GTD archives and then stops the thread that answer names, once, each within 5 seconds,
 * and writes one line, unless GTD has stopped by then. It never holds up GTD's stop. A start that fails late is left quiet.
 */
export async function startHelper<T extends { id: string }>(bb: BbPluginApi, helper: Helper, lifetime: AbortSignal | undefined,
  signal: AbortSignal, spawn: () => Promise<T>): Promise<T> {
  const starting = spawn();
  try { return await withinBb(bb.log, 'threads.spawn', bbLimits.start, signal, () => starting, { cancels: false, leaves: true }); }
  catch (error) {
    // Whatever ended the wait, a thread the start still answers is tidied; a start that failed has nothing to tidy.
    void starting.then(async ({ id }) => {
      if (lifetime?.aborted) return;
      const ended = (operation: 'threads.archive' | 'threads.stop') => endHelper(bb, operation, id, quiet).then(() => 'done', () => 'unavailable');
      const archive = await ended('threads.archive');
      if (lifetime?.aborted) return;
      const stop = await ended('threads.stop');
      if (!lifetime?.aborted) bb.log.info(`GTD helper_late_start helper=${helper} thread_id=${safeId(id)} archive=${archive} stop=${stop}`);
    }, () => undefined).catch(() => undefined);
    throw error;
  }
}
