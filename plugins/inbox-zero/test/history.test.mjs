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
  assert.deepEqual(partial.bands, [{ bottom: 0, top: 3 }, null, { bottom: 3, top: 5 }, { bottom: 5, top: 5 }, null]);
  const full = populationStack({ capturedAt, counts: { Screener: 2, Inbox: 5, Feed: 8, Paperwork: 13, Archive: 21 } });
  assert.deepEqual(full.bands, [{ bottom: 0, top: 21 }, { bottom: 21, top: 34 }, { bottom: 34, top: 42 },
    { bottom: 42, top: 47 }, { bottom: 47, top: 49 }]);
  assert.equal(full.complete, true);
  assert.equal(adjacentSamples(capturedAt, capturedAt + samplePeriod), true);
  assert.equal(adjacentSamples(capturedAt, capturedAt + 2 * samplePeriod), false);
});

test('binds existing observations once, merges collisions and pages past 10,000 timestamps', () => {
  const db = new DatabaseSync(':memory:');
  const storage = { database: () => db };
  const history = folderHistory(storage);
  const source = 'fastmail:' + accountId;
  const at = 10001;
  const live = { ...counts, Feed: null, Inbox: 0 };
  history.collect({ accountId, counts: live }, at);
  const insert = db.prepare('INSERT INTO inbox_zero_folder_history VALUES (?, ?, ?, ?)');
  for (let time = 1; time <= at; time++)
    insert.run('imported', time, time, JSON.stringify({ ...counts, Inbox: 4, Archive: null }));
  const upgraded = folderHistory(storage);
  upgraded.collect({ accountId: 'other', counts }, at + 1);
  const reloaded = folderHistory(storage);
  assert.deepEqual(reloaded.sources().map(s => s.id), ['fastmail:other', source]);
  const range = { source, from: 0, to: at + 2 };
  const page = reloaded.read(range);
  assert.equal(page.truncated, true);
  assert.equal(page.samples.length, 10000);
  assert.equal(page.samples[0].historical, true);
  assert.equal(page.samples[0].counts.Archive, null);
  assert.deepEqual(reloaded.read({ ...range, from: page.samples.at(-1).capturedAt + 1 }),
    { samples: [{ capturedAt: at, counts }], truncated: false });
  assert.equal(reloaded.read({ ...range, source: 'fastmail:other' }).samples.length, 1);
  assert.equal(reloaded.read({ ...range, source: 'imported', from: at }).samples[0].counts.Inbox, 4);
  db.close();
});

test('trailing ranges include today and clamp at calendar boundaries', async () => {
  const { rangeStart } = await import('../vancouver.ts');
  for (const [range, today, start] of [
    ['Week', '2026-12-03', '2026-11-27'], ['Month', '2026-03-30', '2026-02-28'],
    ['3 months', '2026-12-03', '2026-09-04'], ['Year', '2025-02-27', '2024-02-28'],
    ['Month', '2024-03-30', '2024-02-29'], ['All time', '2026-12-03', '2023-04-04'],
  ]) assert.equal(rangeStart(range, today, '2023-04-04'), start);
});

test('calibrates distinct-email estimates across pages of the bound series, preserves measurements and rejects conflicting evidence', async () => {
  const { populationStack } = await import('../history-chart.ts');
  const db = new DatabaseSync(':memory:');
  try {
    const history = folderHistory({ database: () => db });
    const source = 'fastmail:' + accountId;
    history.collect({ accountId, counts }, capturedAt);
    const times = [capturedAt - 2000, capturedAt - 1000, capturedAt];
    history.import(times.map(time => row(time, 'Inbox', 4)).join('\n'));
    const observations = times.map((time, i) => ({ capturedAt: time, archiveLowerBound: i }));
    const evidence = { source, method: 'Current Archive members with IMAP SAVEDATE strictly later than INTERNALDATE',
      asOf: new Date(capturedAt).toISOString(), members: 5, eligible: 3, equal: 2, other: 0, measuredChecks: 1, observations };
    assert.throws(() => history.applyArchiveBounds({ ...evidence, source: 'fastmail:other' }));
    assert.throws(() => history.applyArchiveBounds({ ...evidence, observations: observations.slice(1) }));
    assert.deepEqual(history.applyArchiveBounds(evidence), { added: 3, existing: 0 });
    assert.deepEqual(history.applyArchiveBounds(evidence), { added: 0, existing: 3 });
    assert.throws(() => history.applyArchiveBounds({ ...evidence, observations: observations.map(point =>
      ({ ...point, archiveLowerBound: 0 })) }), /Conflicting/);
    const range = { source, from: 0, to: capturedAt + 1 };
    assert.ok(history.read(range).samples.every(s => s.archiveEstimate === undefined));
    const distinct = { source, asOf: evidence.asOf, observations: observations.map((point, i) =>
      ({ ...point, distinctEmails: i === 0 ? 0 : 1 })) };
    assert.throws(() => history.applyDistinctArchive({ ...distinct, observations: distinct.observations.map((point, i) =>
      ({ ...point, archiveLowerBound: i === 2 ? 5 : i })) }));
    assert.deepEqual(history.applyDistinctArchive(distinct), { added: 3, existing: 0 });
    assert.deepEqual(history.applyDistinctArchive(distinct), { added: 0, existing: 3 });
    history.collect({ accountId: 'other', counts: { ...counts, Archive: 999 } }, times[0] - samplePeriod);
    history.collect({ accountId, counts: { ...counts, Archive: null } }, times[0] - samplePeriod);
    history.collect({ accountId, counts: { ...counts, Archive: 10 } }, capturedAt + samplePeriod);
    range.from = times[0];
    const historicalOnly = history.read({ ...range, to: capturedAt, limit: 1 });
    assert.equal(historicalOnly.archiveOffset, 2);
    assert.equal(historicalOnly.samples[0].archiveEstimate, 2);
    assert.equal(history.read({ ...range, from: times[0] + 1, to: times[1] }).samples.length, 0);
    const { samples, archiveProvenance } = history.read(range);
    assert.equal(archiveProvenance.asOf, evidence.asOf);
    assert.deepEqual(samples.map(s => s.archiveLowerBound), [0, 1, undefined]);
    assert.deepEqual(samples.map(s => s.counts.Archive), [null, null, counts.Archive]);
    assert.deepEqual(samples.map(s => s.archiveEstimate), [2, 3, undefined]);
    assert.equal(populationStack(samples[1]).total, 7);
    assert.equal(populationStack(samples[1]).complete, false);
    assert.equal(history.read({ ...range, from: times[1], limit: 1 }).samples[0].archiveLowerBound, 1);
    const raw = history.read({ ...range, source: 'imported' });
    assert.equal(raw.archiveProvenance, undefined);
    assert.ok(raw.samples.every(s => s.counts.Archive === null && s.archiveLowerBound === undefined));
  } finally { db.close(); }
});
