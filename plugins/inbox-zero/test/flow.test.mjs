import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { archiveFlow, registerMailFlow, summarizeFlow } from '../flow.ts';
import { folderHistory } from '../history.ts';
import { calendarDays, customDates, exactVancouver, flowBins, parseSelection, selectionPath } from '../flow-range.ts';

const source = 'fastmail:u10203040';
const bounds = customDates('2026-11-01', '2026-11-02');
const hour = 3_600_000;
const second = 1000;
const fingerprint = value => String(value).padStart(64, '0');
const member = fingerprint(1);
const cursor = state => ({ mailboxId: 'archive', state });

test('a two-day selection uses shared bins, counts, coverage and only paired cycle evidence', () => {
  const bins = flowBins(bounds);
  assert.equal(bins.length, 2);
  const flow = summarizeFlow(bounds, bins, bins, [7, 5], {
    live: [{ entries: 5, days: 1, paired: 3, lower: 6 * hour, upper: 7 * hour },
      { entries: 3, days: 1, paired: 2, lower: 4 * hour, upper: 5 * hour }],
    survivors: [{ entries: 0, days: 0 }, { entries: 0, days: 0 }],
    exact: { paired: 0, duration: 0 },
    backfilled: { paired: 0, duration: 0 },
  });
  assert.deepEqual(flow.arrivals, { count: 12, coveredDays: 2, perDay: 6 });
  assert.deepEqual(flow.archive, { count: 8, coveredDays: 2, perDay: 4 });
  assert.deepEqual(flow.cycle, { paired: 5, exact: 0, backfilled: 0, lowerMs: 2 * hour, upperMs: 12 * hour / 5 });
  assert.deepEqual(flow.bins.map(({ arrivals, archive }) => [arrivals, archive]), [[7, 5], [5, 3]]);
});

