import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { customDates, selectionPath } from '../flow-range.ts';

const fixture = [
  ['2026-03-30T15:00:00Z', { Inbox: 95, Feed: 14, Paperwork: 20, Archive: 19_900, Screener: 7 }],
  ['2026-04-14T15:00:00Z', { Inbox: 75, Feed: 0, Paperwork: 12, Archive: 20_010 }],
  ['2026-04-28T15:00:00Z', { Inbox: 68, Feed: 9, Paperwork: 14, Archive: 20_020 }],
  ['2026-04-29T17:00:00Z', { Feed: 12, Paperwork: 14, Archive: 20_025 }],
  ['2026-05-03T18:00:00Z', { Inbox: 81, Feed: 9, Paperwork: 13, Archive: 20_042, Screener: 7 }],
  ['2026-05-17T18:00:00Z', { Inbox: 60, Feed: 15, Paperwork: 15, Archive: 20_075, Screener: 4 }],
  ['2026-05-31T18:00:00Z', { Inbox: 52, Feed: 16, Paperwork: 14, Archive: 20_120, Screener: 5 }],
];

export async function renderedHistory({ page, base, root, artifacts, cli }) {
  const address = base + '/plugins/inbox-zero/history';
  const may = customDates('2026-05-01', '2026-05-31');
  const mayPath = address + '/' + selectionPath({ kind: 'custom', bounds: may });
  const chart = page.getByRole('group', { name: 'Stacked folder history' });
  const bands = chart.locator('.iz-history-band');
  const legend = page.getByRole('group', { name: 'Folders', exact: true });
  const folder = name => legend.getByRole('button', { name, exact: true });
  const inbox = folder('Inbox');
  const delta = name => folder(name).locator('.iz-history-delta');
  const inboxDelta = delta('Inbox').locator('[aria-hidden]');
  const reads = [];
  let failRead = false;
  await page.route('**/api/v1/plugins/inbox-zero/rpc/historyRead', async route => {
    reads.push(route.request().postDataJSON());
    if (failRead) { failRead = false; await route.abort(); }
    else await route.continue();
  });
  await page.clock.install({ time: new Date('2026-06-01T02:00:00Z') });

  async function importRows(rows) {
    const ndjson = rows.map(([date, counts]) => {
      const mailboxes = Object.entries(counts).map(([name, messages]) => ({ name, messages }));
      return JSON.stringify({ date, totals: { messages: mailboxes.reduce((sum, row) => sum + row.messages, 0) }, mailboxes });
    }).join('\n');
    const input = join(root, 'folder-history-fixture.json');
    await writeFile(input, JSON.stringify({ ndjson }));
    const reply = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'historyImport', '--input-file', input, '--json'));
    assert.equal((reply.result ?? reply).added, rows.length);
  }

  await page.goto(address);
  await page.getByText('No history yet.', { exact: false }).waitFor();
  assert.equal(await page.locator('.iz-flow-metrics').count(), 0);
  assert.match(page.url(), /\/All$/);
  await importRows(fixture);
  await page.reload();
  await chart.waitFor();
  assert.equal(await legend.locator('.iz-history-delta').count(), 0);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].from, Date.parse(fixture[0][0]));

  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.getByLabel('Start date (Vancouver)').fill('2026-05-01');
  await page.getByLabel('End date (inclusive)').fill('2026-05-31');
  await page.getByRole('button', { name: 'Apply dates' }).click();
  await page.waitForURL(mayPath);
  await inboxDelta.getByText(/↓ 16 vs Apr\.? 28/).waitFor();
  assert.equal(reads.length, 1, 'The broader All cache covers both intervals');

  failRead = true;
  await page.goto(address);
  await page.waitForURL(mayPath);
  await page.getByText('Could not load folder history.').waitFor();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await inboxDelta.getByText(/↓ 16 vs Apr\.? 28/).waitFor();
  assert.deepEqual(reads.slice(1).map(read => read.from), [may.from - (may.to - may.from), may.from - (may.to - may.from)]);
  assert.deepEqual(await legend.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))),
    ['Inbox', 'Feed', 'Paperwork', 'Screener', 'Archive', 'Trash']);
  assert.equal(await delta('Inbox').getAttribute('data-tone'), 'good');
  assert.equal(await delta('Feed').getAttribute('data-tone'), 'bad');
  assert.equal(await delta('Archive').getAttribute('data-tone'), 'good');
  assert.equal(await delta('Paperwork').getAttribute('data-tone'), 'neutral');
  await delta('Paperwork').getByText(/0 vs Apr\.? 29/).waitFor();
  await delta('Screener').getByText('— vs prior').waitFor();
  await page.getByText(/Axis starts at 20,000 messages/).waitFor();
  await page.locator('.iz-flow-metrics').waitFor();

  const areas = await bands.evaluateAll(paths => paths.map(path => path.getAttribute('d')));
  assert.equal(areas.length, 5);
  for (const area of areas) assert.match(area, /^M\d+\.\d+,\d+\.\d+(?:L\d+\.\d+,\d+\.\d+){5}Z$/,
    'One straight-edged polygon crosses both date gaps');
  assert.equal(await bands.nth(3).getAttribute('fill-opacity'), '0.28', 'Inbox stays fourth in the stack');
  await page.screenshot({ path: join(artifacts, 'mail-flow-desktop.png') });

  const xPositions = [...areas[3].matchAll(/[ML](\d+\.\d+),/g)].slice(0, 3).map(match => Number(match[1]));
  const box = await chart.boundingBox();
  await page.mouse.move(box.x + xPositions[1], box.y + 85);
  await inbox.getByText('60', { exact: true }).waitFor();
  await inboxDelta.getByText(/↓ 15 vs Apr\.? 14/).waitFor();
  await page.mouse.click(box.x + xPositions[1], box.y + 85);
  await page.getByText('Pinned · 2026-05-17 11:00 Vancouver', { exact: true }).waitFor();
  await page.mouse.move(box.x + xPositions[2], box.y + 85);
  await inboxDelta.getByText(/↓ 15 vs Apr\.? 14/).waitFor();
  await inbox.hover();
  await inbox.getByText(/Prior snapshot · 2026-04-14 08:00:00 UTC−07:00 · 75 messages/).waitFor();
  await folder('Feed').click();
  assert.equal(await folder('Feed').getAttribute('aria-pressed'), 'false');
  await inboxDelta.getByText(/↓ 15 vs Apr\.? 14/).waitFor();
  await folder('Feed').click();

  await importRows([['2026-05-31T21:00:00Z', { Inbox: 48, Feed: 17, Paperwork: 14, Archive: 20_124, Screener: 5 }]]);
  await page.clock.fastForward(60_000);
  await page.waitForFunction(() => document.querySelector('.iz-history-band')?.getAttribute('d')?.split('L').length === 8);
  await inbox.getByText('60', { exact: true }).waitFor();
  await inboxDelta.getByText(/↓ 15 vs Apr\.? 14/).waitFor();
  await chart.press('Escape');
  await inbox.getByText('48', { exact: true }).waitFor();
  await inboxDelta.getByText(/↓ 20 vs Apr\.? 28/).waitFor();

  await page.setViewportSize({ width: 390, height: 1080 });
  await page.waitForFunction(() => {
    const legend = document.querySelector('.iz-history-legend');
    return legend && getComputedStyle(legend).gridTemplateColumns.split(' ').length === 3;
  });
  assert.ok(await page.locator('.iz-history').evaluate(main => main.scrollWidth <= main.clientWidth + 1));
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(artifacts, 'mail-flow-narrow.png') });
  await page.getByRole('button', { name: 'Custom', exact: true }).focus();
  await page.keyboard.press('Tab');
  await inbox.and(page.locator(':focus-visible')).waitFor();
  await inbox.getByText(/Prior snapshot · 2026-04-28 08:00:00 UTC−07:00 · 68 messages/).waitFor();
  await chart.press('ArrowLeft');
  await chart.press('Shift+ArrowLeft');
  await chart.press('Enter');
  const keyboardZoom = { from: Date.parse(fixture[5][0]), to: Date.parse(fixture[6][0]) + 1 };
  await page.waitForURL(address + '/' + selectionPath({ kind: 'custom', bounds: keyboardZoom }));
  await chart.waitFor();

  await page.goto(mayPath);
  await chart.waitFor();
  const firstBand = await bands.first().getAttribute('d');
  const [start, end] = [...firstBand.matchAll(/[ML](\d+\.\d+),/g)].map(match => Number(match[1]));
  const narrow = await chart.boundingBox();
  await page.mouse.move(narrow.x + start - 2, narrow.y + 85);
  await page.mouse.down();
  await page.mouse.move(narrow.x + end + 2, narrow.y + 85, { steps: 6 });
  await page.mouse.up();
  await page.waitForURL(url => url.pathname.includes('/custom/') && url.href !== mayPath);
  await chart.waitFor();

  const earlierCoverage = page.waitForRequest(request => request.url().endsWith('/rpc/historyRead') &&
    request.postDataJSON().from === Date.parse(fixture[0][0]));
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await page.waitForURL(address + '/All');
  const expanded = (await earlierCoverage).postDataJSON();
  await chart.waitFor();
  assert.equal(expanded.to, may.from - (may.to - may.from), 'An expansion reads only the missing earlier coverage');

  const sparse = customDates('2026-04-29', '2026-04-29');
  await page.goto(address + '/' + selectionPath({ kind: 'custom', bounds: sparse }));
  await page.getByText('No plottable observations for the selected folders in this range.').waitFor();

  const empty = customDates('2026-06-02', '2026-06-02');
  await page.goto(address + '/' + selectionPath({ kind: 'custom', bounds: empty }));
  await page.getByText('No folder observations in this range.').waitFor();
  assert.equal(await chart.count(), 0);
  const asOf = Date.parse('2026-05-31T20:00:00Z');
  const trashRows = [
    ['2026-04-15T17:00:00Z', null], ['2026-04-29T17:00:00Z', 4],
    ['2026-05-03T18:00:00Z', 6], ['2026-05-17T18:00:00Z', 8], ['2026-05-31T18:00:00Z', null],
  ].map(([at, lowerBound], index) => ({
    capturedAt: Date.parse(at),
    counts: { Inbox: 52, Archive: 30, Paperwork: 5, Feed: 4, Screener: 2, Trash: index === 4 ? 42 : null },
    ...(lowerBound === null ? {} : { trashReconstruction: { asOf, lowerBound } }),
  }));
  await page.route('**/api/v1/plugins/inbox-zero/rpc/historySources', route => route.fulfill({ json: {
    ok: true, result: [{ id: 'fastmail:u12345678', first: trashRows[0].capturedAt, last: trashRows.at(-1).capturedAt, trashAsOf: asOf }],
  } }));
  await page.route('**/api/v1/plugins/inbox-zero/rpc/historyRead', route => {
    const { from, to } = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true, result: {
      samples: trashRows.filter(row => row.capturedAt >= from && row.capturedAt < to), truncated: false,
    } } });
  });
  await page.setViewportSize({ width: 1380, height: 1080 });
  await page.goto(mayPath);
  const trash = folder('Trash');
  async function assertTrashAtBottom() {
    const bottom = Number(await chart.locator('.iz-history-grid').first().getAttribute('y1'));
    assert.equal(await chart.locator('text.iz-history-axis').first().textContent(), '0');
    for (const band of [bands.nth(0), bands.nth(1)]) {
      assert.equal(await band.getAttribute('fill'), 'var(--iz-series-trash)');
      const lowerEdge = await band.evaluate(path => {
        const { y, height } = path.getBBox();
        return y + height;
      });
      assert.ok(Math.abs(lowerEdge - bottom) < 0.1, 'Both kinds of Trash observation meet the zero baseline');
    }
  }
  await trash.getByText('42', { exact: true }).waitFor();
  await assertTrashAtBottom();
  await trash.click();
  await page.getByText(/^Axis starts at \d+ messages$/).waitFor();
  await trash.click();
  await assertTrashAtBottom();
  await delta('Trash').getByText('— vs prior').waitFor();
  assert.equal(await trash.getByText('Lower bound', { exact: true }).count(), 0);
  assert.equal(await chart.locator('.iz-history-band[data-provenance="lower-bound"]').count(), 1);
  assert.equal(await chart.locator('path[stroke-dasharray="3 2"]').count(), 1);
  await chart.press('ArrowLeft');
  await trash.getByText('8', { exact: true }).waitFor();
  await trash.getByText('Lower bound', { exact: true }).waitFor();
  await page.locator('.iz-history-time').getByText(/Trash lower bound · survivors verified 2026-05-31 13:00:00 UTC−07:00/).waitFor();
  await page.screenshot({ path: join(artifacts, 'trash-balance-desktop.png') });

  await page.setViewportSize({ width: 390, height: 1080 });
  await page.mouse.move(0, 0);
  await page.goto(address + '/All');
  await trash.getByText('42', { exact: true }).waitFor();
  await assertTrashAtBottom();
  await page.locator('.iz-history-time').getByText(/^Latest/).waitFor();
  await trash.focus();
  await page.keyboard.press('Tab');
  await chart.and(page.locator(':focus-visible')).waitFor();
  await page.keyboard.press('ArrowLeft');
  await trash.getByText('8', { exact: true }).waitFor();
  await trash.getByText('Lower bound', { exact: true }).waitFor();
  assert.ok(await page.locator('.iz-history').evaluate(main => main.scrollWidth <= main.clientWidth + 1));
  await page.screenshot({ path: join(artifacts, 'trash-balance-narrow.png') });
  for (let i = 0; i < 3; i++) await chart.press('ArrowLeft');
  await trash.getByText('Count unavailable').waitFor({ state: 'attached' });
  assert.equal(await trash.getByText('Lower bound', { exact: true }).count(), 0);
  await chart.press('Escape');
  await trash.getByText('42', { exact: true }).waitFor();
  console.log('Rendered synthetic Mail flow at desktop and narrow widths. Screenshots: ' + artifacts);
}
