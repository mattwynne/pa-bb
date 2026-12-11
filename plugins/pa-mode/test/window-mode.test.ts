import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import type { HidingReport } from '../diagnostics.ts';
import { createWindowMode } from '../window-mode.ts';

test('a changed screen sends a fresh diagnostic before the next heartbeat', async () => {
  const dom = new JSDOM('', { url: 'http://localhost:1234' });
  const win = dom.window;
  const observations: HidingReport[] = [];
  Object.assign(win, {
    fetch: async (_url: string, init: RequestInit) => {
      const { diagnostics } = JSON.parse(init.body as string);
      if (!diagnostics) return new Response(null, { status: 204 });
      observations.push(diagnostics);
      return Response.json({ mode: 'simple' });
    },
  });
  let current: HidingReport = { hidden: [], failed: [], surface: 'no_composer', visibility: 'visible' };
  const lifecycle = new AbortController();
  const state = createWindowMode().start(win as unknown as Window, 'pa-mode', lifecycle.signal, () => current);
  async function waitFor(size: number) {
    const limit = AbortSignal.timeout(2_000);
    while (observations.length < size) await delay(20, undefined, { signal: limit });
  }
  try {
    await waitFor(1);
    current = { ...current, hidden: ['project', 'permission'], surface: 'new_thread' };
    state.refreshReport();
    await waitFor(2);
    current = { ...current, hidden: ['permission'], surface: 'existing_thread' };
    state.refreshReport();
    await waitFor(3);
    assert.deepEqual(observations.map(({ surface, hidden }) => [surface, hidden]), [
      ['no_composer', []], ['new_thread', ['project', 'permission']], ['existing_thread', ['permission']],
    ]);
  } finally {
    lifecycle.abort();
    dom.window.close();
  }
});

test('a window waits for the shared setting, keeps no device state, and closes its report', async () => {
  const dom = new JSDOM('', { url: 'http://localhost:1234' });
  const win = dom.window;
  win.sessionStorage.setItem('pa-mode.device.v1', '{"id":"old","mode":"simple"}');
  const requests: Array<{ windowId: string; mode?: string; closed?: boolean }> = [];
  let confirmed = 'builder';
  let failWrite = true;
  Object.assign(win, {
    fetch: async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      requests.push(body);
      if (body.closed) return new Response(null, { status: 204 });
      if (body.mode && failWrite) return new Response(null, { status: 503 });
      if (body.mode) confirmed = body.mode;
      return Response.json({ mode: confirmed });
    },
  });
  const lifecycle = new AbortController();
  const state = createWindowMode();
  const report = (): HidingReport => ({ hidden: [], failed: [], surface: 'new_thread', visibility: 'visible' });
  state.start(win as unknown as Window, 'pa-mode', lifecycle.signal, report);
  async function until(predicate: () => boolean) {
    const limit = AbortSignal.timeout(2_000);
    while (!predicate()) await delay(20, undefined, { signal: limit });
  }
  try {
    assert.equal(state.get(), null);
    await until(() => state.get() === 'builder');
    assert.equal(win.sessionStorage.length, 0);
    state.set('simple');
    await until(state.unavailable);
    assert.equal(state.get(), 'builder');
    failWrite = false;
    state.set('simple');
    await until(() => state.get() === 'simple');
    assert.equal(state.unavailable(), false);
    lifecycle.abort();
    assert.deepEqual(requests.map(request => request.windowId), Array(4).fill(requests[0].windowId));
    assert.equal(requests.at(-1)?.closed, true);
  } finally {
    lifecycle.abort();
    dom.window.close();
  }
});