test('validated save dates tighten cycle time without changing membership counts or range selection', () => {
  const minute = 60_000;
  const db = new DatabaseSync(':memory:');
  try {
    const storage = { database: () => db };
    folderHistory(storage);
    // Start with the previous schema and an observation whose receipt pairs used poll bounds.
    db.exec(`CREATE TABLE inbox_zero_flow_archive_windows (
      source TEXT NOT NULL, started INTEGER NOT NULL, confirmed_before INTEGER NOT NULL,
      previous_started INTEGER NOT NULL, covered_days REAL NOT NULL, entries INTEGER NOT NULL,
      paired INTEGER NOT NULL, lower_ms INTEGER NOT NULL, upper_ms INTEGER NOT NULL,
      PRIMARY KEY(source, confirmed_before)
    )`);
    const { from } = bounds;
    db.prepare('INSERT INTO inbox_zero_flow_archive_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(source, from + hour, from + hour + 1, from + 45 * minute, 15 / 1440, 1, 1, 45 * minute, hour);
    const store = archiveFlow(storage);
    const receivedAt = from + 2 * hour;
    const after = receivedAt + 45 * minute;
    const checkedAt = receivedAt + hour;
    store.save(source, { status: 'baseline', startedAt: after, cursor: cursor('baseline'), members: [member] });
    store.save(source, { status: 'observed', startedAt: checkedAt, checkedAt, cursor: cursor('next'),
      previousState: 'baseline', total: 2, removed: [member], added: [
        { member, receivedAt, savedAt: receivedAt + 53 * minute },
        { member: fingerprint(2), receivedAt, savedAt: receivedAt + 52 * minute },
      ] });
    const current = archiveFlow(storage);
    function read(selection) {
      const bins = flowBins(selection);
      return summarizeFlow(selection, bins, [], [], current.read(source, selection, bins));
    }
    const exact = read({ from: after, to: bounds.to });
    assert.equal(exact.archive.count, 1);
    assert.deepEqual(exact.cycle, { paired: 1, exact: 1, backfilled: 0, lowerMs: 52 * minute, upperMs: 52 * minute });
    assert.deepEqual(read(bounds).cycle, {
      paired: 2, exact: 1, backfilled: 0, lowerMs: (45 + 52) * minute / 2, upperMs: (60 + 52) * minute / 2,
    });
    const savedAt = receivedAt + 52 * minute;
    const narrow = read({ from: savedAt, to: savedAt + 1 });
    assert.equal(narrow.archive, null);
    assert.deepEqual(narrow.cycle, exact.cycle);
    assert.equal(read({ from: after, to: savedAt }).cycle, null);
    assert.equal(read({ from: savedAt + 1, to: bounds.to }).cycle, null);
    assert.deepEqual(read({ from, to: checkedAt }).cycle, read(bounds).cycle);
  } finally { db.close(); }
});

test('membership evidence counts a simultaneous remove and add only if absent from the baseline', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const storage = { database: () => db };
    folderHistory(storage);
    const store = archiveFlow(storage);
    const { from } = bounds;
    const added = fingerprint(2);
    const unpaired = fingerprint(3);
    store.save(source, { status: 'baseline', startedAt: from, cursor: cursor('baseline'), members: [member] });
    store.save(source, { status: 'observed', startedAt: from + hour / 4, checkedAt: from + hour / 4 + second,
      cursor: cursor('next'), previousState: 'baseline', total: 3, removed: [member, added],
      added: [{ member, receivedAt: from - hour }, { member: added, receivedAt: from - hour },
        { member: unpaired, receivedAt: null }] });
    const read = store.read(source, bounds, [bounds]).live[0];
    assert.equal(read.entries, 2);
    assert.equal(read.paired, 1);
    assert.equal(read.lower, hour);
    assert.equal(read.upper, hour + hour / 4 + second);
    assert.equal(store.read(source, { ...bounds, from: from + 1 }, [bounds]).live[0].entries, 0);
    assert.equal(store.read(source, { ...bounds, to: from + hour / 4 + second }, [{ from, to: from + hour / 4 + second }]).live[0].entries, 0);

    const diverged = store.save(source, { status: 'observed', startedAt: from + hour / 2, checkedAt: from + hour / 2,
      cursor: cursor('incomplete'), previousState: 'next', total: 99, added: [], removed: [] });
    assert.equal(diverged, false);
    assert.equal(store.cursor(source), undefined);
    assert.equal(store.read(source, bounds, [bounds]).live[0].entries, 2);
  } finally { db.close(); }
});

test('reconstructed pairs use exact range attribution and keep live coverage and throughput separate', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const storage = { database: () => db };
    folderHistory(storage);
    const store = archiveFlow(storage);
    const minute = 60_000;
    const { from } = bounds;
    const liveStart = from + hour;
    const liveCheck = liveStart + 15 * minute;
    store.save(source, { status: 'baseline', startedAt: liveStart, cursor: cursor('baseline'), members: [] });
    store.save(source, { status: 'observed', startedAt: liveCheck, checkedAt: liveCheck,
      cursor: cursor('observed'), previousState: 'baseline', total: 2, removed: [], added: [
        { member, receivedAt: liveStart - 40 * minute, savedAt: liveStart + 12 * minute },
        { member: fingerprint(2), receivedAt: liveStart - 20 * minute },
      ] });
    const requested = { from, to: liveCheck + 10 * minute };
    const plan = store.backfill.inspect(source, requested);
    assert.deepEqual(plan.eligible, { from, to: liveStart });
    assert.equal(plan.liveObservedMs, 15 * minute + 1);
    assert.equal(plan.remainderGapMs, 10 * minute - 1);
    assert.equal(plan.liveExactPairs, 1);
    assert.equal(plan.pollBoundedPairs, 1);
    const savedAt = from + minute;
    const pairs = [{ savedAt, durationMs: 56 * minute }, { savedAt, durationMs: 60 * minute }];
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(store.backfill.save(source, requested, plan.eligible, pairs, requested.to), true);
    }
    assert.throws(() => store.backfill.save(source, requested, plan.eligible, [{ savedAt: liveStart, durationMs: hour }], requested.to));
    assert.equal(store.backfill.inspect(source, requested).backfilledPairs, 2);
    const series = [requested];
    const flow = summarizeFlow(requested, series, [], [], store.read(source, requested, series));
    assert.equal(flow.archive.count, 2);
    assert.deepEqual(flow.cycle, { paired: 4, exact: 3, backfilled: 2,
      lowerMs: (56 + 60 + 52 + 20) * minute / 4, upperMs: (56 + 60 + 52 + 35) * minute / 4 });
    const narrow = { from: savedAt, to: savedAt + 1 };
    assert.equal(store.read(source, narrow, [narrow]).backfilled.paired, 2);
    assert.equal(store.read(source, { from, to: savedAt }, [{ from, to: savedAt }]).backfilled.paired, 0);
    assert.equal(store.backfill.inspect(source, requested).lastCompleted.checkedAt, requested.to);
  } finally { db.close(); }
});

