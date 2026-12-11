import { AsyncLocalStorage } from 'node:async_hooks';
import { GtdError, GtdStopping } from '../core/model.ts';

/**
 * GTD's writes and its shutdown. A write runs once earlier one-time imports have finished; a nested write joins the
 * one it runs in. Closing refuses new writes, before they do anything (`GtdStopping`), and `drain` waits for those
 * already admitted.
 */
export function writeAdmission() {
  const enteredWrites = new Set<Promise<unknown>>();
  const writeContext = new AsyncLocalStorage<{ active: boolean }>();
  let closing = false;
  let transition: Promise<unknown> | undefined;
  // Ends with GTD: naming, projection and import requests are aborted with it.
  const lifetime = new AbortController();
  async function withWrite<T>(action: () => Promise<T>): Promise<T> {
    if (writeContext.getStore()?.active) return action();
    if (closing) throw new GtdStopping();
    while (transition) {
      await transition.catch(() => {});
      if (closing) throw new GtdStopping();
    }
    const admission = { active: true };
    const task = writeContext.run(admission, () => Promise.resolve().then(action));
    enteredWrites.add(task);
    try { return await task; }
    finally { admission.active = false; enteredWrites.delete(task); }
  }
  /** The one-time imports run alone: earlier writes finish first and later ones wait. */
  async function withOwnershipTransition<T>(action: () => Promise<T>, after: () => void): Promise<T | { state: 'held'; reason: string }> {
    if (closing || transition) return { state: 'held', reason: 'transition_busy' };
    const earlier = [...enteredWrites];
    const task = Promise.allSettled(earlier).then(() => action());
    transition = task;
    try { return await task; } finally { transition = undefined; after(); }
  }
  return {
    withWrite, withOwnershipTransition, lifetime: lifetime.signal,
    closing: () => closing,
    /** Refuse a call made while GTD is closing or after its caller gave up. */
    admit(signal: AbortSignal) {
      if (closing) throw new GtdStopping();
      if (signal.aborted) throw new GtdError('cancelled');
    },
    /** Refuse new writes. */
    stop() { closing = true; },
    /** Refuse new writes and abort what GTD's lifetime started. */
    close() { closing = true; lifetime.abort(); },
    /** Wait for every admitted write and a running import. */
    drain: () => Promise.allSettled([...enteredWrites, ...(transition ? [transition] : [])]),
  };
}
export type Writes = ReturnType<typeof writeAdmission>;
