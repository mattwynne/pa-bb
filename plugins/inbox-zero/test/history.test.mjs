import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { parseHistory, samplePeriod } from '../history-contract.ts';
import { folderHistory, registerFolderHistory } from '../history.ts';
import { historyBounds, rangeStart, vancouverDate, vancouverMidnight, vancouverRepeatedOffset, vancouverTime } from '../vancouver.ts';
import { brushBounds, chartValue, countAxis, exactSample, nearestSample, plotHistory, previousFolderComparison, previousPeriod, stackSample } from '../history-chart.ts';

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

test('skips incomplete samples and keeps complete samples across outages and estimates in one ordered stack', () => {
  const estimated = reconstructed(-7 * day, 20012);
  const measured = chartRow(0);
  const missingFeed = chartRow(samplePeriod, { Feed: null });
  const later = chartRow(2 * samplePeriod);
  const missingArchive = chartRow(3 * samplePeriod, { Archive: null });
  const samples = [estimated, measured, missingFeed, later, missingArchive];
  const plot = plotHistory(samples, folders, false);
  assert.deepEqual(plot.points, [estimated, measured, later]);
  assert.deepEqual(plot.stacks.map(stack => stack.sample), plot.points);
  assert.equal(plot.stacks[0].bands[0].top, 20012);
  assert.equal(nearestSample(plot.points, missingFeed.capturedAt), 1);
  assert.equal(exactSample(plot.points, missingFeed.capturedAt), -1);
  assert.equal(stackSample(missingFeed, folders), null);
  assert.deepEqual(plotHistory(samples, folders.filter(folder => folder !== 'Feed'), false).points,
    [estimated, measured, missingFeed, later]);
});

test('uses a zero baseline when Archive is unavailable, and falls back if Archive was the only selection', () => {
  const samples = [chartRow(0, { Archive: null }), chartRow(samplePeriod, { Archive: null })];
  for (const shown of [folders, ['Archive']]) {
    const plot = plotHistory(samples, shown, false);
    assert.equal(plot.archiveAvailable, false);
    assert.equal(plot.axis.min, 0);
    assert.deepEqual(plot.folders, folders.slice(1));
    assert.deepEqual(plot.stacks[0].bands[0], { bottom: 0, top: 110 });
  }
  assert.ok(plotHistory([reconstructed(0, 20042)], folders, false).archiveAvailable);
});

test('keeps the latest complete representative per Vancouver day', () => {
  const live = ['2026-12-01T06:30Z', '2026-12-01T06:45Z', '2026-12-01T07:00Z', '2026-12-01T07:15Z',
    '2026-12-02T06:45Z', '2026-12-02T07:00Z'].map((iso, i) =>
    chartRow(Date.parse(iso) - capturedAt, i === 1 || i === 4 ? { Feed: null } : {}));
  const historical = reconstructed(live[0].capturedAt - capturedAt - 1, 20000);
  const plot = plotHistory([historical, ...live], folders, true);
  assert.deepEqual(plot.points, [historical, live[0], live[3], live[5]]);
  assert.deepEqual(plot.stacks.map(stack => stack.sample), plot.points);
  assert.deepEqual(plot.observations, [historical, live[0], live[2], live[3], live[5]]);
  assert.deepEqual(plotHistory([], folders, true).points, []);
});

test('compares exact equal-length intervals, using nominal 24 hours for the rolling range', () => {
  const bounds = historyBounds('24h', capturedAt, 0);
  assert.equal(bounds.to - bounds.from, day + 1);
  const prior = previousPeriod('24h', bounds);
  assert.deepEqual(prior, { from: bounds.from - day, to: bounds.from });
  assert.deepEqual(previousPeriod('Custom', bounds), { from: bounds.from - day - 1, to: bounds.from });
  assert.equal(previousPeriod('All', bounds), undefined);
  const compare = previousFolderComparison([
    chartRow(-2 * day, { Inbox: 70 }),
    chartRow(-day - 1, { Inbox: 68 }),
    chartRow(-day, { Inbox: 90 }),
  ], prior);
  assert.deepEqual(compare(chartRow(-day, { Inbox: 65 }), 'Inbox'), { capturedAt: prior.from, count: 70, delta: -5 });
  assert.deepEqual(compare(chartRow(0, { Inbox: 52 }), 'Inbox'), { capturedAt: prior.to - 1, count: 68, delta: -16 });
  assert.equal(previousFolderComparison([], undefined)(chartRow(0), 'Inbox'), undefined);
});

test('an exact pin survives refresh only while the same observation is visible', () => {
  const sample = chartRow(0);
  const pinned = sample.capturedAt;
  const next = chartRow(samplePeriod);
  const daily = observations => plotHistory(observations, folders, true).points;
  assert.equal(exactSample(daily([sample]), pinned), 0);
  assert.equal(exactSample(daily([sample, next]), pinned), -1);
  assert.equal(exactSample([next], pinned), -1);
  assert.equal(exactSample([], pinned), -1);
  assert.equal(exactSample([sample, next], next.capturedAt), 1);
});

