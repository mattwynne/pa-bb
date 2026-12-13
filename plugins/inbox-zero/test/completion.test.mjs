import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { completionStore } from '../completion-store.ts';
import { plotHistory, chartValue } from '../history-chart.ts';
import { folderCounts } from '../history-contract.ts';

const source = 'fastmail:u123';
const minute = 60_000;
const base = Date.parse('2024-12-01T10:00:00Z');
const key = n => String(n).padStart(64, '0');
const cursor = state => ({ archive: 'a', trash: 't', state });
const baseline = (startedAt, members = []) => ({ status: 'baseline', startedAt, members, cursor: cursor('base') });
const live = (previousState, state, startedAt, total, added = [], removed = []) => ({
  status: 'observed', cursor: cursor(state), previousState, startedAt, checkedAt: startedAt + 1_000, total, added, removed,
});
const history = (checkedAt, entries, counts = {}) => ({ status: 'verified', copies: entries.length, distinct: entries.length,
  usable: entries.length, ambiguous: 0, missing: 0, checkedAt, entries, ...counts });

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return completionStore({ database: () => db });
}

test('repeat moves, pre-existing membership and remove/reinsert are counted once', t => {
  const store = setup(t);
  assert.equal(store.save(source, baseline(base + 20 * minute, [key(11)])), true);
  const savedAt = base + 30 * minute;
  const add = live('base', 'next', base + 35 * minute, 3, [
    { key: key(1), role: 'archive', savedAt },
    { key: key(2), role: 'unknown' },
    { key: key(11), role: 'trash' },
  ], [key(11), key(2)]);
  assert.equal(store.save(source, add), true);
  assert.equal(store.save(source, add), false);
  assert.equal(store.save(source, live('next', 'three', base + 50 * minute, 2, [], [key(1)])), true);
  assert.equal(store.save(source, live('three', 'four', base + 60 * minute, 3, [{ key: key(1), role: 'trash' }])), true);
  const selection = { from: base, to: base + 61 * minute };
  const flow = store.read(source, selection, [selection]);
  assert.equal(flow.completed.count, 2);
  assert.equal(flow.completed.archived, 1);
  assert.equal(flow.completed.trashed, 0);
  assert.equal(flow.completed.unattributed, 1);
  assert.equal(flow.completed.observedExact, 1);
  const exact = { from: savedAt, to: savedAt + 1 };
  assert.equal(store.read(source, exact, [exact]).completed.count, 1);
});

test('history can replace the same live identity only before the cutover and retries preserve the saved result', t => {
  const store = setup(t);
  const cutover = base + 30 * minute;
  const range = { from: base, to: cutover };
  const observed = base + 45 * minute;
  store.save(source, baseline(cutover));
  store.save(source, live('base', 'next', observed, 2, [{ key: key(1), role: 'trash' }, { key: key(2), role: 'trash' }]));
  assert.deepEqual(store.plan(source, { from: base, to: observed }), { status: 'eligible', range });
  const savedAt = base + 15 * minute;
  assert.equal(store.saveHistory(source, range, history(observed, [[key(1), cutover, 'archive']])).status, 'invalid_evidence');
  assert.equal(store.saveHistory(source, range, history(observed, [[key(1), savedAt, 'archive']])).status, 'saved');
  assert.equal(store.saveHistory(source, range, history(observed, [[key(1), savedAt + 1, 'trash']])).status, 'already_verified');
  assert.equal(store.plan(source, { from: range.from - 1, to: range.to }).status, 'overlap_or_limit');
  const end = observed + 1001;
  const selection = { from: range.from, to: end };
  const read = store.read(source, selection, [range, { from: cutover, to: end }]);
  assert.deepEqual(read.bins, [1, 1]);
  assert.equal(read.completed.count, 2);
  assert.equal(read.completed.reconstructed, 1);
  assert.equal(read.completed.observed, 1);
  assert.equal(read.completed.archived, 1);
  assert.equal(read.completed.trashed, 1);
  assert.ok(Math.abs(read.completed.coveredDays - (end - base) / 86_400_000) < 1e-10);
  assert.equal(store.read('fastmail:other', selection, [selection]).completed, null);
});

test('a first completion in Trash stays counted once after a later move into Archive', t => {
  const store = setup(t);
  store.save(source, baseline(base));
  store.save(source, live('base', 'trashed', base + minute, 1, [{ key: key(1), role: 'trash' }]));
  store.save(source, live('trashed', 'restored', base + 2 * minute, 0, [], [key(1)]));
  store.save(source, live('restored', 'archived', base + 3 * minute, 1, [{ key: key(1), role: 'archive' }]));
  const range = { from: base, to: base + 4 * minute };
  const { completed } = store.read(source, range, [range]);
  assert.deepEqual([completed.count, completed.trashed, completed.archived], [1, 1, 0]);
});

