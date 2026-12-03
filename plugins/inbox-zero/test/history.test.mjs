import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { parseHistory, samplePeriod } from '../history-contract.ts';
import { folderHistory, registerFolderHistory } from '../history.ts';
import { historyBounds, rangeStart, vancouverDate, vancouverMidnight } from '../vancouver.ts';
import { chartValue, countAxis, dailyLiveSamples, nearestSample, rangeDeltas, stackSample, stackSegments } from '../history-chart.ts';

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

const chartCounts = { Archive: 20042, Paperwork: 110, Feed: 280, Inbox: 450, Screener: 25 };
const folders = ['Archive', 'Paperwork', 'Feed', 'Inbox', 'Screener'];
const day = 24 * 3600000;
const chartRow = (offset, patch = {}) => ({ capturedAt: capturedAt + offset, counts: { ...chartCounts, ...patch } });
const reconstructed = (offset, archiveEstimate) =>
  ({ ...chartRow(offset, { Archive: null }), archiveEstimate, historical: true });

test('stacks visible folders in order and rounds the minimum Archive down to a linear tick', () => {
  const sample = chartRow(0);
  const stack = stackSample(sample, folders);
  assert.deepEqual(stack.bands, [{ bottom: 0, top: 20042 }, { bottom: 20042, top: 20152 },
    { bottom: 20152, top: 20432 }, { bottom: 20432, top: 20882 }, { bottom: 20882, top: 20907 }]);
  assert.equal(stackSample(sample, folders.slice(1)).total, 865);
  assert.deepEqual(countAxis(20042, 20907), { min: 20000, max: 21000, ticks: [20000, 20200, 20400, 20600, 20800, 21000] });
  assert.deepEqual(countAxis(null, 865), { min: 0, max: 1000, ticks: [0, 200, 400, 600, 800, 1000] });
  assert.deepEqual(countAxis(20042, 20042), { min: 20042, max: 20043, ticks: [20042, 20043] });
});

test('joins daily reconstruction to live sampling and splits outages and missing visible counts', () => {
  const points = [reconstructed(-7 * day, 20012), reconstructed(-6 * day, 20016),
    reconstructed(-day, 20035), chartRow(0), chartRow(samplePeriod), chartRow(3 * samplePeriod),
    chartRow(4 * samplePeriod, { Feed: null }), chartRow(5 * samplePeriod), chartRow(10 * samplePeriod)];
  const runs = shown => stackSegments(points, shown).map(segment => segment.map(point => points.indexOf(point.sample)));
  assert.deepEqual(runs(folders), [[0, 1], [2, 3, 4, 5], [7], [8]]);
  assert.deepEqual(runs(folders.filter(name => name !== 'Feed')), [[0, 1], [2, 3, 4, 5, 6, 7], [8]]);
  assert.equal(stackSample(points[2], folders).bands[0].top, 20035);
  assert.deepEqual(stackSegments([chartRow(0), chartRow(4 * samplePeriod)], folders).map(run => run.length), [1, 1]);
});

test('keeps historical samples and the latest live sample per Vancouver day', () => {
  const live = ['2026-12-01T06:30Z', '2026-12-01T06:45Z', '2026-12-01T07:00Z', '2026-12-01T07:15Z']
    .map(iso => chartRow(Date.parse(iso) - capturedAt));
  const historical = reconstructed(live[0].capturedAt - capturedAt - 1, 20000);
  assert.deepEqual(dailyLiveSamples([historical, ...live]), [historical, live[1], live[3]]);
  assert.deepEqual(dailyLiveSamples([]), []);
});

test('finds the nearest sample with stable ties and calculates deltas from available endpoints', () => {
  const first = reconstructed(0, 20042);
  const middle = chartRow(samplePeriod, { Archive: 20045, Feed: null, Inbox: 460, Paperwork: null, Screener: null });
  const last = chartRow(2 * samplePeriod, { Archive: 20049, Feed: 282, Inbox: 446, Paperwork: null, Screener: null });
  const samples = [first, middle, last];
  assert.equal(nearestSample([], capturedAt), -1);
  for (const [offset, index] of [[-1, 0], [0, 0], [samplePeriod / 2, 0], [samplePeriod / 2 + 1, 1], [samplePeriod, 1], [3 * samplePeriod, 2]]) {
    assert.equal(nearestSample(samples, capturedAt + offset), index);
  }
  assert.deepEqual(rangeDeltas(samples, folders), [7, null, 2, -4, null]);
  assert.deepEqual(rangeDeltas([], folders), folders.map(() => null));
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

test('trailing ranges include today and clamp at calendar boundaries', () => {
  for (const [range, today, start] of [
    ['1W', '2026-12-03', '2026-11-27'], ['1M', '2026-03-30', '2026-02-28'],
    ['3M', '2026-12-03', '2026-09-04'], ['1Y', '2025-02-27', '2024-02-28'],
    ['1M', '2024-03-30', '2024-02-29'], ['All', '2026-12-03', '2023-04-04'],
  ]) assert.equal(rangeStart(range, today, '2023-04-04'), start);
  const now = Date.parse('2026-12-03T07:15:00Z');
  assert.deepEqual(historyBounds('24h', now, now), { from: now - day, to: now + 1 });
  assert.deepEqual(historyBounds('1W', now, now), { from: Date.parse('2026-11-27T07:00:00Z'), to: Date.parse('2026-12-04T07:00:00Z') });
});

test('calibrates distinct-email estimates across pages of the bound series, preserves measurements and rejects conflicting evidence', () => {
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
    assert.equal(chartValue(samples[1], 'Archive'), 3);
    assert.equal(stackSample(samples[1], folders), null);
    assert.equal(history.read({ ...range, from: times[1], limit: 1 }).samples[0].archiveLowerBound, 1);
    const raw = history.read({ ...range, source: 'imported' });
    assert.equal(raw.archiveProvenance, undefined);
    assert.ok(raw.samples.every(s => s.counts.Archive === null && s.archiveLowerBound === undefined));
  } finally { db.close(); }
});
