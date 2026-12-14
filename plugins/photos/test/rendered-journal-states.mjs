import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import sharp from 'sharp';

const base = process.env.BB_REVIEW_BASE;
if (!base || new URL(base).hostname !== '127.0.0.1') throw new Error('Set BB_REVIEW_BASE to a disposable loopback BB.');
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? '/tmp/pa-photos-journal-states';
await mkdir(artifacts, { recursive: true });
const thumbnail = await sharp({ create: { width: 120, height: 120, channels: 3, background: '#508e95' } }).png().toBuffer();
const browser = await chromium.launch({ executablePath: process.env.BB_REVIEW_CHROME, headless: true });
const libraries = [
  { id: 'personal', name: 'Personal library', kind: 'personal' },
  { id: 'shared', name: 'Shared library', kind: 'shared' },
];
const albums = [
  { id: 'smart:all', name: 'All photos album', kind: 'smart', parent: null, count: 36 },
  { id: 'empty', name: 'Empty album', kind: 'album', parent: null, count: 0 },
  { id: 'folder', name: 'Empty folder', kind: 'folder', parent: null, count: null },
];
const app = i => ({ id: 'app-' + i, name: 'Sample app ' + i, count: i === 1 ? 0 : 2 });
const asset = i => ({ id: 'image-' + i, created: i < 18 ? '2026-12-01T12:00:00Z' : '2026-11-01T12:00:00Z', added: null,
  width: 120, height: 120, kind: 'photo', filename: null, favorite: false, duration: null,
  versions: { thumb: { width: 120, height: 120, bytes: thumbnail.length, type: 'image/png' } } });
const filtersOnly = process.env.BB_REVIEW_FILTERS_ONLY === '1';
const trial = process.env.BB_REVIEW_FILTER_TRIAL === '1';

