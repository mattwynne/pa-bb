import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { folderHistory } from '../history.ts';
import { chartValue, plotHistory, previousFolderComparison } from '../history-chart.ts';
import { trashBackfillCommands } from '../trash-backfill.ts';

const source = 'fastmail:account';
const day = 86_400_000;
const from = Date.parse('2024-12-04T00:00:00Z');
const cutover = from + 4 * day;
const asOf = cutover + day;
const original = { Archive: 30, Paperwork: 4, Feed: 3, Inbox: 2, Screener: 1 };
const historicalRow = at => JSON.stringify({ date: new Date(at).toISOString(), totals: { messages: 2 },
  mailboxes: [{ name: 'INBOX', messages: 2 }] });
const verified = {
  status: 'verified', asOf, distinct: 9, copies: 12, deletedCopies: 2, dated: 6, ambiguous: 2,
  missing: 1, firstSavedAt: from + day, lastSavedAt: cutover + 1000, minimums: [null, 1, 2, 5],
};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = { database: () => db };
  const history = folderHistory(storage);
  history.collect({ accountId: 'account', counts: { ...original, Trash: 0 } }, cutover);
  history.import([from, from + day, from + 2 * day].map(historicalRow).join('\n'));
  return { history, storage, store: history.trash };
}

test('backfills the saved cadence through the first direct Trash count and keeps survivor evidence separate', t => {
  const { history, storage, store } = fixture(t);
  const input = { source, from, to: cutover + 1 };
  const plan = store.plan(source, from);
  assert.deepEqual(plan, { status: 'eligible', from, cutover, firstMeasured: 0, cutoffs: [from, from + day, from + 2 * day, cutover] });
  assert.deepEqual(history.read(input).samples.map(row => row.counts.Trash), [undefined, undefined, undefined, 0]);
  const result = store.save(source, plan, verified);
  assert.equal(result.status, 'saved');
  assert.equal(result.evidence.minimumAtCutover, 5);
  assert.equal(result.evidence.sampleCount, 2);
  const reopened = folderHistory(storage);
  const read = reopened.read(input);
  assert.deepEqual(read.samples.map(row => chartValue(row, 'Trash')), [null, 1, 2, 0]);
  assert.deepEqual(read.samples[3].counts, { ...original, Trash: 0 });
  assert.deepEqual(read.samples[1].trashReconstruction, { asOf, lowerBound: 1 });
  assert.deepEqual(reopened.sources().map(({ trashAsOf }) => trashAsOf), [asOf]);
  assert.deepEqual(read.trashProvenance, result.evidence);
  assert.equal(reopened.read({ ...input, limit: 2 }).samples[1].trashReconstruction.lowerBound, 1);
  assert.equal(reopened.read({ ...input, source: 'imported' }).trashProvenance, undefined);
  assert.deepEqual(reopened.trash.plan(source, from), { status: 'already_verified', evidence: result.evidence });
  assert.equal(reopened.trash.save(source, plan, { ...verified, minimums: [null, 2, 4, 4] }).status, 'already_verified');
  assert.deepEqual(reopened.read(input), read);
});

test('invalid, stale and undated scans do not create a zero or overwrite history', t => {
  const { history, store } = fixture(t);
  const input = { source, from, to: cutover + 1 };
  const plan = store.plan(source, from);
  const before = history.read(input);
  for (const minimums of [[null, 2, 1, 3], [0, 1, 2, 5], [1, 1, 2, 5], [null, 8, 9, 10]]) {
    assert.equal(store.save(source, plan, { ...verified, minimums }).status, 'invalid_evidence');
    assert.deepEqual(history.read(input), before);
  }
  history.import(historicalRow(from + 3 * day));
  assert.equal(store.save(source, plan, verified).status, 'history_changed');
  const fresh = store.plan(source, from);
  const noDates = { ...verified, dated: 0, missing: 7, firstSavedAt: null, lastSavedAt: null, minimums: fresh.cutoffs.map(() => null) };
  assert.equal(store.save(source, fresh, noDates).status, 'saved');
  const after = history.read(input);
  assert.equal(after.trashProvenance.minimumAtCutover, null);
  assert.equal(after.trashProvenance.sampleCount, 0);
  assert.ok(after.samples.every(row => row.trashReconstruction === undefined));
});

test('direct Trash readings win even with legacy evidence present, and only comparable Trash readings get a delta', () => {
  const row = (capturedAt, Trash, lowerBound, scan = asOf) => ({ capturedAt, counts: { ...original, Trash },
    ...(lowerBound ? { trashReconstruction: { lowerBound, asOf: scan } } : {}) });
  const prior = { from, to: from + 2 * day };
  const compare = previousFolderComparison([row(from, undefined, 3), row(from + day, 5, 4)], prior);
  assert.deepEqual(compare(row(from + 2 * day, undefined, 5), 'Trash'), { capturedAt: from, count: 3, delta: 2 });
  assert.equal(compare(row(from + 2 * day, undefined, 5, asOf + 1), 'Trash'), undefined);
  assert.equal(compare(row(from + 2 * day, 20, 5), 'Trash'), undefined);
  assert.equal(compare(row(from + 3 * day, undefined, 5), 'Trash'), undefined);
  assert.deepEqual(compare(row(from + 3 * day, 20, 5), 'Trash'), { capturedAt: from + day, count: 5, delta: 15 });
  const { stacks, axis } = plotHistory([row(from), row(from + day, null, 2), row(cutover, 0, 2)], ['Archive', 'Trash'], false);
  assert.equal(axis.min, 0);
  assert.deepEqual(stacks.map(stack => stack.bands[0]), [null, { bottom: 0, top: 2 }, { bottom: 0, top: 0 }]);
});

test('failed provider jobs can be retried, and duplicate backfill requests do not dispatch again', async t => {
  const { store } = fixture(t);
  const methods = [], disposers = [], logs = [];
  const job = '8d93b34f-1fdd-4bd5-9323-10db9254adca';
  let unavailable = true;
  const commands = trashBackfillCommands({
    onDispose: fn => disposers.push(fn), log: { warn: message => logs.push(message) },
    sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
      methods.push(method);
      if (method === 'inboxZeroTrashBalanceStart') {
        assert.equal(input.accountId, 'account');
        assert.equal(input.cutoffs.at(-1), cutover);
        return outputSchema.parse({ status: 'started', job });
      }
      assert.equal(input.job, job);
      return outputSchema.parse(method === 'inboxZeroTrashBalanceCancel' ? null :
        unavailable ? { status: 'unavailable', reason: 'changed' } : verified);
    } } },
  }, store, () => source);
  const command = commands['backfill-trash-balance'];
  const run = apply => JSON.parse(command.run({ positionals: { from: String(from) }, options: { apply } }).stdout);
  const status = () => JSON.parse(commands['trash-backfill-status'].run().stdout);
  assert.equal(run(false).observations, 3);
  assert.deepEqual(methods, []);
  assert.equal(run(true).status, 'running');
  assert.equal(run(true).status, 'busy');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(status(), { status: 'unavailable', reason: 'changed' });
  assert.equal(store.evidence(source), undefined);
  unavailable = false;
  assert.equal(run(true).status, 'running');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status().status, 'saved');
  assert.equal(run(true).status, 'already_verified');
  assert.deepEqual(methods, ['inboxZeroTrashBalanceStart', 'inboxZeroTrashBalanceRead', 'inboxZeroTrashBalanceCancel',
    'inboxZeroTrashBalanceStart', 'inboxZeroTrashBalanceRead', 'inboxZeroTrashBalanceCancel']);
  assert.deepEqual(logs, []);
  await disposers[0]();
});