test('a brush uses the clamped interval and needs at least two observations inside it', () => {
  const minute = 60_000;
  const samples = [chartRow(0), chartRow(samplePeriod), chartRow(2 * samplePeriod), chartRow(3 * samplePeriod)];
  const bounds = { from: capturedAt, to: capturedAt + 3 * samplePeriod };
  assert.equal(brushBounds(samples, bounds, capturedAt + minute, capturedAt + 9 * minute), undefined);
  assert.equal(brushBounds(samples, bounds, capturedAt + minute, capturedAt + 20 * minute), undefined);
  assert.deepEqual(brushBounds(samples, bounds, capturedAt + 36 * minute, capturedAt + minute),
    { from: capturedAt + minute, to: capturedAt + 36 * minute });
  assert.deepEqual(brushBounds(samples, bounds, capturedAt - minute, capturedAt + 60 * minute), bounds);
  assert.equal(brushBounds(samples, bounds, capturedAt - 2 * minute, capturedAt - minute), undefined);
});

test('a pointer brush produces integer URL bounds with the same half-open observation selection', () => {
  const observations = [0, 10, 20, 30].map(offset => chartRow(offset));
  const bounds = { from: capturedAt, to: capturedAt + 31 };
  assert.deepEqual(brushBounds(observations, bounds, capturedAt + 25.9, capturedAt + 0.1),
    { from: capturedAt + 1, to: capturedAt + 26 });
  assert.equal(brushBounds(observations, bounds, capturedAt + 10.1, capturedAt + 29.9), undefined);
});

test('repeated Vancouver wall times carry distinct offsets before the permanent clock', () => {
  const first = Date.parse('2025-11-02T08:15Z');
  const second = Date.parse('2025-11-02T09:15Z');
  assert.equal(vancouverTime(first), vancouverTime(second));
  assert.equal(vancouverRepeatedOffset(first), 'UTC−07:00');
  assert.equal(vancouverRepeatedOffset(second), 'UTC−08:00');
  for (const at of ['2025-11-02T10:15Z', '2026-11-01T08:15Z', '2026-11-01T09:15Z']) {
    assert.equal(vancouverRepeatedOffset(Date.parse(at)), undefined);
  }
});

test('finds the nearest sample with stable ties', () => {
  const first = reconstructed(0, 20042);
  const middle = chartRow(samplePeriod, { Archive: 20045, Feed: null, Inbox: 460, Paperwork: null, Screener: null });
  const last = chartRow(2 * samplePeriod, { Archive: 20049, Feed: 282, Inbox: 446, Paperwork: null, Screener: null });
  const samples = [first, middle, last];
  assert.equal(nearestSample([], capturedAt), -1);
  for (const [offset, index] of [[-1, 0], [0, 0], [samplePeriod / 2, 0], [samplePeriod / 2 + 1, 1], [samplePeriod, 1], [3 * samplePeriod, 2]]) {
    assert.equal(nearestSample(samples, capturedAt + offset), index);
  }
});

test('matches each reading to its own earlier sample, skipping only that folder’s missing values', () => {
  const prior = previousPeriod('Custom', { from: capturedAt, to: capturedAt + 10 * day });
  const compare = previousFolderComparison([
    chartRow(-11 * day, { Screener: 10 }),
    { ...chartRow(-9 * day, { Archive: null, Screener: null }), archiveEstimate: 20_010, historical: true },
    chartRow(-8 * day, { Archive: null, Inbox: 75, Feed: 0, Paperwork: null, Screener: null }),
    chartRow(-3 * day, { Inbox: 68, Feed: null, Paperwork: null, Screener: null }),
    chartRow(-2 * day, { Inbox: 90 }),
  ], prior);
  const pinned = chartRow(2 * day, { Archive: 20_050, Inbox: 60, Feed: 0, Paperwork: null });
  const latest = chartRow(7 * day, { Inbox: 52, Feed: 5, Paperwork: 80 });
  assert.deepEqual(compare(pinned, 'Inbox'), { capturedAt: capturedAt - 8 * day, count: 75, delta: -15 });
  assert.deepEqual(compare(latest, 'Inbox'), { capturedAt: capturedAt - 3 * day, count: 68, delta: -16 });
  assert.deepEqual(compare(pinned, 'Archive'), { capturedAt: capturedAt - 9 * day, count: 20_010, delta: 40, archiveEstimated: true });
  assert.deepEqual(compare(pinned, 'Feed'), { capturedAt: capturedAt - 8 * day, count: 0, delta: 0 });
  assert.deepEqual(compare(latest, 'Feed'), { capturedAt: capturedAt - 8 * day, count: 0, delta: 5 });
  assert.equal(compare(latest, 'Screener'), undefined);
  assert.equal(compare(pinned, 'Paperwork'), undefined);
  assert.equal(compare(chartRow(0), 'Inbox'), undefined);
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
    assert.deepEqual(stackSample(samples[1], ['Archive']).bands, [{ bottom: 0, top: 3 }]);
    assert.equal(history.read({ ...range, from: times[1], limit: 1 }).samples[0].archiveLowerBound, 1);
    const raw = history.read({ ...range, source: 'imported' });
    assert.equal(raw.archiveProvenance, undefined);
    assert.ok(raw.samples.every(s => s.counts.Archive === null && s.archiveLowerBound === undefined));
  } finally { db.close(); }
});
