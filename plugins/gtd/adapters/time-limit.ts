import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { TimeLimitReached } from '../domain/errors.ts';

/** A call to another plugin with a time limit of its own: the service and operation a log line names, and its limit. */
export type LimitedCall = { service: 'msgvault' | 'obsidian'; operation: string; ms: number };

/**
 * Makes one call to another plugin within its own time limit as well as its caller's signal. When the limit runs out
 * first, GTD stops waiting whether or not the call has ended, writes one warning naming only the service and operation,
 * and throws `TimeLimitReached`. The call is never repeated. A write may still land: its caller answers it as uncertain.
 */
export async function withinLimit<T>(log: Pick<BbPluginApi['log'], 'warn'>, call: LimitedCall, signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = AbortSignal.timeout(call.ms);
  const both = AbortSignal.any([signal, limit]);
  const running = run(both);
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(both.reason);
    if (both.aborted) stop(); else both.addEventListener('abort', stop, { once: true });
  });
  // Whichever loses the race is settled here, so neither is left unhandled.
  running.catch(() => {});
  stopped.catch(() => {});
  try { return await Promise.race([running, stopped]); }
  catch (error) {
    if (!limit.aborted || signal.aborted) throw error;
    log.warn(`GTD time_limit service=${call.service} operation=${call.operation}`);
    throw new TimeLimitReached();
  } finally { both.removeEventListener('abort', stop); }
}
