import type { HidingReport } from './diagnostics.ts';
import { deviceLabel, isMode, openPreference, type Mode } from './mode.ts';

export function createWindowMode() {
  let mode: Mode = 'simple';
  let disconnected = false;
  let setDeviceMode: (next: Mode) => void = () => {};
  const listeners = new Set<() => void>();
  function update(next: Mode, warning: boolean) {
    if (mode === next && disconnected === warning) return;
    mode = next;
    disconnected = warning;
    for (const listener of listeners) listener();
  }

  return {
    get: () => mode,
    unavailable: () => disconnected,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set: (next: Mode) => setDeviceMode(next),
    start(win: Window, pluginId: string, signal: AbortSignal, report: () => HidingReport) {
      if (signal.aborted) return { stop: () => {}, refreshReport: () => {} };
      const lifetime = new AbortController();
      const active = AbortSignal.any([signal, lifetime.signal]);
      let storage: Storage | undefined;
      try { storage = win.sessionStorage; } catch { /* The window can run with in-memory state. */ }
      const preference = openPreference(storage, () => {
        // randomUUID requires a secure context. BB also supports plain HTTP on a LAN.
        const bytes = win.crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 0xf) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
        return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
      });
      const name = deviceLabel(win.navigator.userAgent);
      let running = false;
      let forgotten = false;
      let observationPending = false;
      let reportTimer: number | undefined;
      let lastReport: string | undefined;
      let queued: Mode | undefined;
      update(preference.get(), false);

      async function sync(onlyIfChanged = false) {
        if (active.aborted || forgotten) return;
        if (running) {
          if (onlyIfChanged) observationPending = true;
          return;
        }
        const diagnostics = report();
        const observedMode = queued ?? preference.get();
        const fingerprint = JSON.stringify([observedMode, diagnostics]);
        if (onlyIfChanged && queued === undefined && fingerprint === lastReport) return;
        running = true;
        const requested = queued;
        queued = undefined;
        try {
          const response = await win.fetch(`/api/v1/plugins/${pluginId}/http/device`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: preference.id, name, mode: observedMode, diagnostics,
              ...(requested === undefined ? {} : { set: true }),
            }),
            signal: AbortSignal.any([active, AbortSignal.timeout(8_000)]),
          });
          if (response.status === 410) {
            forgotten = true;
            queued = undefined;
            return;
          }
          if (!response.ok) throw new Error();
          const result: unknown = await response.json();
          const confirmed = (result as { mode?: unknown } | null)?.mode;
          if (!isMode(confirmed)) throw new Error();
          lastReport = fingerprint;
          if (!active.aborted && queued === undefined) {
            preference.save(confirmed);
            update(confirmed, false);
          }
        } catch {
          if (!active.aborted) update(preference.get(), true);
        } finally {
          running = false;
          if (queued !== undefined) void sync();
          else if (observationPending) refreshReport();
          observationPending = false;
        }
      }

      setDeviceMode = next => {
        if (next === preference.get() || active.aborted) return;
        preference.save(next);
        update(next, disconnected);
        if (!forgotten) {
          queued = next;
          void sync();
        }
      };
      function refreshReport() {
        if (reportTimer !== undefined || forgotten || active.aborted) return;
        reportTimer = win.setTimeout(() => {
          reportTimer = undefined;
          void sync(true);
        }, 150);
      }
      const retry = () => { void sync(); };
      const timer = win.setInterval(retry, 5_000);
      win.addEventListener('online', retry);
      win.addEventListener('resize', refreshReport);
      win.document.addEventListener('visibilitychange', retry);
      void sync();
      const stop = () => {
        lifetime.abort();
        win.clearInterval(timer);
        win.clearTimeout(reportTimer);
        win.removeEventListener('online', retry);
        win.removeEventListener('resize', refreshReport);
        win.document.removeEventListener('visibilitychange', retry);
        signal.removeEventListener('abort', stop);
        setDeviceMode = () => {};
      };
      signal.addEventListener('abort', stop, { once: true });
      return { stop, refreshReport };
    },
  };
}
