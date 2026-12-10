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
      if (signal.aborted) return () => {};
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
      let queued: Mode | undefined;
      update(preference.get(), false);

      async function sync() {
        if (running || active.aborted) return;
        running = true;
        const requested = queued;
        queued = undefined;
        try {
          const response = await win.fetch(`/api/v1/plugins/${pluginId}/http/device`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: preference.id, name, mode: requested ?? preference.get(),
              diagnostics: report(),
              ...(requested === undefined ? {} : { set: true }),
            }),
            signal: AbortSignal.any([active, AbortSignal.timeout(8_000)]),
          });
          if (!response.ok) throw new Error();
          const result: unknown = await response.json();
          const confirmed = (result as { mode?: unknown } | null)?.mode;
          if (!isMode(confirmed)) throw new Error();
          if (!active.aborted && queued === undefined) {
            preference.save(confirmed);
            update(confirmed, false);
          }
        } catch {
          if (!active.aborted) update(preference.get(), true);
        } finally {
          running = false;
          if (queued !== undefined) void sync();
        }
      }

      setDeviceMode = next => {
        if (next === preference.get() || active.aborted) return;
        preference.save(next);
        update(next, disconnected);
        queued = next;
        void sync();
      };
      const retry = () => { void sync(); };
      const timer = win.setInterval(retry, 5_000);
      win.addEventListener('online', retry);
      win.document.addEventListener('visibilitychange', retry);
      void sync();
      const stop = () => {
        lifetime.abort();
        win.clearInterval(timer);
        win.removeEventListener('online', retry);
        win.document.removeEventListener('visibilitychange', retry);
        signal.removeEventListener('abort', stop);
        setDeviceMode = () => {};
      };
      signal.addEventListener('abort', stop, { once: true });
      return stop;
    },
  };
}
