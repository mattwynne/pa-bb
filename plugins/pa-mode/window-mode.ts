import type { HidingReport } from './diagnostics.ts';
import { isMode, type Mode } from './mode.ts';

export function createWindowMode() {
  let mode: Mode | null = null;
  let disconnected = false;
  let requestMode: (next: Mode) => void = () => {};
  const listeners = new Set<() => void>();
  function update(next: Mode | null, warning: boolean) {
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
    set: (next: Mode) => requestMode(next),
    start(win: Window, pluginId: string, signal: AbortSignal, report: () => HidingReport) {
      if (signal.aborted) return { stop: () => {}, refreshReport: () => {} };
      const lifetime = new AbortController();
      const active = AbortSignal.any([signal, lifetime.signal]);
      try { win.sessionStorage.removeItem('pa-mode.device.v1'); } catch { /* Storage may be blocked. */ }
      // A fresh in-memory key for this mount, also on plain HTTP.
      const windowId = Array.from(win.crypto.getRandomValues(new Uint8Array(16)),
        value => value.toString(16).padStart(2, '0')).join('');
      const endpoint = `/api/v1/plugins/${pluginId}/http/mode`;
      let running = false;
      let observationPending = false;
      let reportTimer: number | undefined;
      let lastReport: string | undefined;
      let queued: Mode | undefined;
      let inFlight: Mode | undefined;
      update(null, false);

      async function sync(onlyIfChanged = false) {
        if (active.aborted) return;
        if (running) {
          if (onlyIfChanged) observationPending = true;
          return;
        }
        const diagnostics = report();
        const fingerprint = JSON.stringify(diagnostics);
        if (onlyIfChanged && queued === undefined && fingerprint === lastReport) return;
        running = true;
        inFlight = queued;
        queued = undefined;
        try {
          const response = await win.fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ windowId, diagnostics, mode: inFlight }),
            signal: AbortSignal.any([active, AbortSignal.timeout(8_000)]),
          });
          if (!response.ok) throw new Error();
          const result: unknown = await response.json();
          const confirmed = (result as { mode?: unknown } | null)?.mode;
          if (!isMode(confirmed)) throw new Error();
          lastReport = fingerprint;
          if (!active.aborted) update(confirmed, false);
        } catch {
          if (!active.aborted) update(mode, true);
        } finally {
          running = false;
          inFlight = undefined;
          if (queued !== undefined) void sync();
          else if (observationPending) refreshReport();
          observationPending = false;
        }
      }

      requestMode = next => {
        if (active.aborted || next === (queued ?? inFlight ?? mode)) return;
        queued = next;
        void sync();
      };
      function refreshReport() {
        if (reportTimer !== undefined || active.aborted) return;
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
        if (lifetime.signal.aborted) return;
        lifetime.abort();
        win.clearInterval(timer);
        win.clearTimeout(reportTimer);
        win.removeEventListener('online', retry);
        win.removeEventListener('resize', refreshReport);
        win.removeEventListener('pagehide', onPageHide);
        win.document.removeEventListener('visibilitychange', retry);
        signal.removeEventListener('abort', stop);
        requestMode = () => {};
        void win.fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ windowId, closed: true }),
          keepalive: true,
          signal: AbortSignal.timeout(8_000),
        }).catch(() => { /* Reports also expire on the server. */ });
      };
      function onPageHide(event: PageTransitionEvent) {
        if (!event.persisted) stop();
      }
      win.addEventListener('pagehide', onPageHide);
      signal.addEventListener('abort', stop, { once: true });
      return { stop, refreshReport };
    },
  };
}
