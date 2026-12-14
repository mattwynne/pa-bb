import assert from 'node:assert/strict';
import { join } from 'node:path';
import { flowRpc } from '../flow-contract.ts';

const flowUrl = '**/api/v1/plugins/inbox-zero/rpc/flowRead';
const summaryFixture = arrivalsPerDay => flowRpc.flowRead.output.parse({
  selectedDays: 31,
  arrivals: { count: 3950, coveredDays: 20.75, perDay: arrivalsPerDay }, arrivalStatus: 'partial',
  completed: {
    count: 2412, perDay: 106.1, coveredDays: 22.73, archived: 1431, trashed: 844, unattributed: 137,
    observed: 1423, observedExact: 1211, observedDays: 18.4, reconstructed: 989, reconstructedDays: 4.33, history: [],
  },
  archive: null, observedEntries: 0, observedDays: 0, survivingEntries: 0, survivingDays: 0,
  cycle: { paired: 987, exact: 701, backfilled: 145, lowerMs: 105_000_000, upperMs: 125_000_000 },
  bins: [],
});

export async function renderedHistoryLoading({ browser, base, artifacts }) {
  for (const size of ['desktop', 'phone']) {
    const phone = size === 'phone';
    const context = await browser.newContext(phone
      ? { viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true }
      : { viewport: { width: 1280, height: 960 } });
    const sourceGate = Promise.withResolvers();
    let metricsGate = Promise.withResolvers();
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.clock.install({ time: new Date('2026-06-01T02:00:00Z') });
      await page.route('**/api/v1/plugins/inbox-zero/rpc/historySources', async route => {
        await sourceGate.promise;
        await route.continue();
      });
      await page.route(flowUrl, async route => {
        const value = await metricsGate.promise;
        if (value === null) { await route.abort(); return; }
        const response = await route.fetch();
        const original = await response.json();
        assert.ok(response.ok() && original.ok);
        await route.fulfill({ response, json: { ...original, result: summaryFixture(value) } });
      });

      const address = base + '/plugins/inbox-zero/history/';
      const cards = page.locator('.iz-flow-metrics');
      const waiting = page.locator('.iz-flow-metrics[aria-busy=true]');
      const chart = page.getByRole('group', { name: 'Stacked folder history' });
      const geometry = () => page.locator('.iz-flow-metric, .iz-history-chart').evaluateAll(nodes => {
        const panel = document.querySelector('.iz-history');
        const top = panel.getBoundingClientRect().top;
        return nodes.map(node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return [x, y - top + panel.scrollTop, width, height];
        });
      });
      const checkGeometry = (actual, expected) => {
        assert.equal(actual.length, expected.length);
        for (const [index, box] of actual.entries()) {
          assert.ok(box.every((value, axis) => Math.abs(value - expected[index][axis]) < 1),
            `Mail flow geometry changed on ${size}: ${JSON.stringify({ before: expected[index], after: box })}`);
        }
      };
      const figure = value => cards.getByText(String(value), { exact: true });

      await page.goto(address + 'All');
      await waiting.waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await waiting.locator('strong').count(), 0);
      const firstPaint = await geometry();
      assert.equal(firstPaint.length, 3);
      assert.equal(Math.abs(firstPaint[0][1] - firstPaint[1][1]) < 1, !phone, 'The loading cards follow the responsive layout');

      sourceGate.resolve();
      await chart.waitFor();
      await waiting.waitFor();
      await waiting.locator('.iz-flow-blank').first().waitFor();
      await page.getByRole('status').filter({ hasText: 'Loading summary metrics…' }).waitFor();
      const delayed = await geometry();
      await page.screenshot({ path: join(artifacts, `mail-flow-${size}-loading.png`) });
      metricsGate.resolve(191.2);
      await figure(191.2).waitFor();
      await cards.getByText('Partial estimate', { exact: true }).waitFor();
      assert.equal(await waiting.count(), 0);
      assert.equal(await page.getByText('Loading summary metrics…', { exact: true }).count(), 0);
      checkGeometry(await geometry(), delayed);
      await page.screenshot({ path: join(artifacts, `mail-flow-${size}-loaded.png`) });
      const breakdown = page.getByText(/1,431 Archive · 844 Trash/);
      assert.equal(await breakdown.isVisible(), false);
      const details = page.getByText('Range and measurement details', { exact: true });
      await details.press('Enter');
      await breakdown.waitFor();
      await details.press('Enter');

      metricsGate = Promise.withResolvers();
      await page.getByRole('button', { name: '24h', exact: true }).click();
      await page.waitForURL(address + '24h');
      await waiting.waitFor();
      await chart.waitFor();
      assert.equal(await figure(191.2).count(), 0, 'Figures from the previous range are hidden');
      const switched = await geometry();
      metricsGate.resolve(192.2);
      await figure(192.2).waitFor();
      checkGeometry(await geometry(), switched);

      metricsGate = Promise.withResolvers();
      const refresh = page.waitForRequest(flowUrl);
      await page.clock.fastForward(60_000);
      await refresh;
      await figure(192.2).waitFor();
      assert.equal(await waiting.count(), 0);
      checkGeometry(await geometry(), switched);
      metricsGate.resolve(null);
      await page.getByRole('alert').filter({ hasText: 'Could not load summary metrics.' }).waitFor();
      await figure(192.2).waitFor();

      metricsGate = Promise.withResolvers();
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      metricsGate.resolve(193.2);
      await figure(193.2).waitFor();
      assert.equal(await page.getByText('Could not load summary metrics.').count(), 0);
      checkGeometry(await geometry(), switched);
    } finally {
      sourceGate.resolve();
      metricsGate.resolve(null);
      await context.close();
    }
  }
  console.log('Mail flow loading geometry passed from first paint through range switches and poll refreshes on phone and desktop.');
}