test('the backfill RPC previews locally, limits the provider range, and preserves the prior save after refusal', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const storage = { database: () => db };
    folderHistory(storage);
    const store = archiveFlow(storage);
    const { from } = bounds;
    const input = { source, from, to: from + 2 * hour };
    const cutoff = from + hour;
    const savedAt = from + second;
    store.save(source, { status: 'baseline', startedAt: cutoff, cursor: cursor('baseline'), members: [] });
    const caller = { experimental_caller: { kind: 'client' } };
    let handler, dispose, reads = 0, mode = 'verified';
    registerMailFlow({
      storage, background: { schedule() {} }, onDispose: callback => { dispose = callback; },
      rpc: { register: (_, operations) => { handler = operations.flowBackfillCycles; } },
      log: { warn() {} }, agents: { registerTool() {} },
      sdk: { plugins: { async callRpc({ method, input: request }) {
        if (method === 'inboxZeroArchivePoll') throw new Error('Inactive synthetic poll');
        assert.equal(method, 'inboxZeroArchiveCycleRead');
        assert.deepEqual(request, { accountId: 'u10203040', from, to: cutoff });
        reads++;
        if (mode === 'unavailable') return { status: 'unavailable', reason: 'changed' };
        return { status: 'verified', searched: 1, candidates: 1, pairs: mode === 'empty' ? [] : [{ savedAt, durationMs: 42 * second }] };
      } } },
    }, () => [{ id: source, first: from, last: input.to }]);
    assert.equal((await handler(input, caller)).status, 'preview');
    assert.equal(reads, 0);
    assert.equal((await handler({ ...input, apply: true }, caller)).status, 'saved');
    mode = 'unavailable';
    const failed = await handler({ ...input, apply: true }, caller);
    assert.equal(failed.status, 'unavailable');
    assert.equal(failed.reason, 'changed');
    assert.equal(failed.backfilledPairs, 1);
    mode = 'empty';
    const empty = await handler({ ...input, apply: true }, caller);
    assert.equal(empty.status, 'empty');
    assert.equal(empty.backfilledPairs, 0);
    assert.ok(empty.lastCompleted);
    await dispose();
  } finally { db.close(); }
});