try {
  for (const width of [1280, 360]) {
    const touch = width === 360;
    const context = await browser.newContext({ viewport: { width, height: touch ? 760 : 900 },
      hasTouch: touch, isMobile: touch, colorScheme: touch ? 'dark' : 'light', reducedMotion: 'reduce' });
    await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await context.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (name, ...args) {
        return /^webgl/.test(name) ? null : original.call(this, name, ...args);
      };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [], saves = [], appReads = [], scopes = [];
    page.on('pageerror', error => errors.push(error.message));
    let current = 'personal';
    let selected = 'personal', libraryGate;
    let coverage = 'partial', indexState = 'ready', indexError = null, indexed = 36, total = 36;
    let indexUpdatedAt = '2026-12-12T00:00:00Z', runApps = 1, albumMode, assetMode;
    const tickets = new Map();
    let expiredTicket;
    const thumbnailAttempts = new Map();
    let libraryFailure = false;
    await page.route('**/api/v1/plugins/photos/rpc/**', async route => {
      const method = new URL(route.request().url()).pathname.split('/').at(-1);
      const body = route.request().postDataJSON(), input = body?.input ?? body;
      let result;
      if (method === 'status') result = { apple: 'shared', grain: null, group: null, grainSignIn: { state: 'signed_out' } };
      else if (method === 'photoLibraries') result = libraryFailure
        ? { ok: false, error: 'Synthetic libraries unavailable.' } : { ok: true, selected, libraries };
      else if (method === 'saveJournalLibrary') {
        saves.push(input);
        if (libraryGate) await libraryGate.promise;
        current = input.library; result = { ok: true };
      } else if (method === 'photoIndexStatus') result = { ok: true, state: indexState, indexed, total,
        updatedAt: indexUpdatedAt, error: indexError, savedFromSupported: current === 'personal' };
      else if (method === 'photoSavedFrom') {
        appReads.push(input.offset);
        const apps = input.offset ? [app(101)] : Array.from({ length: runApps }, (_, i) => app(i + 1));
        result = { ok: true, apps, more: !input.offset, revision: appReads.length, pending: coverage === 'partial' ? 4 : 0,
          complete: coverage === 'complete', failed: coverage === 'error' };
      } else if (method === 'photoAlbums') result = albumMode === 'failed'
        ? { ok: false, error: 'Synthetic albums unavailable.' } : { ok: true, albums };
      else if (method === 'photoMonths') result = { ok: true, months: input.savedFrom || input.album === 'empty' || !indexed ? [] : [
        { month: '2026-12', offset: 0, count: 18 }, { month: '2026-11', offset: 18, count: 18 },
      ] };
      else if (method === 'photoAssets') {
        scopes.push(input);
        const count = input.album === 'empty' || input.savedFrom === 'app-1' ? 0 : Math.min(indexed, input.savedFrom ? 2 : 36);
        result = assetMode === 'failed' ? { ok: false, error: 'Synthetic grid unavailable.' }
          : { ok: true, total: count, assets: Array.from({ length: Math.max(0, count - input.offset) }, (_, i) => asset(input.offset + i)) };
      } else if (method === 'photoVersionTickets') {
        assert.equal(input.version, 'thumb');
        result = { ok: true, tickets: Object.fromEntries(input.ids.map(id => {
          const ticket = randomUUID();
          tickets.set(ticket, id);
          return [id, ticket];
        })) };
      } else throw new Error('Unexpected Photos RPC ' + method);
      await route.fulfill({ json: { ok: true, result } });
    });
    await page.route('**/api/v1/plugins/icloud/http/photo-version?*', route => {
      const ticket = new URL(route.request().url()).searchParams.get('ticket');
      const id = tickets.get(ticket);
      assert.ok(id);
      const attempts = [...(thumbnailAttempts.get(id) ?? []), ticket];
      thumbnailAttempts.set(id, attempts);
      if (id === 'image-0' && !expiredTicket) {
        expiredTicket = { id, ticket };
        return route.fulfill({ status: 404 });
      }
      return route.fulfill({ body: thumbnail, contentType: 'image/png' });
    });
    const journal = page.locator('.pa-journal');
    const filters = journal.getByRole('button', { name: 'Filters', exact: true });
    const panel = page.getByRole('group', { name: 'Journal filters' });
    const select = (name) => panel.getByRole(trial ? 'radio' : 'button', { name, exact: true });
    const focus = () => page.evaluate(() => {
      const el = document.activeElement;
      return el.getAttribute('aria-label') ?? el.textContent.trim().slice(0, 100);
    });
    const shot = name => page.screenshot({ path: artifacts + '/' + name + '-' + width + '.png', animations: 'disabled' });
    const start = async () => {
      await page.goto(base + '/plugins/photos/journal', { waitUntil: 'domcontentloaded' });
      await journal.getByRole('heading', { name: 'All Photos', exact: true }).waitFor();
    };
    const openSmart = async () => {
      await journal.getByRole('button', { name: 'Albums', exact: true }).click();
      await journal.getByRole('button', { name: /^All photos album/ }).click();
      await journal.getByRole('heading', { name: 'All photos album', exact: true }).waitFor();
    };

    await start();
    const month = journal.getByRole('combobox', { name: 'Jump to month' });
    await month.waitFor();
    await page.waitForFunction(() => document.querySelector('button[data-photo-index="0"] img')?.naturalWidth > 0)
      .catch(async error => {
        const tile = await journal.locator('button[data-photo-index="0"]').getAttribute('class').catch(() => 'missing tile');
        throw new Error(`Thumbnail ticket did not recover (${tile}, ${thumbnailAttempts.get('image-0')?.length ?? 0} attempts)`, { cause: error });
      });
    assert.ok(expiredTicket, 'the fixture exercised an expired thumbnail ticket');
    assert.ok(thumbnailAttempts.get(expiredTicket.id).some(ticket => ticket !== expiredTicket.ticket),
      'the queue should obtain a new ticket for the same photo');
    libraryGate = Promise.withResolvers();
    await filters.press('Enter');
    await select('Shared library').click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Filters"]')?.getAttribute('aria-disabled') === 'true'
      || document.querySelector('[aria-label="Filters"]')?.disabled === true);
    await filters.press('Enter');
    assert.deepEqual(saves, [{ library: 'shared' }]);
    assert.equal(await filters.getAttribute('aria-expanded'), 'false');
    libraryGate.resolve();
    await journal.getByText(/items · Shared library/).waitFor();
    libraryGate = undefined;
    await filters.press('Enter');
    await select('Personal library').click();
    await journal.getByText(/items · Personal library/).waitFor();

    await filters.press('Enter');
    await panel.waitFor();
    await panel.getByText(/Checking app history/).waitFor();
    await shot('filters-coverage');
    const openingFocus = await focus();
    await panel.getByRole('button', { name: 'More apps' }).focus();
    await page.keyboard.press('Tab');
    const tabExit = { open: await panel.isVisible(), focus: await focus() };
    if (!trial) assert.deepEqual(tabExit, { open: false, focus: 'View photo' });
    if (await panel.isVisible()) await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });

    await openSmart();
    await filters.press('Enter');
    await panel.waitFor();
    await select('Sample app 1').focus();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    const escapeInAlbum = { focus: await focus(), album: await journal.getByRole('heading', { name: 'All photos album', exact: true }).isVisible() };
    assert.deepEqual(escapeInAlbum, { focus: 'Filters', album: true });
    await page.keyboard.press('Escape');
    await journal.getByRole('heading', { name: 'Albums', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await journal.getByRole('heading', { name: 'All Photos', exact: true }).waitFor();

    runApps = 35;
    const arrival = page.waitForResponse(response => response.url().endsWith('/photoSavedFrom'));
    if (touch) await filters.tap(); else await filters.click();
    await arrival;
    const last = panel.getByRole('button', { name: 'More apps' });
    await last.waitFor();
    await select('Sample app 35').waitFor({ state: 'attached' });
    const scroll = page.locator('.pa-journal__filters[role="group"]').filter({ visible: true });
    const beforeScroll = await scroll.evaluate(el => ({ viewport: el.getBoundingClientRect().toJSON(), height: el.clientHeight, content: el.scrollHeight }));
    assert.ok(beforeScroll.content > beforeScroll.height);
    assert.ok(beforeScroll.viewport.left >= 0 && beforeScroll.viewport.right <= width);
    if (touch) {
      const cdp = await context.newCDPSession(page);
      const { left, width, top, bottom } = beforeScroll.viewport;
      const x = Math.round(left + width / 2);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: Math.round(bottom - 60) }] });
      for (let step = 1; step <= 6; step++) {
        const y = Math.round(bottom - 60 - step * (bottom - top - 110) / 6);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
      assert.ok(await scroll.evaluate(el => el.scrollTop) > 0, 'touch scroll should move the filter list');
    }
    await last.scrollIntoViewIfNeeded();
    if (touch) await last.tap(); else await last.click();
    await select('Sample app 101').waitFor();
    assert.ok(appReads.includes(100));
    await shot('filters-more-apps');
    if (touch) await select('Sample app 101').tap(); else await select('Sample app 101').click();
    await journal.getByText(/Saved from Sample app 101/).waitFor();
    await journal.locator('button[data-photo-index="0"]').waitFor();
    assert.ok(scopes.some(scope => scope.savedFrom === 'app-101'));
    console.log(JSON.stringify({ width, openingFocus, tabExit, escapeInAlbum, overflow: beforeScroll }));
    assert.deepEqual(errors, []);

    if (!filtersOnly) {
      const emptyLibrary = journal.getByText('There are no photos in this library yet.', { exact: true });
      const emptyAlbum = journal.getByText('There are no photos in this album yet.', { exact: true });
      const emptyApp = journal.getByText('No items saved from this app.', { exact: true });
      const openAlbums = () => journal.getByRole('button', { name: 'Albums', exact: true }).click();

      await filters.click();
      await select('Sample app 1').click();
      await journal.getByText(/Saved from Sample app 1$/).waitFor();
      assert.equal(await emptyApp.count(), 0);
      assert.equal(await journal.getByText(/0 items/).count(), 0);
      await journal.getByRole('status').getByText(/Checking app history/).waitFor();
      await shot('partial-saved-from');
      coverage = 'complete';
      await filters.click();
      await emptyApp.waitFor();
      await filters.press('Escape');

      indexed = 0; total = 0; indexState = 'indexing'; indexUpdatedAt = null;
      await start();
      await journal.getByRole('progressbar').waitFor();
      assert.equal(await emptyLibrary.count(), 0);
      await shot('initial-index');
      indexState = 'error'; indexError = 'Synthetic index unavailable.';
      await journal.getByRole('alert').getByText('Couldn’t open your photos.').waitFor();
      assert.equal(await emptyLibrary.count(), 0);
      await shot('interrupted-index');
      indexState = 'ready'; indexError = null; indexUpdatedAt = '2026-12-12T00:00:00Z';
      await journal.getByRole('button', { name: 'Try again' }).click();
      await emptyLibrary.waitFor();
      await shot('empty-library');

      indexState = 'error'; indexError = 'Synthetic index unavailable.';
      await start();
      await journal.getByRole('status').getByText('Couldn’t check for new photos.').waitFor();
      assert.equal(await emptyLibrary.count(), 0);
      await shot('failed-refresh-empty-snapshot');

      indexState = 'ready'; indexError = null; indexed = total = 36;
      await start();
      assetMode = 'failed';
      await openAlbums();
      await journal.getByRole('button', { name: /^Empty album/ }).click();
      await journal.getByRole('alert').getByText('Synthetic grid unavailable.').waitFor();
      assert.equal(await emptyAlbum.count(), 0);
      await shot('album-grid-error');
      assetMode = undefined;
      await journal.getByRole('button', { name: 'Try again' }).click();
      await emptyAlbum.waitFor();
      await shot('empty-album');
      await page.keyboard.press('Escape');
      await journal.getByRole('button', { name: /^Empty folder/ }).click();
      await journal.getByText('No albums here.', { exact: true }).waitFor();
      await shot('empty-folder');

      albumMode = 'failed';
      await start();
      await openAlbums();
      await journal.getByRole('alert').getByText('Synthetic albums unavailable.').waitFor();
      assert.equal(await journal.getByText('No albums here.', { exact: true }).count(), 0);
      albumMode = undefined;
      await journal.getByRole('button', { name: 'Try again' }).click();
      await journal.getByRole('button', { name: /^Empty folder/ }).waitFor();

      await start();
      await month.selectOption('1');
      await journal.getByRole('heading', { name: 'November 2026' }).waitFor();
      assert.equal(await journal.evaluate(el => el.scrollWidth > el.clientWidth), false);
      if (!touch) {
        // Constrain the plugin's host panel without triggering the viewport's
        // compact mode. BB still owns all chrome around the fixture.
        await journal.evaluate(el => { el.style.width = '360px'; });
        await filters.click();
        await panel.waitFor();
        const dimensions = await panel.evaluate(el => {
          const bounds = el.getBoundingClientRect();
          const journal = el.closest('.pa-journal').getBoundingClientRect();
          return { width: journal.width, leftGap: bounds.left - journal.left, rightGap: journal.right - bounds.right };
        });
        assert.equal(dimensions.width, 360);
        assert.ok(dimensions.leftGap >= 0 && dimensions.rightGap >= 0, JSON.stringify(dimensions));
        await shot('filters-constrained-panel');
      }
      libraryFailure = true;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await journal.getByRole('alert').getByText('Synthetic libraries unavailable.').waitFor();
      await shot('libraries-unavailable');
      libraryFailure = false; selected = null;
      await journal.getByRole('button', { name: 'Try again' }).click();
      await journal.getByText('No photo library was found in iCloud.', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      console.log(`Journal grid and album states at ${width}px passed`);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
