import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const work = 'Areas/Work.md';
const learning = 'Areas/Learning.md';
const day = 24 * 60 * 60 * 1000;

/** The notes the flow review counts, written into the synthetic vault before GTD's first start imports it. */
export async function writeFlowNotes({ vault, project }) {
  await writeFile(join(vault, work), '# Work\n');
  await writeFile(join(vault, learning), '# Learning\n\n## Standard\n\nPractice weekly.\n\n## TODO\n\n- [ ] Find materials\n');
  await writeFile(join(vault, project), `---\nid: project-${randomUUID()}\narea: ["${learning}", "${work}"]\n---\n\n## TODO\n\n- [/] Cut wood\n- [x] Order tools\n`);
}

/** After the import, a start of GTD records the day's sample from GTD's copy with no view open; a reload keeps it. */
export async function checkFlowStartup({ cli, root }) {
  const read = async (method, query) => {
    const input = join(root, 'gtd-flow-query.json');
    await writeFile(input, JSON.stringify(query));
    const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'gtd', method, '--input-file', input, '--json'));
    return result.result ?? result;
  };
  const areas = JSON.parse(await cli('gtd', 'areas', '--json')).areas;
  assert.ok(areas.some(area => area.title === 'Work'), 'GTD imported the Work Area');
  await cli('plugin', 'reload', 'gtd', '--json');
  let data;
  for (let i = 0; i < 30; i++) {
    data = await read('readFlow', { dataset: 'actions' });
    if (data.samples.length) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(data.state, 'observed', `Startup collects with the view closed.
${await cli('plugin', 'logs', 'gtd', '-n', '12')}`);
  assert.equal(data.samples.length, 1);
  assert.deepEqual(data.samples[0].counts, { todo: 1, in_progress: 1, done: 1 });
  assert.deepEqual((await read('readFlow', { dataset: 'actions', areaId: work })).samples[0].counts, { todo: 0, in_progress: 1, done: 1 });
  await cli('plugin', 'reload', 'gtd', '--json');
  assert.deepEqual((await read('readFlow', { dataset: 'actions' })).samples, data.samples, 'A reload preserves the original sample');
}

export async function renderedFlow({ page, base, width, artifacts }) {
  const capture = (state) => page.screenshot({ path: join(artifacts, `flow-${state}-${width}.png`) });
  const history = page.getByRole('region', { name: 'GTD history' });
  const show = history.getByLabel('Show', { exact: true });
  const area = history.getByLabel('Area', { exact: true });
  const range = history.getByLabel('Time range', { exact: true });
  const refresh = history.getByRole('button', { name: 'Refresh' });
  const chart = history.getByRole('img', { name: /^Stacked / });
  const rpc = '**/api/v1/plugins/gtd/rpc/readFlow';
  const keyboard = async (element, keys) => {
    await page.keyboard.press('Tab');
    await element.focus();
    assert.equal(await element.evaluate(el => getComputedStyle(el).outlineStyle), 'solid');
    await page.keyboard.press(keys);
  };
  // Navigate via the GTD tab to check discoverability and normal app routing.
  await page.route('**/api/v1/plugins/gtd/rpc/browseInventory', route => route.fulfill({ json: { ok: true, result: {
    projects: { projects: [], source: { id: 'sample' }, complete: true },
    areas: { areas: [], complete: true },
  } } }));
  await page.goto(base + '/plugins/gtd/areas');
  const tab = page.getByRole('navigation', { name: 'GTD views' }).getByRole('link', { name: 'History' });
  await keyboard(tab, 'Enter');
  await page.waitForURL('**/plugins/gtd/history');
  await history.getByRole('heading', { name: 'Cumulative flow' }).waitFor();
  await history.getByText(/One verified observation/).waitFor();
  await history.getByRole('option', { name: 'Work' }).waitFor({ state: 'attached' });
  await chart.waitFor();
  const plot = await chart.locator('svg').boundingBox();
  assert.ok(plot && plot.width > 220 && plot.height >= 144, 'The chart fills the plot area');
  await capture('first');
  await keyboard(area, 'End');
  await page.waitForFunction(id => document.querySelector('.gtd-flow-filters > div:nth-child(2) select')?.value === id, work);
  await history.locator('.gtd-flow-legend [data-flow-status=todo] dd').getByText('0', { exact: true }).waitFor();
  await keyboard(show, 'End');
  await chart.and(history.getByRole('img', { name: /^Stacked projects/ })).waitFor();
  await history.locator('.gtd-flow-legend [data-flow-status=active] dd').getByText('1', { exact: true }).waitFor();
  await history.getByText('Exact counts by observation').focus();
  await page.keyboard.press('Enter');
  await history.getByRole('table').getByRole('columnheader', { name: 'Someday' }).waitFor();
  await keyboard(range, 'End');
  assert.equal(await range.inputValue(), '365');

  const asOf = Date.parse('2026-12-06T18:00:00Z');
  const observedScope = await page.evaluate(async () => {
    const response = await fetch('/api/v1/plugins/gtd/rpc/readFlow', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    return (await response.json()).result?.scope;
  });
  assert.equal(typeof observedScope, 'string');
  const calls = [];
  let mode = 'series', release;
  await page.route(rpc, async route => {
    calls.push(route.request().postDataJSON());
    if (mode === 'series') await new Promise(resolve => { release = resolve; });
    if (mode === 'error') return route.abort();
    const samples = mode === 'series' ? [6, 5, 2, 1, 0].map((age, index) => ({
      capturedAt: asOf - age * day,
      counts: { active: 4 + index, deferred: 5 - index, someday: 3 + index, done: 12 + 2 * index },
    })) : mode === 'zero' ? [{ capturedAt: asOf, counts: { active: 0, deferred: 0, someday: 0, done: 0 } }] : [];
    return route.fulfill({ json: { ok: true, result: {
      state: mode === 'unconfigured' ? 'unconfigured' : mode === 'none' ? 'awaiting' : mode === 'unavailable' ? 'unavailable' : 'observed',
      scope: mode === 'unconfigured' ? null : observedScope,
      lastAttemptAt: ['none', 'unconfigured'].includes(mode) ? null : asOf, asOf, samples,
    } } });
  });
  await refresh.click();
  await history.getByText('Loading history…').waitFor();
  await capture('loading');
  await page.waitForFunction(() => document.querySelector('.gtd-flow-filters select')?.value === 'projects');
  for (let i = 0; i < 20 && !release; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(typeof release, 'function');
  release();
  await chart.waitFor();
  assert.deepEqual(calls.at(-1), { dataset: 'projects', areaId: work, days: 365 });
  assert.equal(await chart.locator('polygon').count(), 8, 'Two runs of observations are drawn as separate stacks');
  assert.equal(await history.evaluate(el => el.scrollWidth > el.clientWidth), false);
  await history.getByText('Exact counts by observation').click();
  await history.getByRole('table').getByRole('cell', { name: '20', exact: true }).waitFor();
  await capture('series');
  for (const [state, message] of [
    ['empty', /No verified observations/],
    ['unconfigured', /Choose an Obsidian vault/],
    ['none', /Waiting for the first verified observation/],
    ['zero', /Zero projects in the verified observations/],
    ['unavailable', /latest collection could not verify counts/],
    ['error', /History is unavailable/],
  ]) {
    mode = state;
    await refresh.click();
    await history.getByText(message).waitFor();
    await capture(state);
  }
  console.log(`Cumulative flow ${width}px: real startup sample, filters, exact counts, keyboard focus, gaps and loading, empty and unavailable states`);
}
