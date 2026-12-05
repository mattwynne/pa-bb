import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { customDates, selectionPath } from '../flow-range.ts';

async function swipe(session, start, end) {
  const dispatch = (type, touchPoints) => session.send('Input.dispatchTouchEvent', { type, touchPoints });
  await dispatch('touchStart', [start]);
  for (let step = 1; step <= 12; step++) {
    await delay(20);
    await dispatch('touchMove', [{
      x: start.x + (end.x - start.x) * step / 12,
      y: start.y + (end.y - start.y) * step / 12,
    }]);
  }
  await dispatch('touchEnd', []);
}

export async function renderedHistoryTouch({ browser, base, artifacts }) {
  const context = await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const cdp = await context.newCDPSession(page);
    const path = selectionPath({ kind: 'custom', bounds: customDates('2026-05-01', '2026-05-31') });
    const address = base + '/plugins/inbox-zero/history/' + path;
    await page.goto(address);
    const chart = page.getByRole('group', { name: 'Stacked folder history' });
    await chart.waitFor();
    await page.locator('.iz-flow-metrics').waitFor();
    const main = page.locator('.iz-history');
    const shell = page.getByTestId('plugin-panel-body');
    await page.getByText('Range and measurement details', { exact: true }).click();
    assert.ok(await main.evaluate(node => getComputedStyle(node).overflowY === 'auto' &&
      node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth + 1));
    const shellBox = await shell.boundingBox();
    const card = page.locator('.iz-flow-metric').first();
    await card.scrollIntoViewIfNeeded();
    const beforeCard = await main.evaluate(node => node.scrollTop);
    const cardBox = await card.boundingBox();
    const cardStart = { x: cardBox.x + 32, y: cardBox.y + cardBox.height / 2 };
    await swipe(cdp, cardStart, { x: cardStart.x, y: shellBox.y + 28 });
    await page.waitForFunction(start => document.querySelector('.iz-history').scrollTop > start + 30, beforeCard);
    await delay(200);
    assert.equal(await shell.evaluate(node => node.scrollTop), 0, 'The plugin panel scrolls inside the shell');

    await chart.scrollIntoViewIfNeeded();
    const beforeChart = await main.evaluate(node => node.scrollTop);
    await chart.evaluate(node => node.addEventListener('pointercancel', event => {
      node.dataset.cancelled = event.pointerType;
    }, { once: true }));
    const chartBox = await chart.boundingBox();
    const chartStart = { x: chartBox.x + 85, y: chartBox.y + 65 };
    assert.ok(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.iz-history-chart')), chartStart));
    await swipe(cdp, chartStart, { x: chartStart.x + 13, y: chartStart.y - 145 });
    await page.waitForFunction(start => document.querySelector('.iz-history').scrollTop > start + 30, beforeChart);
    assert.equal(await chart.getAttribute('data-cancelled'), 'touch', 'The browser takes over the vertical pan from the chart');
    const unpin = page.getByRole('button', { name: 'Unpin', exact: true });
    assert.equal(await unpin.count(), 0);
    assert.equal(page.url(), address);

    await delay(200);
    await page.screenshot({ path: join(artifacts, 'mail-flow-phone-scrolled.png') });
    const plot = await chart.boundingBox();
    await page.touchscreen.tap(plot.x + 130, plot.y + 100);
    await unpin.waitFor();
    const dragPlot = await chart.boundingBox();
    const band = await chart.locator('.iz-history-band').first().getAttribute('d');
    const [start, , end] = [...band.matchAll(/[ML](\d+\.\d+),/g)].map(match => Number(match[1]));
    await swipe(cdp, { x: dragPlot.x + start - 2, y: dragPlot.y + 100 }, { x: dragPlot.x + end + 2, y: dragPlot.y + 100 });
    await page.waitForURL(url => url.pathname.includes('/custom/') && url.href !== address);
    await chart.waitFor();
    console.log('Phone Chromium fixture passed vertical swipes on the metrics and chart, tap to pin, and horizontal touch zoom.');
  } finally {
    await context.close();
  }
}