test('the tool and UI share cached results and sanitized provider failures create gaps', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const storage = { database: () => db };
    folderHistory(storage);
    const logs = [];
    const tools = [];
    let handler, dispose, reads = 0;
    registerMailFlow({
      storage, background: { schedule() {} }, log: { warn: line => logs.push(line) },
      onDispose: fn => { dispose = fn; },
      rpc: { register: (_, operations) => { handler = operations.flowRead; } },
      agents: { registerTool: tool => tools.push(tool) },
      sdk: { plugins: { async callRpc({ method, input }) {
        if (method === 'inboxZeroArchivePoll') return { status: 'unavailable' };
        reads++;
        assert.equal(input.accountId, 'u10203040');
        if (input.ranges[0].from !== bounds.from) throw new Error('PRIVATE_SENTINEL');
        return [7, 5];
      } } },
    }, () => [{ id: source, first: bounds.from, last: bounds.to }]);
    const input = { source, ...bounds };
    const client = { experimental_caller: { kind: 'client' } };
    const fromUi = await handler(input, client);
    assert.deepEqual(fromUi, JSON.parse(await tools[0].execute(input)));
    assert.equal(reads, 1);
    assert.equal(fromUi.archive, null);
    const failed = await handler({ ...input, from: input.from + 1000 }, client);
    assert.deepEqual(failed.arrivals, { count: 5, coveredDays: 1, perDay: 5 });
    assert.equal(failed.arrivalStatus, 'partial');
    assert.deepEqual(logs, ['Inbox Zero arrival_flow read_failed']);
    await dispose();
  } finally { db.close(); }
});

test('custom URLs round trip exact portable instants and reject malformed or reversed values', () => {
  const custom = { kind: 'custom', bounds: { from: bounds.from + 123, to: bounds.to } };
  assert.deepEqual(parseSelection(selectionPath(custom)), custom);
  assert.deepEqual(parseSelection('1W'), { kind: 'preset', range: '1W' });
  for (const path of ['', 'none', '24h/extra', 'custom/0/0', 'custom/20/10', 'custom/01/12',
    'custom/-1/1', 'custom/0/1.5', 'custom/0/999999999999999']) {
    assert.equal(parseSelection(path), undefined);
  }
  for (const [start, end] of [['2026-02-30', '2026-03-01'], ['2026-02-02', '2026-02-01'], ['', '2026-02-01']]) {
    assert.equal(customDates(start, end), undefined);
  }
  assert.ok(exactVancouver(custom.bounds.from).includes('.123 UTC−07:00'));
});

test('a single Vancouver calendar day uses both exact midnights, including historical transitions', () => {
  for (const [date, hours] of [['2025-11-02', 25], ['2026-03-08', 23], ['2026-11-01', 24]]) {
    const range = customDates(date, date);
    assert.equal(range.to - range.from, hours * hour);
    assert.equal(calendarDays(range), 1);
    const bins = flowBins(range);
    assert.equal(bins[0].from, range.from);
    assert.equal(bins.at(-1).to, range.to);
    assert.ok(bins.slice(1).every((row, i) => row.from === bins[i].to));
  }
  const wide = customDates('2000-01-01', '2100-01-01');
  assert.ok(flowBins(wide).length <= 32);
  assert.match(exactVancouver(Date.parse('2025-11-02T08:15Z')), /01:15:00 UTC−07:00/);
  assert.match(exactVancouver(Date.parse('2025-11-02T09:15Z')), /01:15:00 UTC−08:00/);
});

test('historical throughput uses deduplicated surviving cutoffs and leaves cycle time unavailable', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const storage = { database: () => db };
    folderHistory(storage);
    const store = archiveFlow(storage);
    const { from, to } = bounds;
    const put = db.prepare('INSERT INTO inbox_zero_archive_distinct VALUES (?, ?, ?, ?)');
    put.run(source, from - 1, 2, '2026-11-03T12:00:00Z');
    put.run(source, from, 5, '2026-11-03T12:00:00Z');
    put.run(source, from + 24 * hour, 9, '2026-11-03T12:00:00Z');
    put.run(source, to, 20, '2026-11-03T12:00:00Z');
    const bins = flowBins(bounds);
    const evidence = store.read(source, bounds, bins);
    const flow = summarizeFlow(bounds, bins, bins, [null, null], evidence);
    assert.deepEqual(flow.archive, { count: 4, coveredDays: 1, perDay: 4 });
    assert.equal(flow.survivingEntries, 4);
    assert.equal(flow.observedEntries, 0);
    assert.equal(flow.cycle, null);
    assert.equal(flow.arrivals, null);
    assert.deepEqual(flow.bins.map(bin => bin.archive), [null, 4]);
  } finally { db.close(); }
});
