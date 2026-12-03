import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { parseHistory, samplePeriod } from '../history-contract.ts';
import { folderHistory, registerFolderHistory } from '../history.ts';
import { vancouverDate, vancouverMidnight } from '../vancouver.ts';

const accountId = 'u10203040';
const capturedAt = Date.parse('2026-11-01T12:00:00Z');
const row = (at, name, messages) => JSON.stringify({
  date: new Date(at).toISOString(), totals: { messages }, mailboxes: [{ name, messages }],
});
const counts = { Inbox: 0, Screener: null, Feed: 2, Paperwork: null, Archive: 3 };

test('imports only observed counts, rejects inconsistency and rolls back a conflicting file', () => {
  const db = new DatabaseSync(':memory:');
  const history = folderHistory({ database: () => db });
  try {
    const original = row(capturedAt, 'INBOX', 0);
    assert.equal(parseHistory(original).get(capturedAt).Inbox, 0);
    assert.throws(() => parseHistory(original.replace('"messages":0', '"messages":1')), /Conflicting fields/);
    assert.deepEqual(history.import(original), { added: 1, existing: 0 });
    assert.deepEqual(history.import(original), { added: 0, existing: 1 });
    const earlier = row(capturedAt - 10000, 'Screener', 6);
    assert.throws(() => history.import(earlier + '\n' + row(capturedAt, 'Inbox', 1)), /conflicts/);
    assert.deepEqual(history.read({ source: 'imported', from: 0, to: capturedAt + 1 }).samples, [{
      capturedAt, counts: { Screener: null, Inbox: 0, Feed: null, Paperwork: null, Archive: null },
    }]);
  } finally { db.close(); }
});

test('records a periodic read independently of review, skips overlap and preserves gaps', async () => {
  const db = new DatabaseSync(':memory:');
  let tick, dispose;
  const [logs, handlers] = [[], {}];
  let reads = 0;
  let fail = true;
  registerFolderHistory({
    storage: { database: () => db },
    sdk: { plugins: { async callRpc(input) {
      assert.equal(input.method, 'inboxZeroCounts'); assert.equal(input.pluginId, 'fastmail');
      reads++;
      if (fail) throw new Error('SYNTHETIC_SECRET');
      return { accountId, counts };
    } } },
    background: { schedule(name, expression, run) {
      assert.equal(name, 'folder-history'); assert.equal(expression, '*/15 * * * *'); tick = run;
    } },
    rpc: { register(_, operations) { Object.assign(handlers, operations); } },
    agents: { registerTool() {} }, onDispose(fn) { dispose = fn; },
    log: { warn: message => logs.push(message) },
  });
  try {
    const client = { experimental_caller: { kind: 'client' } };
    await tick();
    assert.deepEqual(handlers.historySources(null, client), []);
    fail = false;
    const scheduled = tick();
    assert.equal(tick(), undefined);
    await scheduled;
    const history = folderHistory({ database: () => db });
    const [{ first }] = history.sources();
    assert.equal(history.collect({ accountId, counts }, first), false);
    const skipped = first + samplePeriod * 2;
    assert.equal(history.collect({ accountId, counts }, skipped), true);
    const series = handlers.historyRead({ source: 'fastmail:' + accountId, from: first, to: skipped + 1 }, client);
    assert.deepEqual(series.samples, [{ capturedAt: first, counts }, { capturedAt: skipped, counts }]);
    assert.equal(reads, 2);
    assert.deepEqual(logs, ['Inbox Zero folder_history unavailable', 'Inbox Zero folder_history partial']);
  } finally { await dispose(); db.close(); }
});

test('shows Vancouver offsets at historical and permanent-clock boundaries', () => {
  assert.equal(new Date(vancouverMidnight('2025-12-01')).toISOString(), '2025-12-01T08:00:00.000Z');
  assert.equal(new Date(vancouverMidnight('2026-03-08')).toISOString(), '2026-03-08T08:00:00.000Z');
  assert.equal(new Date(vancouverMidnight('2026-12-01')).toISOString(), '2026-12-01T07:00:00.000Z');
  assert.equal(vancouverDate(Date.parse('2026-12-01T07:00:00Z')), '2026-12-01');
});

test('stacked populations use cumulative bands and keep partial observations distinct', async () => {
  const { adjacentSamples, populationStack } = await import('../history-chart.ts');
  const partial = populationStack({ capturedAt, counts });
  assert.equal(partial.complete, false);
  assert.equal(partial.total, 5);
  assert.deepEqual(partial.bands, [null, { bottom: 0, top: 0 }, { bottom: 0, top: 2 }, null, { bottom: 2, top: 5 }]);
  const full = populationStack({ capturedAt, counts: { Screener: 2, Inbox: 5, Feed: 8, Paperwork: 13, Archive: 21 } });
  assert.deepEqual(full.bands, [{ bottom: 0, top: 2 }, { bottom: 2, top: 7 }, { bottom: 7, top: 15 },
    { bottom: 15, top: 28 }, { bottom: 28, top: 49 }]);
  assert.equal(full.complete, true);
  assert.equal(adjacentSamples(capturedAt, capturedAt + samplePeriod), true);
  assert.equal(adjacentSamples(capturedAt, capturedAt + 2 * samplePeriod), false);
});
