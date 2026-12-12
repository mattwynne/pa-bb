import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { TimeLimitReached } from '../domain/errors.ts';

/**
 * A call to another plugin, or to BB itself, with a time limit of its own: the service and operation a log line names, and
 * its limit. A read is cancelled when its limit runs out; a save (`cancels: false`) is not, so a slow save can still finish.
 * A call that `leaves` also stops being waited for when its caller gives up, for a call BB is sent without a signal.
 */
export type LimitedCall = { service: 'msgvault' | 'obsidian' | 'bb'; operation: string; ms: number; cancels?: false; leaves?: true };

/**
 * Makes one call to another plugin within its own time limit. When the limit runs out, GTD stops waiting whether or not
 * the call has ended, writes one warning naming only the service and operation, and throws `TimeLimitReached`. The call
 * is never repeated. A save goes on with the caller's signal only and may still land: its caller answers it as uncertain.
 * A caller who leaves first is answered as before: the call sees its signal aborted and GTD waits for its answer, unless
 * the call `leaves`: then GTD stops waiting at once, writes no line, and throws the caller's reason.
 */
export async function withinLimit<T>(log: Pick<BbPluginApi['log'], 'warn'>, call: LimitedCall, signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = AbortSignal.timeout(call.ms);
  const running = run(call.cancels === false ? signal : AbortSignal.any([signal, limit]));
  let stop = () => {}, leave = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(limit.reason);
    if (limit.aborted) stop(); else limit.addEventListener('abort', stop, { once: true });
    if (!call.leaves) return;
    leave = () => reject(signal.reason);
    if (signal.aborted) leave(); else signal.addEventListener('abort', leave, { once: true });
  });
  // Whichever loses the race is settled here, so neither is left unhandled.
  running.catch(() => {});
  stopped.catch(() => {});
  try { return await Promise.race([running, stopped]); }
  catch (error) {
    if (!limit.aborted || signal.aborted) throw error;
    log.warn(`GTD time_limit service=${call.service} operation=${call.operation}`);
    throw new TimeLimitReached();
  } finally { limit.removeEventListener('abort', stop); signal.removeEventListener('abort', leave); }
}

/** GTD's own limits on its calls to BB itself (Plan 074). */
export const bbLimits = {
  /** One read: threads by ID or one page of 100, a thread, its metadata or events, the personal project, a helper's output. */
  read: 15_000,
  /** The copy of a thread's link in its metadata. */
  copy: 15_000,
  /** Archiving one of a Done Project's threads, with everything under it. */
  archive: 20_000,
  /** Starting a thread. */
  start: 30_000,
  /** Stopping or archiving a hidden helper thread. */
  helper: 5_000,
} as const;
/** A signal that never ends, for a BB call no caller's leaving ends. */
export const unending = new AbortController().signal;
/** One call to BB itself within its own limit, as `withinLimit` makes it; the log line names service `bb`. */
export const withinBb = <T>(log: Pick<BbPluginApi['log'], 'warn'>, operation: string, ms: number, signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>, options: Pick<LimitedCall, 'cancels' | 'leaves'> = {}) =>
  withinLimit(log, { service: 'bb', operation, ms, ...options }, signal, run);
