import assert from 'node:assert/strict';
import { test } from 'node:test';
import { archivePoll, arrivalCounts } from '../inbox-zero-flow.ts';

const boxes = new Map([
  ['b1', { id: 'b1', role: 'archive', rights: { mayReadItems: true } }],
  ['b2', { id: 'b2', role: 'sent', rights: { mayReadItems: true } }],
  ['b3', { id: 'b3', role: 'drafts', rights: { mayReadItems: true } }],
]);

test('receipt totals use an exact half-open receivedAt filter and report failed intervals', async () => {
  const from = Date.parse('2026-03-08T08:00:00Z');
  const to = Date.parse('2026-03-09T07:00:00Z');
  const calls = [], logs = [];
  const client = { mailboxes: async () => ({ boxes }), call: async (method, args) => {
    calls.push([method, args]);
    if (calls.length > 1) throw new Error('PRIVATE_SENTINEL');
    return { total: 12 };
  } };
  assert.deepEqual(await arrivalCounts(client, [{ from, to }, { from: to, to: to + 1000 }], (...parts) => logs.push(parts)), [12, null]);
  assert.deepEqual(calls[0], ['Email/query', {
    collapseThreads: false, calculateTotal: true, limit: 0,
    filter: { operator: 'AND', conditions: [
      { after: '2026-03-08T08:00:00Z', before: '2026-03-09T07:00:00Z', notKeyword: '$draft' },
      { operator: 'NOT', conditions: [{ inMailbox: 'b2' }, { inMailbox: 'b3' }] },
    ] },
  }]);
  assert.deepEqual(logs, [['inbox_zero_arrivals_query', 'invalid_response']]);
});

test('Archive checks a paged baseline and preserves overlap for membership comparison without exporting message IDs', async () => {
  let diverged = false;
  const client = { mailboxes: async () => ({ boxes }), call: async (method, args) => {
    if (method === 'Email/query') {
      assert.deepEqual(args.filter, { inMailbox: 'b1' });
      return { ids: [args.position ? 'MB' : 'MA'], total: args.position ? undefined : 2, position: args.position,
        queryState: diverged && args.position ? 'bad' : 'first', canCalculateChanges: true };
    }
    if (method === 'Email/queryChanges') {
      assert.equal(args.sinceQueryState, 'first');
      return { oldQueryState: 'first', newQueryState: 'second', total: 3,
        removed: ['MA', 'MC'], added: [{ id: 'MA', index: 0 }, { id: 'MC', index: 2 }] };
    }
    assert.equal(method, 'Email/get');
    assert.deepEqual(args.properties, ['id', 'mailboxIds', 'receivedAt']);
    return { list: [ { id: 'MA', mailboxIds: { b1: true }, receivedAt: '2025-01-01T00:00:00Z' } ] };
  } };
  const logs = [];
  const diagnose = (...values) => logs.push(values);
  const baseline = await archivePoll(client, undefined, diagnose);
  assert.equal(baseline.status, 'baseline');
  assert.equal(baseline.members.length, 2);
  const changes = await archivePoll(client, baseline.cursor, diagnose);
  assert.equal(changes.status, 'observed');
  assert.deepEqual(changes.added.map(row => row.member), changes.removed);
  assert.ok(changes.added[0].receivedAt);
  assert.equal(changes.added[1].receivedAt, null);
  assert.doesNotMatch(JSON.stringify({ baseline, changes }), /MA|MB|MC/);

  diverged = true;
  assert.deepEqual(await archivePoll(client, undefined, diagnose), { status: 'unavailable' });
  assert.deepEqual(logs, [['inbox_zero_archive_baseline', 'baseline_changed']]);
});