test('invalid or unavailable evidence leaves prior verified windows in place and gaps unavailable', t => {
  const store = setup(t);
  const cutover = base + 30 * minute;
  const range = { from: base, to: cutover };
  store.save(source, baseline(cutover, [key(8)]));
  const observed = cutover + 15 * minute;
  const liveRange = { from: cutover, to: observed + 1001 };
  assert.equal(store.save(source, live('base', 'invalid', observed, 0, [{ key: key(9), role: 'trash' }])), false);
  assert.equal(store.cursor(source).started, cutover);
  assert.equal(store.read(source, liveRange, [liveRange]).completed, null);
  assert.equal(store.save(source, { status: 'unavailable' }), false);
  assert.equal(store.saveHistory(source, range, history(observed, [[key(1), base, 'archive']], { distinct: 2 })).status, 'invalid_evidence');
  assert.equal(store.saveHistory(source, range, history(observed, [[key(1), base, 'archive'], [key(1), base + 1, 'trash']])).status,
    'invalid_evidence');
  assert.equal(store.read(source, range, [range]).completed, null);
  assert.equal(store.saveHistory(source, range, history(observed, [[key(1), base, 'archive']])).status, 'saved');
  assert.equal(store.save(source, live('base', 'next', observed, 2, [{ key: key(9), role: 'trash' }])), true);
  assert.equal(store.read(source, liveRange, [liveRange]).completed.count, 1);
  assert.equal(store.read(source, { ...liveRange, from: cutover + 1 }, [{ ...liveRange, from: cutover + 1 }]).completed.count, 0);
  assert.equal(store.read(source, range, [range]).completed.count, 1);
});

test('older folder snapshots keep their stack when the selected Trash balance starts later', () => {
  const old = folderCounts.parse({ Archive: 200, Paperwork: 7, Feed: 11, Inbox: 3, Screener: 5 });
  const samples = [{ capturedAt: base, counts: old }, { capturedAt: base + minute, counts: { ...old, Trash: 0 } },
    { capturedAt: base + 2 * minute, counts: { ...old, Trash: 15 } }];
  assert.equal(chartValue(samples[0], 'Trash'), null);
  const chart = plotHistory(samples, ['Archive', 'Trash'], false);
  assert.deepEqual(chart.folders, ['Trash', 'Archive']);
  assert.equal(chart.axis.min, 0);
  assert.equal(chart.stacks.length, 3);
  assert.deepEqual(chart.stacks[0].bands, [null, { bottom: 0, top: 200 }]);
  assert.deepEqual(chart.stacks[1].bands[0], { bottom: 0, top: 0 });
  assert.deepEqual(chart.stacks[2].bands, [{ bottom: 0, top: 15 }, { bottom: 15, top: 215 }]);
  assert.equal(chart.stacks[2].total, 215);
  assert.equal(plotHistory(samples, ['Archive'], false).axis.min, 200);
});

test('a changed page, gap, or failed historical job withholds the entire provider result', async () => {
  const { readCompletionHistory } = await import('../completion.ts');
  const signal = new AbortController().signal;
  const job = '4b1e70eb-22f5-4f47-bef0-352fb27da7c6';
  const evidence = { copies: 1001, distinct: 1001, usable: 1001, ambiguous: 0, missing: 0, checkedAt: base + 1000, total: 1001 };
  for (const mode of ['ok', 'gap', 'changed', 'failure']) {
    let cleaned = false;
    const bb = { log: { warn: assert.fail }, sdk: { plugins: {
      callRpc: async ({ method, input, outputSchema }) => {
        const response = method === 'inboxZeroCompletionHistoryStart' ? { status: 'started', job } :
          method === 'inboxZeroCompletionHistoryCancel' ? (cleaned = true, null) :
          input.offset === 0 ? { status: 'page', ...evidence, offset: 0,
            entries: Array.from({ length: 1000 }, (_, i) => [key(i), base, 'archive']) } :
          mode === 'failure' ? { status: 'unavailable', reason: 'changed' } :
          { status: 'page', ...evidence, checkedAt: evidence.checkedAt + (mode === 'changed' ? 1 : 0),
            offset: mode === 'gap' ? 999 : 1000, entries: [[key(1000), base, 'trash']] };
        return outputSchema.parse(response);
      },
    } } };
    const result = await readCompletionHistory(bb, 'u123', { from: base, to: base + 100 }, signal);
    assert.equal(cleaned, true);
    assert.equal(result.status, mode === 'ok' ? 'verified' : 'unavailable');
    if (mode === 'ok') assert.equal(result.entries.length, 1001);
    else assert.equal('entries' in result, false);
  }
});
