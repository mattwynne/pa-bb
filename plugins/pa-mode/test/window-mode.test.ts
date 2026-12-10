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
