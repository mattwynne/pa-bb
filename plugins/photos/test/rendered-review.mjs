import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const base = process.env.BB_REVIEW_BASE;
if (!base) throw new Error('Set BB_REVIEW_BASE to a running BB with Photos installed.');
const signInOnly = process.env.BB_REVIEW_SIGN_IN_ONLY === '1';
const receiptsOnly = process.env.BB_REVIEW_RECEIPTS_ONLY === '1';
const libraryOnly = process.env.BB_REVIEW_LIBRARY_ONLY === '1';
const locationOnly = process.env.BB_REVIEW_LOCATION_ONLY === '1';
const sharingOnly = signInOnly || locationOnly || process.env.BB_REVIEW_SHARING_ONLY === '1';
const signedOut = { state: 'signed_out' };
const signedIn = { state: 'signed_in', handle: 'person.example.test' };
const fixtures = {
  accountDid: 'did:plc:abcdefghijklmnopqrstuvwx',
  destinations: [
    { kind: 'profile', id: 'profile', name: 'My public profile', visibility: 'public', unavailable: null },
    { kind: 'group', id: 'did:web:picnic.example.test', handle: 'picnic.example.test', name: 'The picnic club',
      visibility: 'members', unavailable: null },
    { kind: 'group', id: 'did:web:field.example.test', handle: 'field.example.test', name: 'Field notes',
      visibility: 'members', unavailable: null },
    { kind: 'group', id: 'did:web:long.example.test', handle: 'long.example.test',
      name: 'The Very Long Name for the Neighborhood Photography and Weekend Walks Group',
      visibility: 'members', unavailable: null },
    { kind: 'group', id: 'did:web:film.example.test', handle: 'film.example.test', name: 'Film collective',
      visibility: 'members', unavailable: 'spaces' },
    { kind: 'group', id: 'did:web:archive.example.test', handle: 'archive.example.test', name: 'Community archive',
      visibility: 'members', unavailable: 'permissions' },
  ],
};
const [, picnic, field, longGroup] = fixtures.destinations;
const listed = (defaultId = null, lastId = null) => ({ ok: true, ...fixtures, defaultId, lastId });
const gpuOnly = process.env.BB_REVIEW_GPU_ONLY === '1';
const pinchOnly = gpuOnly || process.env.BB_REVIEW_PINCH_ONLY === '1';
const baseline = process.env.BB_REVIEW_PINCH_BASELINE === '1';
const diagnose = process.env.BB_REVIEW_PINCH_DIAGNOSTICS === '1';
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? '/tmp/photos-rendered-review';
const touchPoint = (x, y, id = 0) => ({ x, y, id });
async function touchGesture(client, start, end) {
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: start });
  for (let step = 1; step <= 8; step++) {
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: start.map((point, i) =>
      touchPoint(point.x + (end[i].x - point.x) * step / 8, point.y + (end[i].y - point.y) * step / 8, point.id)) });
  }
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

const fixtureUrl = 'https://photos.example.test/mcp';
const photo = 'Café #1.png';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGKMAAAAASUVORK5CYII=', 'base64');
await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({ headless: true,
  args: ['--enable-gpu', '--enable-unsafe-swiftshader', `--use-angle=${process.env.BB_REVIEW_ANGLE ?? 'swiftshader'}`],
  ...(process.env.BB_REVIEW_CHROME ? { executablePath: process.env.BB_REVIEW_CHROME } : {}) });
try {
  if (pinchOnly) {
    const session = await browser.newBrowserCDPSession();
    const { gpu } = await session.send('SystemInfo.getInfo');
    console.log(JSON.stringify({ glRenderer: gpu.auxAttributes?.glRenderer, glVersion: gpu.auxAttributes?.glVersion }));
    await session.detach();
  }
  if (!pinchOnly) for (const width of [1280, 390]) {
    const mobile = width === 390;
    const mobileBase = mobile && sharingOnly && process.env.BB_REVIEW_MOBILE_BASE;
    const settingsBase = mobileBase || base;
    const authorizationUrl = `${settingsBase}/grain-review-provider`;
    const page = await browser.newPage({ viewport: { width, height: (sharingOnly || receiptsOnly) && mobile ? 844 : 1000 },
      colorScheme: libraryOnly && mobile ? 'dark' : undefined,
      hasTouch: mobile, isMobile: mobile && (sharingOnly || receiptsOnly), ignoreHTTPSErrors: Boolean(mobileBase), acceptDownloads: true });
    page.setDefaultTimeout(60_000);
    if (sharingOnly) {
      await page.clock.install();
      await page.addInitScript(() => {
        window.reviewNavigation = { accept: true, urls: [] };
        // Stub the host's navigation method in real BB before Photos loads.
        let runtime;
        Object.defineProperty(window, '__bbPluginRuntime', {
          get: () => runtime,
          set(value) {
            const useBbNavigate = value.pluginSdkApp.useBbNavigate;
            value.pluginSdkApp.useBbNavigate = () => ({
              ...useBbNavigate(),
              openUrl(url) {
                window.reviewNavigation.urls.push(url);
                return window.reviewNavigation.accept;
              },
            });
            runtime = value;
          },
        });
      });
    }
    const status = { apple: 'disconnected', grain: sharingOnly || receiptsOnly ? fixtureUrl : null,
      group: sharingOnly || receiptsOnly ? { handle: picnic.handle, did: picnic.id } : null,
      grainSignIn: receiptsOnly ? signedIn : signedOut };
    const listings = new Map();
    const tickets = new Map();
    let grainError = false;
    let starts = 0;
    let polls = 0;
    let httpsRequired = false;
    let receipts = [];
    let receiptsError = false;
    const libraries = [
      { id: 'personal-library', name: 'Personal library', kind: 'personal' },
      { id: 'shared-library', name: 'Shared library', kind: 'shared' },
    ];
    let selectedLibrary = libraries[0].id;
    let libraryError = false;
    let appReads = 0;
    const thumbnailLibraries = new Set();
    await page.route('**/api/v1/plugins/icloud/http/photo-version?ticket=*', route => route.fulfill({ body: png, contentType: 'image/png' }));
    const dir = name => ({ name, directory: true, size: null });
    const file = name => ({ name, directory: false, size: png.length });
    await page.route('**/api/v1/plugins/photos/rpc/**', route => {
      const method = new URL(route.request().url()).pathname.split('/').at(-1);
      const request = route.request().postDataJSON();
      const input = request?.input ?? request;
      let result;
      if (method === 'status') result = status;
      else if (method === 'recentShares') {
        if (receiptsError) return route.fulfill({ status: 500, json: { ok: false, error: 'Fixture history unavailable' } });
        result = receipts;
      }
      else if (method === 'grainSignIn') { polls++; result = status.grainSignIn; }
      else if (method === 'destinations') result = listed(status.group?.did);
      else if (method === 'photoLibraries') result = { ok: true, libraries, selected: selectedLibrary };
      else if (method === 'saveJournalLibrary') {
        result = libraryError ? { ok: false, error: 'Could not confirm the Journal library change.' } : { ok: true };
        if (result.ok) selectedLibrary = input.library;
      } else if (method === 'photoIndexStatus') {
        const count = input.library === 'both' ? 5 : input.library === libraries[0].id ? 4 : 1;
        result = { ok: true, state: 'ready', savedFromSupported: input.library === libraries[0].id, indexed: count, total: count, updatedAt: null, error: null };
      } else if (method === 'photoSavedFrom') {
        appReads++;
        result = libraryOnly && appReads <= 2
          ? { ok: true, apps: appReads === 1 ? Array.from({ length: 15 }, (_, i) => ({
            id: `example.app-${i}`, name: `Saved Photos ${i + 1}`, count: 1,
          })) : [], more: false, revision: 0, pending: 4, complete: false, failed: appReads === 1 }
          : { ok: true, apps: [{ id: 'example.social', name: 'Instagram', count: 2 }], more: false, revision: 1, pending: 0, complete: true, failed: false };
      } else if (method === 'photoAssets') {
        if (input.savedFrom) assert.equal(input.savedFrom, 'example.social');
        const ids = input.savedFrom ? [1, 3] : input.library === 'both' ? [5, 1, 2, 3, 4]
          : input.library === libraries[1].id ? [5] : [1, 2, 3, 4];
        result = { ok: true, total: ids.length, assets: ids.map(n => ({ id: String(n),
          ...(input.library === 'both' && { sourceLibrary: libraries[n === 5 ? 1 : 0].id }),
          created: n === 5 ? '2026-02-01T12:00:00Z' : '2026-01-01T12:00:00Z', added: null,
          width: 100, height: 100, kind: 'photo', favorite: false, filename: null, duration: null,
          versions: input.library === 'both' ? { thumb: { width: 100, height: 100, bytes: png.length, type: 'image/png' } } : {} })) };
      } else if (method === 'photoVersionTickets') {
        if (selectedLibrary === 'both') {
          assert.ok(input.ids.every(id => input.library === libraries[id === '5' ? 1 : 0].id));
          thumbnailLibraries.add(input.library);
        }
        result = { ok: true, tickets: Object.fromEntries(input.ids.map(id => [id, selectedLibrary === 'both' ? randomUUID() : null])) };
      } else if (method === 'photoMonths') result = { ok: true, months: [] };
      else if (method === 'photoAlbums') result = { ok: true, albums: input.library === libraries[1].id
        ? [{ id: 'family', name: 'Family album', kind: 'album', parent: null, count: 1 }] : [] };
      else if (method === 'checkGrain') result = grainError ? { ok: false, error: 'Grain rejected the credentials.' } : { ok: true };
      else if (method === 'browse') {
        const { parent } = input;
        const current = parent ? listings.get(parent.listing) : [];
        assert.ok(current, JSON.stringify(input));
        const path = parent?.index === null ? current.slice(0, -1) : parent ? [...current, parent.index] : [];
        const entries = path.length === 0 ? [dir('Personal library')] : path.length === 1 ? [dir('Family album'), dir('Empty album')]
          : path.at(-1) === 0 ? [file(photo)] : [];
        const listing = randomUUID();
        listings.set(listing, path);
        result = { ok: true, listing, total: entries.length, entries };
      } else if (method === 'download') {
        const ticket = randomUUID(); tickets.set(ticket, input.mode);
        result = { ok: true, ticket };
      } else throw new Error(`Unexpected RPC ${method}`);
      return route.fulfill({ json: { ok: true, result } });
    });
    await page.route(/\/api\/v1\/plugins\/(?:photos\/http\/(?:grain|group)-[^/]+|icloud\/http\/photo-download)/, async route => {
      const url = new URL(route.request().url());
      const method = url.pathname.split('/').at(-1);
      if (method === 'photo-download') {
        const mode = tickets.get(url.searchParams.get('ticket'));
        assert.ok(mode);
        return route.fulfill({ body: png, headers: mode === 'preview' ? { 'content-type': 'image/png' }
          : { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="fixture.png"' } });
      }
      if (method === 'grain-start') {
        const headers = await route.request().allHeaders();
        assert.equal(headers.origin, new URL(settingsBase).origin);
        starts++;
        if (httpsRequired) return route.fulfill({ status: 400, json: {
          ok: false, error: 'Open Photos settings in BB over HTTPS to sign in to Grain.',
        } });
        status.grainSignIn = { state: 'signing_in' };
        return route.fulfill({ json: { ok: true, authorizationUrl } });
      }
      if (method === 'grain-sign-out' || method === 'grain-cancel') status.grainSignIn = signedOut;
      else if (method === 'grain-connect') status.grain = fixtureUrl;
      else if (method === 'group-save') status.group = route.request().postDataJSON();
      else if (method === 'group-clear') status.group = null;
      else if (method === 'grain-disconnect') status.grain = null;
      else throw new Error(`Unexpected route ${method}`);
      return route.fulfill({ json: { ok: true, status } });
    });
    await page.goto(`${settingsBase}/plugins/photos?configure=photos`, { waitUntil: 'domcontentloaded' });
    const main = page.locator('.pa-photos');
    const apple = main.getByRole('region', { name: 'iCloud Photos' });
    const grain = main.getByRole('region', { name: 'Grain' });
    if (receiptsOnly) {
      const summary = main.getByText('Recent shares', { exact: true });
      const disclosure = summary.locator('..');
      const open = async () => {
        assert.equal(await disclosure.evaluate(el => el.open), false);
        await summary.focus();
        await page.keyboard.press('Enter');
        assert.equal(await disclosure.evaluate(el => el.open), true);
        assert.equal(await summary.evaluate(el => el === document.activeElement), true);
      };
      const shot = async name => {
        await disclosure.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${artifacts}/recent-shares-${name}-${width}.png`, animations: 'disabled' });
      };
      await open();
      await disclosure.getByText('No recent shares.').waitFor();
      await shot('empty');
      receiptsError = true;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await open();
      await disclosure.getByRole('alert').getByText('Could not load recent shares.').waitFor();
      await shot('error');
      receiptsError = false;
      receipts = [
        { operationId: 'acdb5c36-2e93-4b48-be16-9a5d58a54933', startedAt: '2026-12-01T15:40:00.000Z', photoCount: 3,
          outcome: 'failed', durationMs: 1650, checkOnly: false },
        { operationId: 'f20557f1-8f49-457f-8c6e-3bf63f0e2911', startedAt: '2026-12-01T15:00:00.000Z', photoCount: 1,
          outcome: 'shared', durationMs: 970, checkOnly: false, destination: { kind: 'profile', name: 'My public profile' } },
      ];
      await disclosure.getByRole('button', { name: 'Try again' }).press('Enter');
      await disclosure.getByText('3 photos · Failed').waitFor();
      await disclosure.getByText('1 photo · Shared').waitFor();
      await disclosure.getByText('My public profile').waitFor();
      await disclosure.getByText(receipts[0].operationId).waitFor();
      assert.equal(await main.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await shot('history');
      await summary.press('Space');
      assert.equal(await disclosure.evaluate(el => el.open), false);
      await page.close();
      console.log(`Recent shares at ${width}px passed (keyboard, empty, populated, error and recovery)`);
      continue;
    }
    if (sharingOnly) {
      await page.context().route('**/grain-review-provider', route => route.fulfill({ contentType: 'text/html',
        body: '<h1>Review Grain sign-in</h1>' }));
      const signIn = grain.getByRole('button', { name: 'Sign in to Grain', exact: true });
      const cancel = grain.getByRole('button', { name: 'Cancel', exact: true });
      const link = grain.getByRole('link', { name: 'Open Grain sign-in' });
      const shot = name => page.screenshot({ path: `${artifacts}/journal8-${name}-${width}.png`, animations: 'disabled', scale: 'css' });
      const activate = control => mobile ? control.tap() : control.press('Enter');
      const navigation = () => page.evaluate(() => window.reviewNavigation.urls);
      await signIn.waitFor();
      await signIn.focus();
      assert.equal(await signIn.evaluate(el => el === document.activeElement), true);
      assert.equal(await main.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await shot('settings-signed-out');
      await activate(signIn);
      await grain.getByText('Complete Grain sign-in in your browser.').waitFor();
      assert.equal(starts, 1);
      assert.deepEqual(await navigation(), [authorizationUrl]);
      assert.equal(await link.getAttribute('href'), authorizationUrl);
      await shot('settings-signing-in');
      const beforeCompletion = polls;
      status.grainSignIn = signedIn;
      await page.clock.fastForward(2100);
      await grain.getByText(signedIn.handle, { exact: true }).waitFor();
      assert.ok(polls > beforeCompletion, 'the verified handle appears through polling');
      assert.equal(await link.count(), 0);
      await shot('settings-signed-in');
      if (!signInOnly) {
        const sharing = main.getByRole('region', { name: 'Journal sharing' });
        const select = sharing.getByLabel('Default group');
        await select.waitFor();
        await page.waitForFunction(id => document.querySelector('.pa-photos__form select')?.value === id, picnic.id);
        assert.equal(await select.locator('option:checked').textContent(), picnic.name);
        assert.equal(await sharing.getByRole('button', { name: 'Create my private group' }).count(), 0);
        await select.selectOption(field.id);
        await sharing.getByRole('button', { name: 'Save default group' }).click();
        await sharing.getByText('Default group saved.').waitFor();
        assert.deepEqual(status.group, { did: field.id, handle: field.handle });
        await page.screenshot({ path: `${artifacts}/journal9-default-group-${width}.png`, animations: 'disabled', scale: 'css' });
      }
      status.grainSignIn = { state: 'expired' };
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await grain.getByRole('button', { name: 'Sign in to Grain again' }).waitFor();
      await shot('settings-expired');
      status.grainSignIn = signedIn;
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await grain.getByRole('button', { name: 'Sign out', exact: true }).click();
      await signIn.waitFor();

      await page.evaluate(() => { window.reviewNavigation.accept = false; });
      await activate(signIn);
      await grain.getByText('BB couldn’t open Grain. Use the link to sign in.').waitFor();
      assert.deepEqual(await navigation(), [authorizationUrl, authorizationUrl]);
      assert.equal(await link.getAttribute('href'), authorizationUrl);
      await page.waitForFunction(() => document.activeElement?.textContent === 'Open Grain sign-in');
      if (mobile) assert.ok((await link.boundingBox()).height >= 44);
      await shot('settings-open-link');
      await page.keyboard.press('Tab');
      assert.equal(await cancel.evaluate(el => el === document.activeElement), true);
      const [popup] = await Promise.all([page.waitForEvent('popup'), activate(link)]);
      await popup.getByRole('heading', { name: 'Review Grain sign-in' }).waitFor();
      await popup.close();
      await activate(cancel);
      await signIn.waitFor();
      assert.equal(await link.count(), 0);

      await activate(signIn);
      await link.waitFor();
      await page.clock.fastForward('10:06');
      await grain.getByText('BB stopped checking for sign-in. Cancel to start again.').waitFor();
      assert.equal(await link.count(), 0);
      const afterTimeout = polls;
      await page.clock.fastForward('00:10');
      assert.equal(polls, afterTimeout, 'automatic polling ends after the timeout');
      await shot('settings-timeout');
      await activate(cancel);
      await signIn.waitFor();

      httpsRequired = true;
      await activate(signIn);
      await grain.getByRole('alert').getByText('Open Photos settings in BB over HTTPS to sign in to Grain.').waitFor();
      assert.equal((await navigation()).length, 3);
      assert.equal(await main.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await shot('settings-https-required');
      await page.close();
      console.log(`Grain settings at ${width}px passed (POST Origin scheme ${new URL(settingsBase).protocol})`);
      continue;
    }
    const link = apple.getByRole('link', { name: 'Open iCloud settings' });
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), '/plugins/icloud?configure=icloud');
    assert.equal(await apple.locator('input').count(), 0);
    assert.equal(await main.evaluate(element => element.scrollWidth > element.clientWidth), false);
    await link.focus();
    await page.keyboard.press('Tab');
    const refresh = apple.getByRole('button', { name: 'Refresh connection' });
    assert.equal(await refresh.evaluate(el => el === document.activeElement), true);
    await page.screenshot({ path: `${artifacts}/journal4-settings-setup-${width}.png` });
    status.apple = 'unavailable';
    await refresh.click();
    await apple.getByText('iCloud plugin required').waitFor();
    status.apple = 'shared';
    await refresh.click();
    if (libraryOnly) {
      const picker = apple.getByRole('combobox', { name: 'Journal library' });
      await picker.waitFor();
      assert.equal(await picker.inputValue(), libraries[0].id);
      await picker.focus();
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Tab');
      const save = apple.getByRole('button', { name: 'Save library' });
      assert.equal(await save.evaluate(el => el === document.activeElement), true);
      libraryError = true;
      await page.keyboard.press('Enter');
      await apple.getByRole('alert').getByText('Could not confirm the Journal library change.').waitFor();
      await apple.getByRole('button', { name: 'Reload library choices' }).click();
      await picker.waitFor();
      assert.equal(await picker.inputValue(), libraries[0].id);
      libraryError = false;
      await picker.selectOption(libraries[1].id);
      await save.click();
      await apple.getByRole('status').getByText('Journal library saved.').waitFor();
      assert.equal(await main.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await page.screenshot({ path: `${artifacts}/library-settings-${width}.png` });
      await page.goto(`${base}/plugins/photos/journal`, { waitUntil: 'domcontentloaded' });
      const journal = page.locator('.pa-journal');
      const filter = journal.getByRole('button', { name: 'Filters', exact: true });
      const filterPanel = journal.getByRole('group', { name: 'Journal filters' });
      const both = filterPanel.getByRole('button', { name: 'Both Libraries' });
      const savedFrom = filterPanel.getByRole('group', { name: 'Saved from' });
      await journal.getByText('1 item · Shared library', { exact: true }).waitFor();
      await journal.getByRole('button', { name: 'Albums' }).waitFor();
      libraryError = true;
      await filter.press('Enter');
      assert.equal(await filterPanel.getByRole('button', { name: 'Shared library', pressed: true }).count(), 1);
      assert.equal(await savedFrom.count(), 0);
      await page.keyboard.press('Tab');
      assert.equal(await both.evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Enter');
      await journal.getByRole('alert').getByText('Could not confirm the Journal library change.').waitFor();
      assert.equal(await filter.evaluate(el => el === document.activeElement), true);
      await journal.getByText('1 item · Shared library', { exact: true }).waitFor();
      libraryError = false;
      await filter.press('Enter');
      await both.press('Enter');
      await journal.getByText('5 items · Both Libraries', { exact: true }).waitFor();
      assert.equal(await filter.evaluate(el => el === document.activeElement), true);
      await filter.press('Enter');
      assert.equal(await both.getAttribute('aria-pressed'), 'true');
      assert.equal(await savedFrom.count(), 0);
      await both.press('Escape');
      await filterPanel.waitFor({ state: 'hidden' });
      assert.equal(await filter.evaluate(el => el === document.activeElement), true);
      await journal.getByRole('button', { name: /Photo from February 1/ }).waitFor();
      assert.equal(await journal.getByRole('button', { name: /Photo from January 1/ }).count(), 4);
      for (let retry = 0; thumbnailLibraries.size < 2 && retry < 20; retry++) await delay(100);
      assert.deepEqual([...thumbnailLibraries].sort(), libraries.map(item => item.id));
      assert.equal(await journal.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await page.screenshot({ path: `${artifacts}/both-libraries-${width}.png` });
      await journal.getByRole('button', { name: /Photo from February 1/ }).press('Enter');
      await journal.getByRole('button', { name: /Photo from January 1/ }).first().press('Enter');
      await journal.getByText('Choose photos from one library per gallery.').waitFor();
      await journal.getByRole('button', { name: 'Clear', exact: true }).press('Enter');
      await journal.getByRole('button', { name: 'Albums' }).click();
      await journal.getByRole('button', { name: 'Shared library', exact: true }).press('Enter');
      await journal.getByRole('button', { name: /Family album/ }).waitFor();
      await journal.getByRole('button', { name: /Back/ }).press('Enter');
      await journal.getByRole('button', { name: 'Close', exact: true }).press('Enter');
      await journal.getByText('5 items · Both Libraries', { exact: true }).waitFor();
      await page.goto(`${settingsBase}/plugins/photos?configure=photos`, { waitUntil: 'domcontentloaded' });
      await picker.waitFor();
      assert.equal(await picker.inputValue(), 'both');
      await picker.selectOption(libraries[0].id);
      await save.click();
      await apple.getByText('Journal library saved.').waitFor();
      await page.goto(`${base}/plugins/photos/journal`, { waitUntil: 'domcontentloaded' });
      await journal.getByText('4 items · Personal library', { exact: true }).waitFor();
      await filter.press('Enter');
      await savedFrom.getByRole('status').getByText('App results may be incomplete.').waitFor();
      assert.equal(await savedFrom.getByRole('button', { name: /^Saved Photos / }).count(), 15);
      const retryApps = savedFrom.getByRole('button', { name: 'Retry', exact: true });
      assert.equal(await retryApps.evaluate(el => {
        const button = el.getBoundingClientRect();
        const menu = el.closest('.pa-journal__filters').getBoundingClientRect();
        return button.top >= menu.top && button.bottom <= menu.bottom;
      }), true);
      await page.screenshot({ path: `${artifacts}/saved-from-error-${width}.png` });
      await retryApps.press('Enter');
      assert.equal(await filter.evaluate(el => el === document.activeElement), true);
      const checking = savedFrom.getByText('Checking app history for 4 items. The first check takes longer for large libraries.');
      await checking.waitFor();
      await page.screenshot({ path: `${artifacts}/saved-from-checking-${width}.png` });
      const instagram = savedFrom.getByRole('button', { name: /Instagram/ });
      await instagram.waitFor();
      assert.equal(await checking.isVisible(), false);
      await page.screenshot({ path: `${artifacts}/saved-from-picker-${width}.png` });
      await instagram.focus();
      await page.keyboard.press('Enter');
      await journal.getByText('2 items · Personal library · Saved from Instagram', { exact: true }).waitFor();
      assert.equal(await journal.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await page.screenshot({ path: `${artifacts}/saved-from-results-${width}.png` });
      await filter.click();
      assert.equal(await instagram.getAttribute('aria-pressed'), 'true');
      await savedFrom.getByRole('button', { name: 'All apps' }).click();
      await journal.getByText('4 items · Personal library', { exact: true }).waitFor();
      await filter.click();
      await journal.getByRole('heading', { name: 'All Photos' }).click();
      await filterPanel.waitFor({ state: 'hidden' });
      await page.close();
      console.log(`Journal library settings at ${width}px passed`);
      continue;
    }
    await apple.getByRole('button', { name: 'Browse library' }).click();
    await apple.getByRole('button', { name: 'Open Personal library' }).click();
    await apple.getByRole('button', { name: 'Open Empty album' }).click();
    await apple.getByText('This location is empty.').waitFor();
    await apple.getByRole('button', { name: 'Up one level' }).click();
    await apple.getByRole('button', { name: 'Open Family album' }).click();
    const heading = apple.getByRole('heading', { name: 'Personal library / Family album' });
    await heading.waitFor();
    assert.equal(await heading.evaluate(el => el === document.activeElement), true);
    await apple.getByRole('button', { name: `Preview ${photo}` }).click();
    await apple.getByRole('img', { name: photo }).waitFor();
    await page.waitForFunction(() => document.querySelector('.pa-photos__preview img')?.naturalWidth === 1);
    const download = page.waitForEvent('download');
    await apple.getByRole('button', { name: `Download ${photo}` }).click();
    assert.ok((await download).suggestedFilename());
    await grain.getByLabel('MCP endpoint').fill(fixtureUrl);
    await grain.getByRole('button', { name: 'Save endpoint' }).click();
    await grain.getByRole('button', { name: 'Sign in to Grain', exact: true }).waitFor();
    assert.equal(await main.evaluate(element => element.scrollWidth > element.clientWidth), false);
    await page.screenshot({ path: `${artifacts}/journal4-settings-connected-${width}.png` });
    grainError = true;
    await grain.getByText('Manage Grain connection').click();
    await grain.getByRole('button', { name: 'Check connection' }).click();
    await grain.getByRole('alert').getByText('Grain rejected the credentials.').waitFor();
    await grain.getByRole('button', { name: 'Remove endpoint', exact: true }).click();
    await grain.getByRole('button', { name: 'Save endpoint' }).waitFor();
    const sharing = main.getByRole('region', { name: 'Journal sharing' });
    await sharing.getByText('Sign in to Grain to choose a default group.').waitFor();
    assert.equal(await sharing.getByLabel('Default group').count(), 0);
    assert.equal(await main.evaluate(element => element.scrollWidth > element.clientWidth), false);
    await page.screenshot({ path: `${artifacts}/journal4-settings-sharing-${width}.png`, fullPage: true });
    await page.close();
    console.log(`Photos at ${width}px: shared-session setup, keyboard, album browser, preview, download, Grain and recovery passed`);
  }

  // A fixed synthetic catalogue with bounded metadata responses and generated
  // thumbnails. The test never contacts an Apple or Grain service.
  const crc = buffer => {
    let value = ~0;
    for (const byte of buffer) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    return ~value >>> 0;
  };
  const chunk = (type, data) => {
    const output = Buffer.alloc(12 + data.length);
    output.writeUInt32BE(data.length);
    output.write(type, 4);
    data.copy(output, 8);
    output.writeUInt32BE(crc(output.subarray(4, 8 + data.length)), 8 + data.length);
    return output;
  };
  const palettes = [
    [[117, 147, 165], [226, 200, 161], [55, 73, 69], [30, 49, 53]],
    [[94, 114, 139], [216, 175, 159], [125, 93, 83], [79, 51, 59]],
    [[139, 155, 142], [209, 218, 184], [88, 101, 63], [43, 63, 59]],
    [[131, 161, 183], [226, 226, 203], [102, 120, 133], [52, 75, 95]],
    [[171, 150, 138], [246, 214, 170], [153, 103, 81], [100, 71, 57]],
    [[103, 129, 156], [175, 208, 209], [71, 112, 128], [38, 57, 72]],
    [[113, 142, 137], [200, 202, 164], [80, 103, 77], [36, 68, 69]],
  ];
  const makePicture = (seed, width = 256) => {
    const height = width * .75;
    const rows = Buffer.alloc((width * 3 + 1) * height);
    const palette = palettes[seed % palettes.length];
    const phase = seed * 1.393;
    for (let x = 0; x < width; x++) {
      const u = x / width;
      const ridge = .49 + .13 * Math.sin(3 * u + phase) + .08 * Math.sin(8 * u - phase) + .022 * Math.sin(23 * u + seed);
      const shore = .69 + .15 * Math.sin(2.4 * u - phase);
      for (let y = 0; y < height; y++) {
        const v = y / height;
        const at = y * (width * 3 + 1) + 1 + x * 3;
        const grain = ((Math.imul(x + 47 * seed + y, 374761393) ^ Math.imul(y + 1, 668265263)) >>> 19) % 13 - 6;
        const water = v > shore ? Math.sin(y * .75 + Math.sin(9 * u) * 1.4) * 3 : 0;
        const shade = v < ridge ? v / ridge : Math.min(1, (v - ridge) * 1.55);
        const [a, b] = v < ridge ? palette.slice(0, 2) : palette.slice(2);
        for (let c = 0; c < 3; c++) rows[at + c] = Math.round(a[c] * (1 - shade) + b[c] * shade + grain + water);
      }
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8; header[9] = 2;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
      chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  };
  const pictures = Array.from({ length: 35 }, (_, i) => makePicture(i));
  const largerPictures = new Map();
  const total = 10_000;
  const library = 'fixture-library';
  const monthStarts = Array.from({ length: total / 100 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 10 - i, 1));
    return { month: date.toISOString().slice(0, 7), offset: i * 100, count: 100 };
  });
  const timestamp = i => `${monthStarts[Math.floor(i / 100)].month}-${String(27 - Math.floor(i % 100 / 5)).padStart(2, '0')}T12:00:00Z`;
  const asset = i => ({ id: `photo-${i}`, created: timestamp(i), added: null,
    width: 4000, height: 3000, kind: i % 73 === 17 ? 'video' : 'photo', favorite: false,
    filename: `Fixture ${i}.jpg`, duration: i % 73 === 17 ? 67 : null,
    versions: { thumb: { width: 509, height: 339, bytes: 36_000, type: 'image/png' },
      ...(i % 73 === 17 ? { medium: { width: 720, height: 480, bytes: 9_000_000, type: 'video/quicktime' } }
        : { [i % 11 === 0 ? 'large' : 'medium']: { width: 720, height: 480, bytes: 68_000, type: 'image/png' } }) },
  });

  if (!signInOnly && !receiptsOnly && !libraryOnly) for (const width of process.env.BB_REVIEW_PINCH_WIDTH ? [Number(process.env.BB_REVIEW_PINCH_WIDTH)] : [1280, 390]) {
    const mobile = width === 390;
    const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 900 }, hasTouch: mobile, isMobile: mobile,
      colorScheme: sharingOnly || mobile ? 'dark' : 'light', deviceScaleFactor: mobile ? 3 : 1, locale: 'en-US',
      reducedMotion: mobile && !pinchOnly ? 'reduce' : 'no-preference',
    });
    await context.addInitScript(({ pinchOnly, gpuOnly, sharingOnly, forceWebGL1 }) => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      const instrumented = new WeakSet();
      HTMLCanvasElement.prototype.getContext = function (name, ...args) {
        if (!pinchOnly && !sharingOnly && /^webgl/.test(name)) return null;
        if (forceWebGL1 && name === 'webgl2') return null;
        const context = getContext.call(this, name, ...args);
        if (context && /^webgl/.test(name) && this.classList.contains('pa-journal__gpu-canvas') && !instrumented.has(context)) {
          instrumented.add(context);
          window.journalContext = context;
          window.journalUploads = 0;
          const upload = context.texSubImage2D.bind(context);
          context.texSubImage2D = (...args) => { upload(...args); window.journalUploads++; };
          if (gpuOnly) {
            const clear = context.clear.bind(context);
            const bind = context.bindTexture.bind(context);
            const allocate = context.texImage2D.bind(context);
            const sizes = new WeakMap();
            let bound;
            context.clear = mask => { clear(mask); window.journalPaint = { total: 0, textured: 0 }; };
            context.bindTexture = (target, texture) => { bind(target, texture); bound = texture; };
            context.texImage2D = (...args) => { allocate(...args); sizes.set(bound, args[3]); };
            const target = name === 'webgl2' ? context : context.getExtension('ANGLE_instanced_arrays');
            const method = name === 'webgl2' ? 'drawArraysInstanced' : 'drawArraysInstancedANGLE';
            const draw = target[method].bind(target);
            target[method] = (mode, first, vertices, instances) => {
              draw(mode, first, vertices, instances);
              window.journalPaint.total += instances;
              if (sizes.get(bound) > 1) window.journalPaint.textured += instances;
            };
          }
        }
        return context;
      };
      if (pinchOnly) localStorage.setItem('pa-photos-journal-grid-level', '0');
    }, { pinchOnly, gpuOnly, sharingOnly, forceWebGL1: process.env.BB_REVIEW_WEBGL1 === '1' });
    const page = await context.newPage();
    const client = await context.newCDPSession(page);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(60_000);
    const status = { apple: (pinchOnly || sharingOnly) ? 'shared' : 'disconnected', grain: fixtureUrl,
      group: { handle: picnic.handle, did: picnic.id }, grainSignIn: sharingOnly ? signedOut : signedIn };
    let posting;
    let submitted;
    let submitCount = 0;
    let lastDestination = null;
    let destinationFailure = sharingOnly;
    const audienceCalls = [];
    const picnicAudience = Promise.withResolvers();
    const people = ['Avery Nguyen', 'Casey Li', 'Taylor Reed', 'Jules Park', 'Morgan Bell',
      'River Hall', 'Jordan Ives', 'Quinn Rowe', 'Sasha Green'].map((displayName, i) => ({
      did: `did:web:person${i}.example.test`, handle: `person${i}.example.test`, displayName,
      avatar: i === 1 ? null : `https://cdn.bsky.app/photos-fixture-avatar/${i}.png`,
    }));
    const counts = new Map([['profile', 1], [picnic.id, 1], [field.id, 3], [longGroup.id, 9]]);
    await page.route('https://cdn.bsky.app/photos-fixture-avatar/*.png', async route => {
      assert.equal((await route.request().allHeaders()).referer, undefined);
      const i = Number(new URL(route.request().url()).pathname.split('/').at(-1).split('.')[0]);
      if (i === 2) return route.fulfill({ status: 404 });
      return route.fulfill({ body: pictures[i], contentType: 'image/png' });
    });
    const pageCalls = [];
    const imageCalls = [];
    const issuedTickets = new Map();
    let indexCalls = 0;
    let ready = pinchOnly || sharingOnly;
    let locationFixture = [{ latitude: '49.25319444444445', longitude: '-123.1060833333333' }, 'unavailable'];
    let indexOverride;
    let albumError = true;
    const lastVersions = new Set();
    let nextBenchmarkThumbnail = 0;
    await page.route('**/api/v1/plugins/photos/rpc/**', async route => {
      const method = new URL(route.request().url()).pathname.split('/').at(-1);
      const body = route.request().postDataJSON();
      const input = body?.input ?? body;
      let result;
      if (method === 'status') result = status;
      else if (method === 'grainSignIn') result = status.grainSignIn;
      else if (method === 'destinations') result = destinationFailure
        ? { ok: false, error: 'The Grain destinations couldn’t be loaded.' } : listed(status.group.did, lastDestination);
      else if (method === 'destinationAudience') {
        assert.equal(input.expectedAccount, fixtures.accountDid);
        audienceCalls.push(input.destination);
        if (sharingOnly && input.destination === picnic.id) await picnicAudience.promise;
        result = counts.has(input.destination) ? { ok: true, people: people.slice(0, counts.get(input.destination)) }
          : { ok: false, error: 'Grain didn’t return a usable member list or profile.' };
      }
      else if (method === 'rememberDestination') {
        assert.equal(input.expectedAccount, fixtures.accountDid);
        lastDestination = input.destination;
        result = { ok: true };
      }
      else if (method === 'galleryLocations') {
        assert.equal(input.library, library);
        result = { ok: true, locations: input.ids.map((_, index) => locationOnly ? locationFixture[index] ?? null : null) };
      }
      else if (method === 'shareGallery') { submitted = input; ++submitCount; result = { ok: true }; }
      else if (method === 'galleryProgress') {
        assert.equal(input.job, submitted.job);
        result = posting;
      }
      else if (method === 'photoLibraries') result = { ok: true, selected: library, libraries: [{ id: library, name: 'Personal library', kind: 'personal' }] };
      else if (method === 'photoIndexStatus') {
        indexCalls++;
        result = { ok: true, state: ready ? 'ready' : 'indexing', total, indexed: ready ? total : 3200,
          updatedAt: ready ? '2026-11-28T00:00:00Z' : null, error: null, ...indexOverride };
      } else if (method === 'photoAssets') {
        assert.equal(input.library, library);
        assert.equal(input.order, 'newest');
        assert.ok(input.limit <= 200);
        pageCalls.push(input.offset);
        if (input.album === 'family' && albumError) result = { ok: false, error: 'This album couldn’t be opened.' };
        else {
          const available = input.album === 'empty' ? 0 : input.album === 'family' ? 12 : ready ? total : 3_200;
          const length = Math.max(0, Math.min(input.limit, available - input.offset));
          result = { ok: true, total: input.album ? available : total,
            assets: Array.from({ length }, (_, i) => asset(input.offset + i)) };
        }
      } else if (method === 'photoMonths') {
        result = { ok: true, months: input.album ? [] : monthStarts.slice(0, ready ? 100 : 32) };
      } else if (method === 'photoAlbums') {
        result = { ok: true, albums: [
          { id: 'folder', name: 'Trips', parent: null, count: null, kind: 'folder' },
          { id: 'family', name: 'Family', parent: 'folder', count: 12, kind: 'album' },
          { id: 'empty', name: 'Empty', parent: null, count: 0, kind: 'album' },
          { id: 'hidden', name: 'Hidden', parent: null, count: null, kind: 'smart' },
        ] };
      } else if (method === 'photoVersionTickets') {
        assert.ok(input.ids.length > 0 && input.ids.length <= 200);
        result = { ok: true, tickets: Object.fromEntries(input.ids.map(id => {
          const index = Number(id.split('-').at(-1));
          assert.ok(asset(index).versions[input.version], `Unexpected version ${input.version} for photo ${index}`);
          lastVersions.add(input.version);
          const ticket = randomUUID();
          issuedTickets.set(ticket, { index, version: input.version });
          return [id, ticket];
        })) };
      } else throw new Error(`Unexpected RPC ${method}`);
      return route.fulfill({ json: { ok: true, result } });
    });
    await page.route(/\/api\/v1\/plugins\/icloud\/http\/photo-version/, async route => {
      const ticket = new URL(route.request().url()).searchParams.get('ticket');
      const { index: id, version } = issuedTickets.get(ticket) ?? {};
      assert.ok(Number.isInteger(id) && id >= 0 && id < total);
      imageCalls.push(id);
      const seed = (id * 13 + Math.floor(id / 31)) % pictures.length;
      if (pinchOnly && !gpuOnly) {
        // Simulate the observed ~20 uncached previews/s with identical image
        // decode work for each version on both builds.
        const now = performance.now();
        const slot = Math.max(now, nextBenchmarkThumbnail);
        nextBenchmarkThumbnail = slot + 50;
        await delay(slot - now);
        return route.fulfill({ body: pictures[seed], contentType: 'image/png' });
      }
      if (version !== 'thumb' && !largerPictures.has(seed)) largerPictures.set(seed, makePicture(seed, 1080));
      return route.fulfill({ body: version === 'thumb' ? pictures[seed] : largerPictures.get(seed), contentType: 'image/png' });
    });
    await page.route(/\/api\/v1\/plugins\/icloud\/http\/photo-download/, () => assert.fail('Journal requested an original'));
    await page.goto(`${base}/plugins/photos/journal`, { waitUntil: 'domcontentloaded' });
    const journal = page.locator('.pa-journal');
    if (sharingOnly) {
      const shot = name => page.screenshot({ path: `${artifacts}/journal9-${name}-${width}.png`, animations: 'disabled', scale: 'css' });
      const avatarShot = name => page.screenshot({ path: `${artifacts}/journal10-${name}-${width}.png`, animations: 'disabled', scale: 'css' });
      const avatarCount = row => row.locator('.pa-journal__avatar').count();
      const audienceLabel = (count, kind = 'Members') => `${kind}: ${people.slice(0, count).map(person => person.displayName).join(', ')}`;
      async function accessibleDescription(row) {
        const selector = `button[aria-describedby=${JSON.stringify(await row.getAttribute('aria-describedby'))}]`;
        const { root } = await client.send('DOM.getDocument');
        const { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector });
        const { nodes } = await client.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
        return nodes[0].description?.value;
      }
      const decodeAvatars = row => row.locator('.pa-journal__avatar img').evaluateAll(images =>
        Promise.allSettled(images.map(image => image.decode())));
      async function checkTitle(row, truncate = false) {
        const name = row.locator('.pa-journal__destination-name > span');
        const lock = row.locator('.pa-journal__destination-name > svg');
        const [nameBox, lockBox] = await Promise.all([name.boundingBox(), lock.boundingBox()]);
        assert.ok(Math.abs(nameBox.y + nameBox.height / 2 - lockBox.y - lockBox.height / 2) < 1);
        assert.ok(lockBox.x + lockBox.width < nameBox.x);
        assert.equal(await name.evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
        if (truncate) assert.equal(await name.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'), true);
        assert.equal(await row.locator('.pa-journal__destination-detail').evaluate(el => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return text.getClientRects().length;
        }), 1);
      }
      const grid = journal.locator('.pa-journal__scroll');
      await grid.waitFor();
      await page.waitForFunction(() => document.querySelector('.pa-journal__scroll')?.dataset.gridRenderer.startsWith('webgl'));
      await page.waitForFunction(() => window.journalUploads >= 3 && document.querySelector('button[data-photo-index="1"]'));
      async function selectTile(index) {
        const tile = journal.locator(`button[data-photo-index="${index}"]`);
        if (mobile) {
          await tile.waitFor();
          const box = await tile.boundingBox();
          assert.ok(box);
          await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        } else {
          await tile.focus();
          await page.keyboard.press('Space');
        }
        assert.equal(await tile.getAttribute('aria-pressed'), 'true');
      }
      for (const index of [1, 0]) await selectTile(index);
      await journal.getByRole('button', { name: 'Make a gallery' }).click();
      const dialog = page.getByRole('dialog', { name: 'New gallery' });
      if (locationOnly) {
        const location = dialog.getByRole('region', { name: 'Gallery location' });
        await location.getByRole('status').getByText('49.25° N, 123.11° W', { exact: true }).waitFor();
        await location.getByText('Exact GPS · 1 of 2').waitFor();
        const details = location.locator('summary');
        await location.scrollIntoViewIfNeeded();
        await shot('location-preview');
        await details.focus();
        await page.keyboard.press('Enter');
        await location.getByRole('listitem').getByText('Couldn’t check GPS', { exact: true }).waitFor();
        await location.getByText('49.25319° N, 123.10608° W', { exact: true }).waitFor();
        await location.scrollIntoViewIfNeeded();
        await shot('location-details');
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        locationFixture = [null, null];
        await journal.getByRole('button', { name: 'Make a gallery' }).click();
        await location.getByRole('status').getByText('No GPS found').waitFor();
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        locationFixture = ['unavailable', null];
        await journal.getByRole('button', { name: 'Make a gallery' }).click();
        await location.getByRole('status').getByText('Couldn’t check GPS').waitFor();
        assert.equal(submitCount, 0);
        await page.close();
        continue;
      }
      const share = dialog.getByRole('button', { name: 'Share with The picnic club', exact: true });
      const chooser = dialog.getByRole('button', { name: /^Post to/ });
      const activate = locator => mobile ? locator.tap() : locator.press('Enter');
      await dialog.getByLabel('Title').fill('Late summer');
      await dialog.getByPlaceholder('What was the story?').fill('A day outside');
      await dialog.getByRole('link', { name: 'Sign in to Grain' }).scrollIntoViewIfNeeded();
      assert.equal(await dialog.getByRole('button', { name: 'Share', exact: true }).isDisabled(), true);
      await shot('compose-signed-out');

      status.grainSignIn = signedIn;
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await dialog.getByRole('alert').getByText('The Grain destinations couldn’t be loaded.').waitFor();
      assert.equal(submitCount, 0);
      await shot('destinations-error');
      destinationFailure = false;
      await activate(dialog.getByRole('button', { name: 'Try again', exact: true }));
      await chooser.waitFor();
      assert.match(await chooser.textContent(), /The picnic club/);
      await chooser.scrollIntoViewIfNeeded();
      assert.equal(await avatarCount(chooser), 0);
      const loadingBox = await chooser.boundingBox();
      picnicAudience.resolve();
      await chooser.filter({ has: page.locator('.pa-journal__avatar img') }).waitFor();
      assert.equal(await accessibleDescription(chooser), audienceLabel(1));
      assert.equal(await avatarCount(chooser), 1);
      assert.deepEqual(await chooser.boundingBox(), loadingBox, 'loading avatars preserve the closed row layout');
      assert.deepEqual(audienceCalls, [picnic.id], 'only the selected group is read before opening the list');
      await checkTitle(chooser);
      await decodeAvatars(chooser);
      await avatarShot('closed-one-member');
      if (mobile) {
        const words = dialog.getByPlaceholder('What was the story?');
        await words.tap();
        // iOS can shrink and pan the visual viewport while leaving 100dvh unchanged.
        const visible = await page.evaluate(() => {
          const height = 460;
          const offsetTop = 60;
          Object.defineProperties(window.visualViewport, {
            height: { configurable: true, value: height },
            offsetTop: { configurable: true, value: offsetTop },
          });
          window.visualViewport.dispatchEvent(new Event('resize'));
          return { top: offsetTop, bottom: offsetTop + height };
        });
        for (const control of [share, chooser]) {
          const rect = await control.boundingBox();
          assert.ok(rect && rect.y >= visible.top && rect.y + rect.height <= visible.bottom,
            'Share and Post to fit in the visible viewport while typing');
        }
        const scroller = dialog.locator('.pa-journal__sheet-body');
        await scroller.evaluate(element => { element.scrollTop = 0; });
        const box = await scroller.boundingBox();
        const client = await page.context().newCDPSession(page);
        await touchGesture(client, [touchPoint(12, box.y + box.height - 20)], [touchPoint(12, box.y + 40)]);
        await page.waitForFunction(() => document.querySelector('.pa-journal__sheet-body').scrollTop > 0);
        await client.detach();
        await scroller.evaluate(el => new Promise(resolve => {
          let last = el.scrollTop;
          let stableFrames = 0;
          function settle() {
            stableFrames = el.scrollTop === last ? stableFrames + 1 : 0;
            last = el.scrollTop;
            if (stableFrames >= 8) resolve();
            else requestAnimationFrame(settle);
          }
          requestAnimationFrame(settle);
        }));
        assert.equal(await words.evaluate(el => el === document.activeElement), true);
        await activate(chooser);
        await page.waitForFunction(() => document.activeElement?.textContent === 'Back');
        await page.evaluate(() => {
          delete window.visualViewport.height;
          delete window.visualViewport.offsetTop;
          window.visualViewport.dispatchEvent(new Event('resize'));
        });
      } else await activate(chooser);
      const destinationPage = page.getByRole('dialog', { name: 'Post to', exact: true });
      const choices = destinationPage.getByRole('list', { name: 'Grain destinations' });
      await choices.waitFor();
      const groupChoices = choices.getByRole('button');
      assert.equal(await groupChoices.count(), fixtures.destinations.length);
      assert.equal(await choices.getByRole('button', { name: 'Create my private group' }).count(), 0);
      assert.equal(await choices.getByRole('button', { name: /Film collective/ }).isDisabled(), true);
      assert.equal(await choices.getByRole('button', { name: /Community archive/ }).isDisabled(), true);
      assert.equal(await choices.getByRole('button', { name: /The picnic club Members only Selected/ }).count(), 1);
      assert.equal(await destinationPage.evaluate(el => el.scrollWidth > el.clientWidth), false);
      const one = choices.getByRole('button', { name: /The picnic club/ });
      const three = choices.getByRole('button', { name: /Field notes/ });
      const nine = choices.getByRole('button', { name: /The Very Long Name/ });
      await nine.locator('.pa-journal__avatar-more').waitFor();
      await three.getByText('TR', { exact: true }).waitFor();
      await three.getByText('CL', { exact: true }).waitFor();
      await checkTitle(one);
      await checkTitle(three);
      await checkTitle(nine, true);
      const ownProfile = choices.getByRole('button', { name: /My public profile/ });
      await ownProfile.locator('img[referrerpolicy="no-referrer"]').waitFor();
      for (const [row, label, count] of [[one, audienceLabel(1), 1], [three, audienceLabel(3), 3],
        [nine, audienceLabel(9), 6], [ownProfile, audienceLabel(1, 'Profile'), 1]]) {
        assert.equal(await accessibleDescription(row), label);
        assert.equal(await avatarCount(row), count);
      }
      assert.equal(await nine.locator('.pa-journal__avatar-more').textContent(), '+4');
      assert.equal(await accessibleDescription(choices.getByRole('button', { name: /Film collective/ })), 'Member list unavailable');
      await decodeAvatars(choices);
      await avatarShot('open-list');
      await shot('post-to');
      if (!mobile) {
        await page.keyboard.press('Tab');
        assert.equal(await choices.getByRole('button', { name: /My public profile/ }).evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Escape');
        assert.equal(await chooser.evaluate(el => el === document.activeElement), true);
        await activate(chooser);
      } else {
        await activate(destinationPage.getByRole('button', { name: 'Back', exact: true }));
        assert.equal(await chooser.evaluate(el => el === document.activeElement), true);
        await activate(chooser);
      }
      await activate(three);
      await chooser.getByText('Field notes', { exact: true }).waitFor();
      await chooser.getByText('TR', { exact: true }).waitFor();
      await checkTitle(chooser);
      await decodeAvatars(chooser);
      await avatarShot('closed-three-members');
      await activate(chooser);
      await activate(nine);
      await chooser.locator('.pa-journal__avatar-more').waitFor();
      await checkTitle(chooser, true);
      await decodeAvatars(chooser);
      await avatarShot('closed-nine-members');
      await activate(chooser);
      await activate(choices.getByRole('button', { name: /My public profile/ }));
      const publicShare = dialog.getByRole('button', { name: 'Share publicly', exact: true });
      const readyPublicShare = publicShare.and(dialog.locator('button:enabled'));
      await readyPublicShare.waitFor();
      assert.equal(await chooser.evaluate(el => el === document.activeElement), true);
      await chooser.getByText('Public — anyone can see', { exact: true }).waitFor();
      await chooser.locator('img[referrerpolicy="no-referrer"]').waitFor();
      await decodeAvatars(chooser);
      assert.equal(await accessibleDescription(chooser), audienceLabel(1, 'Profile'));
      await avatarShot('closed-public-profile');
      assert.equal(await dialog.getByPlaceholder('What was the story?').inputValue(), 'A day outside');
      await shot('public-profile');
      assert.equal(submitCount, 0, 'choosing the public profile does not submit a gallery');
      assert.equal(lastDestination, 'profile');
      await activate(dialog.getByRole('button', { name: 'Cancel', exact: true }));
      await activate(journal.getByRole('button', { name: 'Make a gallery' }));
      await publicShare.waitFor();
      assert.equal(submitCount, 0, 'a remembered public choice still requires the Share button');
      await activate(chooser);
      await activate(choices.getByRole('button', { name: /The picnic club/ }));
      await share.waitFor();
      assert.equal(lastDestination, picnic.id);
      assert.equal(submitCount, 0, 'choosing a private destination also leaves the draft unposted');

      posting = { state: 'preparing', current: 1, total: 2 };
      await share.click();
      await dialog.getByText('Preparing photo 1 of 2…').scrollIntoViewIfNeeded();
      assert.equal(await share.isDisabled(), true);
      assert.equal(await dialog.getByRole('button', { name: 'Cancel' }).isDisabled(), true);
      assert.deepEqual(submitted.ids, ['photo-1', 'photo-0']);
      assert.equal(submitted.destination, picnic.id);
      assert.equal(submitted.expectedAccount, fixtures.accountDid);
      assert.equal(submitted.expectedVisibility, 'members');
      assert.equal(submitted.title, 'Late summer');
      await shot('compose-preparing');
      posting = { state: 'uploading', current: 2, total: 2 };
      await dialog.getByText('Uploading photo 2 of 2…').scrollIntoViewIfNeeded();
      await shot('compose-uploading');
      posting = { state: 'posting' };
      await dialog.getByText('Posting the gallery…').scrollIntoViewIfNeeded();
      await shot('compose-posting');
      posting = { state: 'failed', message: 'BB couldn’t upload one of these photos. Try sharing again.' };
      await dialog.getByRole('alert').scrollIntoViewIfNeeded();
      assert.equal(await dialog.getByLabel('Title').inputValue(), 'Late summer');
      assert.equal(await share.isEnabled(), true);
      await shot('compose-failed');

      posting = { state: 'uncertain', message: 'Grain may have posted this gallery. Check its status or look in the group before sharing it again.' };
      await share.click();
      const check = dialog.getByRole('button', { name: 'Check share status' });
      await check.scrollIntoViewIfNeeded();
      assert.equal(await dialog.getByLabel('Title').isDisabled(), true);
      await shot('compose-uncertain');
      posting = { state: 'shared', url: null };
      await check.click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(submitted.checkOnly, true);
      await journal.getByText('Shared with The picnic club.', { exact: true }).waitFor();
      await journal.getByRole('region', { name: 'Selected photos' }).waitFor({ state: 'hidden' });
      assert.equal(submitCount, 3);
      assert.deepEqual(errors, []);
      await shot('compose-shared');

      await selectTile(0);
      await activate(journal.getByRole('button', { name: 'Make a gallery' }));
      await dialog.getByLabel('Title').fill('A public gallery');
      await activate(chooser);
      await activate(choices.getByRole('button', { name: /My public profile/ }));
      assert.equal(submitCount, 3);
      posting = { state: 'shared', url: null };
      await readyPublicShare.waitFor();
      await activate(readyPublicShare);
      await journal.getByText('Shared publicly.', { exact: true }).waitFor();
      assert.equal(submitted.destination, 'profile');
      assert.equal(submitted.expectedVisibility, 'public');
      assert.equal(submitCount, 4);
      assert.deepEqual(errors, []);
      await context.close();
      console.log(`Gallery destinations, consent, remembered choice and share recovery at ${width}px passed`);
      continue;
    }
    const tiles = journal.locator('.pa-journal__tile');
    const scroller = page.locator('.pa-journal__scroll');
    const capture = name => page.screenshot({ path: `${artifacts}/journal4-${name}-${width}.png`, animations: 'disabled', scale: 'css' });
    const hasImage = index => page.waitForFunction(i => document.querySelector(`[data-photo-index="${i}"] img`)?.naturalWidth > 0, index);
    const fillVisible = () => page.waitForFunction(() => {
      const viewport = document.querySelector('.pa-journal__scroll').getBoundingClientRect();
      const visible = [...document.querySelectorAll('.pa-journal__tile')].filter(button => {
        const box = button.getBoundingClientRect();
        return box.bottom > viewport.top && box.top < viewport.bottom;
      });
      return visible.length > 10 && visible.every(button => button.querySelector('img')?.naturalWidth > 0);
    });
    if (pinchOnly) {
      await scroller.waitFor();
      await page.waitForFunction(() => document.querySelector('.pa-journal__scroll')?.scrollHeight > 100_000);
      // Start away from the ends of the library, where native scroll limits
      // would otherwise prevent an exact vertical anchor.
      await scroller.evaluate(element => { element.scrollTop = Math.floor(element.scrollHeight * .34); });
      if (baseline) await page.waitForFunction(() => document.querySelector('.pa-journal__tile img.is-decoded'));
      else {
        await page.waitForFunction(() => ['webgl2', 'webgl'].includes(document.querySelector('.pa-journal__scroll')?.dataset.gridRenderer)
          || document.querySelector('.pa-journal__scroll')?.dataset.gridRenderer === 'dom');
        assert.equal(await scroller.getAttribute('data-grid-renderer'), process.env.BB_REVIEW_WEBGL1 === '1' ? 'webgl' : 'webgl2');
        await page.waitForFunction(() => window.journalUploads >= 1);
      }
      if (gpuOnly) await reviewGpu(page, client, journal, scroller, width);
      else await benchmarkPinch(page, client, scroller, mobile);
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    await journal.getByText('Your photos will appear here').waitFor();
    assert.equal(await journal.getByRole('link', { name: 'Open iCloud settings' }).getAttribute('href'), '/plugins/icloud?configure=icloud');
    status.apple = 'shared';
    const started = await page.evaluate(() => performance.now());
    await journal.getByRole('button', { name: 'Try again' }).click();
    await journal.getByText('Loading photos · 3,200 of 10,000').waitFor();
    const progress = journal.getByRole('progressbar');
    assert.equal(await progress.getAttribute('value'), '3200');
    await hasImage(0);
    const firstTiles = Math.round(await page.evaluate(from => performance.now() - from, started));
    await fillVisible();
    assert.equal(await journal.evaluate(element => element.scrollWidth > element.clientWidth), false);
    const initialHeight = await scroller.evaluate(element => element.scrollHeight);
    assert.ok(initialHeight > 200_000, `Expected full scroll height, got ${initialHeight}`);
    await capture('progress');

    const refreshed = page.waitForResponse(response => {
      const request = response.request();
      if (!new URL(request.url()).pathname.endsWith('/rpc/photoAssets')) return false;
      const body = request.postDataJSON();
      return (body?.input ?? body).offset === 0;
    });
    ready = true;
    await progress.waitFor({ state: 'hidden' });
    await journal.getByText('10,000 items', { exact: true }).waitFor();
    await refreshed;
    const settledCalls = indexCalls;
    assert.ok(Math.abs(await scroller.evaluate(element => element.scrollHeight) - initialHeight) < 4);
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight * .675; });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-photo-index]')].some(
      button => Number(button.dataset.photoIndex) > 6700 && button.querySelector('img')?.naturalWidth > 0));
    await fillVisible();
    const deep = await journal.evaluate(element => ({
      nodes: element.querySelectorAll('*').length,
      tiles: element.querySelectorAll('.pa-journal__tile').length,
      layers: element.querySelectorAll('.pa-journal__grid-layer').length,
    }));
    assert.ok(deep.tiles < 100 && deep.nodes < 400);
    assert.ok(pageCalls.some(offset => offset >= 6600 && offset <= 6800));
    await capture('deep');

    const pick = journal.getByLabel('Jump to month');
    await pick.selectOption('87', { force: true });
    await hasImage(8700);
    await fillVisible();
    const monthName = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(`${monthStarts[87].month}-01T12:00:00Z`));
    await journal.getByRole('heading', { name: monthName }).waitFor();
    const timeline = journal.getByRole('slider', { name: 'Scrub by month' });
    assert.equal(await timeline.getAttribute('aria-valuetext'), monthName);
    await journal.getByText('Tuesday 27', { exact: true }).waitFor();
    await timeline.focus();
    await timeline.press('ArrowDown');
    await hasImage(8800);
    await fillVisible();
    await capture('jump');
    await pick.selectOption('87', { force: true });
    await hasImage(8700);

    const columns = async expected => {
      try {
        await page.waitForFunction(count =>
          parseInt(document.querySelector('.pa-journal__zoom [role=status]')?.textContent, 10) === count, expected);
      } catch (error) {
        const actual = await page.evaluate(() => document.querySelector('.pa-journal__zoom [role=status]')?.textContent ?? 'no grid');
        throw new Error(`Expected ${expected} columns at ${width}px, found ${actual}`, { cause: error });
      }
    };
    const canvas = page.locator('.pa-journal__grid-layer:not(.pa-journal__grid-ghost)');
    const stepOut = journal.getByRole('button', { name: 'Zoom out' });
    const stepIn = journal.getByRole('button', { name: 'Zoom in' });
    const push = locator => mobile ? locator.tap() : locator.click();
    const gridCounts = mobile ? [3, 5, 9, 15] : [6, 10, 18, 30];
    await columns(gridCounts[0]);
    await fillVisible();
    await capture('grid-default');
    const gridBox = await scroller.boundingBox();
    const pinchX = gridBox.x + gridBox.width * .46;
    const pinchY = gridBox.y + 220;
    const zoomAnchor = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-photo-index]')?.dataset.photoIndex,
      { x: pinchX, y: pinchY });
    assert.ok(zoomAnchor, 'Pinch starts over a photo');
    const pinchGrid = (start, end) => touchGesture(client, [touchPoint(pinchX - start, pinchY, 0), touchPoint(pinchX + start, pinchY, 1)],
      [touchPoint(pinchX - end, pinchY, 0), touchPoint(pinchX + end, pinchY, 1)]);
    if (mobile) await pinchGrid(75, 55);
    else {
      await page.mouse.move(pinchX, pinchY);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, 80);
      await page.keyboard.up('Control');
    }
    await columns(gridCounts[1]);
    assert.equal(await journal.getByRole('region', { name: 'Selected photos' }).count(), 0);
    await fillVisible();
    await canvas.evaluate(async element => { await Promise.allSettled(element.getAnimations().map(animation => animation.finished)); });
    const anchored = await journal.locator(`[data-photo-index="${zoomAnchor}"]`).boundingBox();
    assert.ok(anchored && pinchY >= anchored.y - 2 && pinchY <= anchored.y + anchored.height + 2);
    assert.ok(pinchX >= anchored.x - anchored.width / 2 && pinchX <= anchored.x + anchored.width * 1.5);
    await capture('grid-middle');
    if (mobile) await pinchGrid(75, 48);
    else await page.keyboard.press('Control+-');
    await columns(gridCounts[2]);
    lastVersions.clear();
    // Let the touch recognizer settle before changing from a pinch to a tap.
    if (mobile) await page.waitForTimeout(450);
    await push(stepOut);
    await columns(gridCounts[3]);
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight * .62; });
    await fillVisible();
    assert.deepEqual([...lastVersions], ['thumb']);
    const dense = await journal.evaluate(element => ({
      nodes: element.querySelectorAll('*').length,
      gridNodes: element.querySelector('.pa-journal__canvas').querySelectorAll('*').length,
      tiles: element.querySelectorAll('.pa-journal__tile').length,
      layers: element.querySelectorAll('.pa-journal__grid-layer').length,
    }));
    assert.ok(dense.tiles < 1_000 && dense.gridNodes < 2_000);
    await capture('grid-dense');
    const frameStats = await scroller.evaluate(element => new Promise(resolve => {
      const deltas = [];
      let previous;
      const base = element.scrollTop;
      function frame(now) {
        if (previous !== undefined) deltas.push(now - previous);
        previous = now;
        element.scrollTop = base - deltas.length * 67;
        if (deltas.length < 90) requestAnimationFrame(frame);
        else resolve({ sampled: deltas.length, over25ms: deltas.filter(delta => delta > 25).length,
          worstMs: Math.round(Math.max(...deltas)), missed: deltas.reduce((sum, delta) => sum + Math.max(0, Math.round(delta / 16.67) - 1), 0) });
      }
      requestAnimationFrame(frame);
    }));
    assert.equal(indexCalls, settledCalls);
    await page.goto(`${base}/plugins/photos/journal`, { waitUntil: 'domcontentloaded' });
    await columns(gridCounts[3]);
    for (const expected of gridCounts.slice(0, 3).reverse()) { await push(stepIn); await columns(expected); }
    if (mobile) await pinchGrid(48, 105);
    else await page.keyboard.press('Meta+=');
    await columns(mobile ? 1 : 2);
    // Give the OS touch recognizer a chance to finish the pinch before the next tap.
    if (mobile) await page.waitForTimeout(380);
    await push(stepOut);
    await columns(gridCounts[0]);
    await pick.selectOption('87', { force: true });
    await hasImage(8700);

    const first = journal.locator('[data-photo-index="8700"]');
    const second = journal.locator('[data-photo-index="8701"]');
    const tray = journal.getByRole('region', { name: 'Selected photos' });
    await first.scrollIntoViewIfNeeded();
    const top = await scroller.evaluate(el => el.scrollTop);
    if (mobile) await first.tap();
    else { await first.focus(); await page.keyboard.press('Enter'); }
    await tray.getByText('1 photo', { exact: true }).waitFor();
    assert.equal(await first.getAttribute('aria-pressed'), 'true');
    await push(journal.getByRole('button', { name: 'View photo' }));
    const viewer = page.getByRole('dialog', { name: 'Photo viewer' });
    const full = viewer.locator('.pa-journal__viewer-full');
    const stage = viewer.locator('.pa-journal__viewer-stage');
    const picture = viewer.locator('.pa-journal__viewer-picture');
    await full.waitFor();
    await viewer.getByText('August 27, 2019').waitFor();
    assert.equal(await full.evaluate(img => img.naturalWidth), 1080);
    const initial = await full.getAttribute('src');
    await page.keyboard.press('ArrowLeft');
    await viewer.getByText('September 8, 2019').waitFor();
    await full.waitFor();
    assert.notEqual(await full.getAttribute('src'), initial);
    await page.keyboard.press('ArrowRight');
    await viewer.getByText('August 27, 2019').waitFor();
    await full.waitFor();
    await viewer.getByRole('button', { name: 'Remove from selection' }).click();
    await viewer.getByRole('button', { name: 'Add to selection' }).click();
    const box = await stage.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    if (mobile) {
      await touchGesture(client, [touchPoint(x - 35, y, 0), touchPoint(x + 35, y, 1)],
        [touchPoint(x - 90, y, 0), touchPoint(x + 90, y, 1)]);
      const before = await picture.evaluate(el => el.style.transform);
      assert.match(before, /scale\(2\./);
      await touchGesture(client, [touchPoint(x, y)], [touchPoint(x - 70, y + 35)]);
      assert.notEqual(await picture.evaluate(el => el.style.transform), before);
    } else {
      await page.mouse.dblclick(x, y);
      assert.match(await picture.evaluate(el => el.style.transform), /scale\(2\.5\)/);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 62, y, { steps: 8 });
      await page.mouse.up();
      assert.match(await picture.evaluate(el => el.style.transform), /translate3d\(62px/);
    }
    await capture('viewer-zoomed');
    if (mobile) {
      await page.touchscreen.tap(x, y);
      await page.touchscreen.tap(x, y);
      await page.waitForFunction(() => document.querySelector('.pa-journal__viewer-picture')?.style.transform.endsWith('scale(1)'));
      const beforeSwipe = await full.getAttribute('src');
      await touchGesture(client, [touchPoint(x + 80, y)], [touchPoint(x - 80, y)]);
      await page.waitForFunction(src => {
        const next = document.querySelector('.pa-journal__viewer-full')?.getAttribute('src');
        return next && next !== src;
      }, beforeSwipe);
      await touchGesture(client, [touchPoint(x, y)], [touchPoint(x + 6, y + 130)]);
    } else await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.dataset.photoIndex === '8700', null, { timeout: 3000 })
      .catch(async error => {
        const active = await page.evaluate(() => ({
          tag: document.activeElement?.tagName, index: document.activeElement?.dataset.photoIndex,
          panelState: document.querySelector('[data-testid="secondary-panel-shelf"]')?.getAttribute('data-state'),
          visualScale: visualViewport?.scale, dialog: document.querySelector('dialog[open]')?.className,
        }));
        throw new Error(`Viewer did not restore tile focus: ${JSON.stringify(active)}`, { cause: error });
      });
    assert.equal(await scroller.evaluate(el => el.scrollTop), top);

    assert.equal(await first.textContent(), '1');
    await first.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await second.evaluate(element => element === document.activeElement), true);
    await page.keyboard.press('Space');
    assert.equal(await second.textContent(), '2');
    await tray.getByText('2 photos').waitFor();
    await capture('selected');
    assert.equal(await journal.getByRole('button', { name: 'Select', exact: true }).count(), 0);

    const make = tray.getByRole('button', { name: 'Make a gallery' });
    await make.click();
    const sheet = page.getByRole('dialog', { name: 'New gallery' });
    const cancel = sheet.getByRole('button', { name: 'Cancel', exact: true });
    assert.equal(await cancel.evaluate(element => element === document.activeElement), true);
    const title = sheet.getByLabel('Title');
    await title.fill('Ä'.repeat(80));
    assert.equal(Buffer.byteLength(await title.inputValue()), 100);
    await title.fill('Late summer');
    const words = sheet.getByPlaceholder('What was the story?');
    await words.fill('🌲'.repeat(300));
    assert.equal(Buffer.byteLength(await words.inputValue()), 1000);
    await words.fill('');
    await cancel.focus();
    await sheet.getByRole('button', { name: /^Post to The picnic club/ }).waitFor();
    await capture('compose');
    const cancelTop = (await cancel.boundingBox()).y;
    await sheet.locator('.pa-journal__sheet-body').evaluate(element => {
      element.querySelector('textarea').style.height = '1000px';
      element.scrollTop = element.scrollHeight;
    });
    assert.equal((await cancel.boundingBox()).y, cancelTop, 'Cancel stays visible when the sheet body scrolls');
    await cancel.click();
    await sheet.waitFor({ state: 'hidden' });
    await tray.getByText('2 photos').waitFor();
    await make.click();
    assert.equal(await title.inputValue(), 'Late summer');
    if (mobile) {
      const bar = await sheet.locator('.pa-journal__sheet-bar').boundingBox();
      const grabX = bar.x + bar.width / 2;
      await touchGesture(client, [touchPoint(grabX, bar.y + 10)], [touchPoint(grabX + 8, bar.y + 120)]);
    } else await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    await tray.getByText('2 photos').waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Make a gallery');

    await journal.getByRole('button', { name: 'Albums' }).click();
    assert.equal(await journal.getByRole('button', { name: 'Hidden' }).count(), 0);
    await journal.getByRole('button', { name: 'Trips' }).click();
    await journal.getByRole('heading', { name: 'Trips' }).waitFor();
    await page.keyboard.press('Escape');
    await journal.getByRole('heading', { name: 'Albums' }).waitFor();
    await journal.getByRole('button', { name: 'Trips' }).click();
    await journal.getByRole('button', { name: 'Family' }).click();
    await journal.getByRole('alert').getByText('This album couldn’t be opened.').waitFor();
    albumError = false;
    await journal.getByRole('alert').getByRole('button', { name: 'Try again' }).click();
    await hasImage(0);
    assert.equal(await tiles.count(), 12);
    await journal.getByRole('button', { name: '‹ Back' }).click();
    await journal.getByRole('heading', { name: 'Trips' }).waitFor();
    await journal.getByRole('button', { name: '‹ Back' }).click();
    await journal.getByRole('button', { name: 'Empty' }).click();
    await journal.getByText('There are no photos in this album yet.').waitFor();
    await page.keyboard.press('Escape');
    await journal.getByRole('button', { name: 'Close', exact: true }).click();
    const beforeRevisit = imageCalls.filter(id => id === 0).length;
    await hasImage(0);
    assert.equal(imageCalls.filter(id => id === 0).length, beforeRevisit);

    const reopen = async override => {
      indexOverride = override;
      await page.reload({ waitUntil: 'domcontentloaded' });
    };
    const captureRecovery = async name => {
      assert.equal(await journal.evaluate(element => element.scrollWidth > element.clientWidth), false);
      await page.screenshot({ path: `${artifacts}/journal4-${name}-${width}.png`, animations: 'disabled', scale: 'css' });
    };
    const indexError = 'Could not update the iCloud Photos index. Try again shortly.';
    await reopen({ state: 'error', error: indexError });
    const refresh = journal.getByRole('status').filter({ hasText: 'Couldn’t check for new photos.' });
    await refresh.waitFor();
    await fillVisible();
    assert.equal(await journal.getByRole('alert').count(), 0);
    assert.equal(await journal.getByRole('link', { name: 'Open iCloud settings' }).count(), 0);
    await captureRecovery('refresh');
    await journal.getByRole('button', { name: 'Albums', exact: true }).focus();
    await page.keyboard.press('Tab');
    const retry = journal.getByRole('button', { name: 'Try again' });
    assert.equal(await retry.evaluate(element => element === document.activeElement && element.matches(':focus-visible')), true);
    indexOverride = undefined;
    await page.keyboard.press('Enter');
    await refresh.waitFor({ state: 'hidden' });
    await hasImage(0);

    await reopen({ state: 'error', indexed: 0, total: null, updatedAt: null, error: indexError });
    const alert = journal.getByRole('alert');
    await alert.getByText('Couldn’t open your photos.').waitFor();
    assert.equal(await scroller.count(), 0);
    await alert.getByRole('button', { name: 'Try again' }).waitFor();
    await captureRecovery('first-run');

    await reopen({ state: 'ready', error: 'Reconnect Apple in iCloud settings.' });
    await alert.getByText('Reconnect Apple in iCloud settings.').waitFor();
    assert.equal(await alert.getByRole('link', { name: 'Open iCloud settings' }).getAttribute('href'), '/plugins/icloud?configure=icloud');
    await fillVisible();
    await captureRecovery('reconnect');
    const hostClose = page.getByRole('button', { name: 'Close pane', exact: true });
    assert.equal(await journal.getByRole('button', { name: 'Close', exact: true }).count(), 0);
    await hostClose.click();
    await journal.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    await context.close();
    console.log(JSON.stringify({ width, firstTilesMs: firstTiles, deep, dense, frameStats }));
  }
} finally { await browser.close(); }

function zoomInput(client, mobile, { x, y }, ratio, steps) {
  // Stay clear of the mobile host's edge-swipe navigation region.
  const radius = 115 / Math.max(1, ratio);
  const points = fraction => {
    const half = radius * ratio ** fraction;
    return [touchPoint(x - half, y, 0), touchPoint(x + half, y, 1)];
  };
  return {
    start: () => mobile && client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(0) }),
    move: step => mobile
      ? client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(step / steps) })
      : client.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y, modifiers: 2, deltaX: 0, deltaY: -Math.log(ratio) / (.006 * steps),
      }),
    end: () => mobile && client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
  };
}

async function columnsShown(page) {
  return parseInt(await page.locator('.pa-journal__zoom [role=status]').textContent(), 10);
}
function waitForColumns(page, columns) {
  return page.waitForFunction(expected =>
    parseInt(document.querySelector('.pa-journal__zoom [role=status]')?.textContent, 10) === expected, columns);
}
function reviewPoint(box) {
  return { x: Math.round(box.x + box.width * .48), y: Math.round(box.y + box.height * .42) };
}

async function benchmarkPinch(page, client, scroller, mobile) {
  const before = baseline ? 'before' : 'after';
  const width = mobile ? 390 : 1280;
  const box = await scroller.boundingBox();
  const point = reviewPoint(box);
  const count = await columnsShown(page);
  const dense = mobile ? 15 : 30;
  const results = [];
  const trace = [];
  client.on('Tracing.dataCollected', event => trace.push(...event.value));
  await client.send('Tracing.start', {
    categories: `toplevel,blink.user_timing${diagnose ? ',devtools.timeline,v8' : ''}`, transferMode: 'ReportEvents',
  });

  async function measure(kind, throttle, crossings, run) {
    const tag = `journal6-${kind}-${throttle}`;
    await page.evaluate(async tag => {
      const frames = [], longTasks = [];
      let raf;
      const sample = time => { frames.push(time); raf = requestAnimationFrame(sample); };
      const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries()));
      observer.observe({ type: 'longtask' });
      await new Promise(resolve => requestAnimationFrame(time => {
        performance.mark(tag + '-start');
        sample(time);
        resolve();
      }));
      window.journalMeasure = () => {
        performance.mark(tag + '-end');
        cancelAnimationFrame(raf);
        longTasks.push(...observer.takeRecords());
        observer.disconnect();
        const deltas = frames.slice(1).map((time, index) => time - frames[index]);
        const round = duration => Math.round(duration * 10) / 10;
        return {
          samples: deltas.length,
          dropped: deltas.reduce((sum, delta) => sum + Math.max(0, Math.round(delta / (1000 / 60)) - 1), 0),
          worstFrameMs: round(Math.max(0, ...deltas)),
          p95FrameMs: round(deltas.sort((a, b) => a - b)[Math.floor(deltas.length * .95)] ?? 0),
          longTasks: longTasks.length,
          longestLongTaskMs: round(Math.max(0, ...longTasks.map(task => task.duration))),
        };
      };
    }, tag);
    const extra = await run();
    const metrics = await page.evaluate(() => window.journalMeasure());
    results.push({ build: before, width, kind, throttle, crossings, ...extra, ...metrics, tag });
  }

  const distance = mobile ? .052 : .055;
  for (const throttle of [1, 4]) {
    await client.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    for (const [direction, ratio, target] of [['out', distance, dense], ['in', 1 / distance, count]]) {
      await measure(`pinch-${direction}`, throttle, 4, async () => {
        const steps = 52;
        const input = zoomInput(client, mobile, point, ratio, steps);
        await input.start();
        // Feed input independently of the renderer's acknowledgements.
        await Promise.all(Array.from({ length: steps }, (_, i) => delay(i * 22).then(() => input.move(i + 1))));
        await input.end();
        await delay(450);
        await waitForColumns(page, target);
      });
      if (direction === 'out') {
        await delay(500);
        await measure('dense-fling', throttle, 0, async () => {
          const from = await scroller.evaluate(el => el.scrollTop);
          if (mobile) {
            const fromY = Math.round(box.y + box.height * .83);
            const toY = Math.round(box.y + box.height * .20);
            await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchPoint(point.x, fromY)] });
            for (let step = 1; step <= 9; step++) {
              await delay(14);
              await client.send('Input.dispatchTouchEvent', {
                type: 'touchMove', touchPoints: [touchPoint(point.x, fromY + (toY - fromY) * (step / 9) ** 1.25)],
              });
            }
            await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else await client.send('Input.synthesizeScrollGesture', {
            x: point.x, y: point.y, yDistance: -1050, speed: 3300, preventFling: false, gestureSourceType: 'mouse',
          });
          await delay(950);
          const to = await scroller.evaluate(el => el.scrollTop);
          assert.ok(to - from >= (mobile ? 200 : 800), `Native scroll moved only ${Math.round(to - from)}px`);
          return { movedPx: Math.round(to - from) };
        });
        await scroller.evaluate((el, top) => { el.scrollTop = top; },
          await scroller.evaluate(el => Math.floor(el.scrollHeight * .34)));
        await delay(500);
      }
    }
    await delay(650);
  }
  await client.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const done = new Promise(resolve => client.once('Tracing.tracingComplete', resolve));
  await client.send('Tracing.end');
  await done;
  const marks = new Map(trace.filter(event => event.cat === 'blink.user_timing' && event.name.startsWith('journal6-'))
    .map(event => [event.name, event]));
  const renderer = marks.get(results[0].tag + '-start');
  assert.ok(renderer, 'Missing renderer trace markers');
  const tasks = trace.filter(event => event.pid === renderer.pid && event.tid === renderer.tid && event.ph === 'X'
    && (event.name === 'RunTask' || event.name === 'ThreadControllerImpl::RunTask'));
  assert.ok(tasks.length, 'Missing renderer main-thread tasks');
  for (const { tag, ...metrics } of results) {
    const start = marks.get(tag + '-start').ts;
    const end = marks.get(tag + '-end').ts;
    const longest = tasks.filter(task => task.ts < end && task.ts + task.dur > start)
      .reduce((max, task) => (max?.dur ?? 0) < task.dur ? task : max, null);
    const longestTaskMs = Math.round((longest?.dur ?? 0) / 100) / 10;
    console.log(JSON.stringify({ ...metrics, longestTaskMs,
      droppedPerLevel: metrics.crossings ? metrics.dropped / metrics.crossings : undefined }));
    if (diagnose && longest) {
      const work = trace.filter(event => event.pid === renderer.pid && event.tid === renderer.tid &&
        event.ph === 'X' && event.ts >= longest.ts && event.ts + event.dur <= longest.ts + longest.dur && event !== longest)
        .sort((a, b) => b.dur - a.dur).slice(0, 15)
        .map(event => ({ name: event.name, fn: event.args?.data?.functionName, type: event.args?.data?.type,
          ms: Math.round(event.dur / 100) / 10 }));
      console.log(JSON.stringify({ diagnosticFor: tag, task: longest.name, work }));
    }
  }
}

async function reviewGpu(page, client, journal, scroller, width) {
  const mobile = width === 390;
  const shot = name => page.screenshot({ path: `${artifacts}/journal6-${name}-${width}.png`, scale: 'css' });
  const canvas = scroller.locator('.pa-journal__gpu-canvas');
  const point = reviewPoint(await canvas.boundingBox());
  const start = await columnsShown(page);
  const dense = mobile ? 15 : 30;
  const ratio = mobile ? .052 : .055;
  const coordinate = async tile => {
    const box = await tile.boundingBox();
    const view = await canvas.boundingBox();
    assert.ok(box);
    return { x: box.x + box.width / 2, y: (Math.max(box.y, view.y) + Math.min(box.y + box.height, view.y + view.height)) / 2 };
  };
  const clickPoint = async ({ x, y }) => {
    await page.evaluate(({ x, y }) => {
      if (!document.elementFromPoint(x, y)?.matches('canvas.pa-journal__gpu-canvas')) throw new Error('Point did not hit the canvas');
    }, { x, y });
    if (mobile) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
  };
  async function captureZoom(size, expected, direction) {
    const steps = 26;
    const before = await canvas.boundingBox();
    const input = zoomInput(client, mobile, point, size, steps);
    await input.start();
    for (let step = 1; step <= 12; step++) await input.move(step);
    assert.equal(await scroller.getAttribute('data-grid-zooming'), '');
    assert.ok(Math.abs((await canvas.boundingBox()).x - before.x) < 1, 'BB stays in place during the grid gesture');
    const screenshot = shot(`zoom-${direction}-mid`);
    for (let step = 13; step <= steps; step++) {
      await delay(28);
      await input.move(step);
    }
    await screenshot;
    await input.end();
    await waitForColumns(page, expected);
    await page.waitForFunction(() => !document.querySelector('.pa-journal__scroll').hasAttribute('data-grid-zooming'));
    await shot(`zoom-${direction}-settled`);
  }
  async function filled(fraction) {
    try {
      await page.waitForFunction(fraction =>
        window.journalPaint?.total > 0 && window.journalPaint.textured / window.journalPaint.total >= fraction,
      fraction, { timeout: 75_000 });
    } catch (error) {
      const paint = await page.evaluate(() => ({
        ...window.journalPaint, uploads: window.journalUploads,
        accessibleTiles: document.querySelectorAll('.pa-journal__gpu-tile').length,
      }));
      throw new Error(`GPU preview did not reach ${fraction} textured coverage at ${width}px (${JSON.stringify(paint)})`, { cause: error });
    }
  }
  await captureZoom(ratio, dense, 'out');
  await filled(.92);
  assert.equal(await page.evaluate(() => window.journalContext.getError()), 0);
  await shot('densest');
  assert.equal(await canvas.count(), 1);
  assert.equal(await journal.locator('.pa-journal__grid-layer').count(), 0);
  await captureZoom(1 / ratio, start, 'in');
  await filled(.99);

  const midpoint = await page.waitForFunction(({ x, y }) => [...document.querySelectorAll('button[data-photo-index]')].find(element => {
    const rect = element.getBoundingClientRect();
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  })?.dataset.photoIndex, point).then(handle => handle.jsonValue());
  const tile = journal.locator(`[data-photo-index="${midpoint}"]`);
  const location = await coordinate(tile);
  await page.waitForTimeout(370);
  await clickPoint(location);
  assert.equal(await tile.getAttribute('aria-pressed'), 'true');
  await journal.getByRole('button', { name: 'View photo' }).click();
  const viewer = page.getByRole('dialog', { name: 'Photo viewer' });
  const full = viewer.locator('.pa-journal__viewer-full');
  await full.waitFor();
  await full.evaluate(async img => { await Promise.allSettled(img.getAnimations().map(animation => animation.finished)); });
  await shot('viewer');
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'hidden' });
  await page.waitForFunction(at => document.activeElement?.dataset.photoIndex === at, midpoint);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(expected => document.activeElement?.dataset.photoIndex === expected, String(Number(midpoint) + start));
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(at => document.activeElement?.dataset.photoIndex === at, midpoint);
  await shot('keyboard-focus');

  assert.equal(await tile.getAttribute('aria-pressed'), 'true');
  await journal.locator('.pa-journal__gpu-mark:not([hidden]) .pa-journal__badge:not([hidden])').waitFor();
  await shot('select');
  await clickPoint(await coordinate(tile));
  assert.equal(await tile.getAttribute('aria-pressed'), 'false');
  await journal.getByRole('region', { name: 'Selected photos' }).waitFor({ state: 'hidden' });

  const previous = await scroller.evaluate(el => el.scrollTop);
  const lost = await page.evaluate(() => {
    window.journalLoseContext = window.journalContext.getExtension('WEBGL_lose_context');
    window.journalLoseContext?.loseContext();
    return !!window.journalLoseContext;
  });
  if (lost) {
    await page.waitForFunction(() => document.querySelector('.pa-journal__scroll').dataset.gridRenderer === 'dom');
    await journal.locator('.pa-journal__tile img.is-decoded').first().waitFor();
    await shot('dom-fallback');
    await page.evaluate(() => window.journalLoseContext.restoreContext());
    await page.waitForFunction(() => document.querySelector('.pa-journal__scroll').dataset.gridRenderer.startsWith('webgl'));
    assert.equal(await scroller.evaluate(el => el.scrollTop), previous);
  }

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await journal.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await waitForColumns(page, mobile ? 3 : 6);
  assert.equal(await scroller.getAttribute('data-grid-zooming'), null);
  const oldWidth = (await canvas.boundingBox()).width;
  await page.setViewportSize({ width: mobile ? 680 : 1000, height: mobile ? 390 : 750 });
  await page.waitForFunction(width => {
    const canvas = document.querySelector('.pa-journal__gpu-canvas');
    if (!canvas || !canvas.clientHeight || canvas.clientWidth === width) return false;
    const ratio = Math.min(devicePixelRatio, 1.5, Math.sqrt(1_300_000 / (canvas.clientWidth * canvas.clientHeight)));
    return canvas.width === Math.round(canvas.clientWidth * ratio) && canvas.height === Math.round(canvas.clientHeight * ratio);
  }, oldWidth);
  const layout = await canvas.evaluate(el => ({ width: el.clientWidth, height: el.clientHeight, framebuffer: el.width }));
  assert.ok(layout.width > 0 && layout.height > 0 && layout.framebuffer >= layout.width);
  async function waitForJump(index) {
    await journal.locator(`[data-photo-index="${index}"]`).waitFor({ timeout: 10_000 }).catch(async error => {
      const state = await scroller.evaluate(el => ({
        top: el.scrollTop, width: el.clientWidth,
        indices: Array.from(el.querySelectorAll('[data-photo-index]')).map(tile => Number(tile.dataset.photoIndex)).slice(0, 8),
        date: el.closest('.pa-journal__browser')?.querySelector('.pa-journal__date-bar')?.textContent,
      }));
      throw new Error(`Jump to ${index} at ${width}px did not reach its row (${JSON.stringify(state)})`, { cause: error });
    });
  }
  await journal.getByLabel('Jump to month').selectOption('87', { force: true });
  await waitForJump(8700);
  await journal.getByRole('slider', { name: 'Scrub by month' }).press('ArrowDown');
  await waitForJump(8800);
  await journal.getByRole('button', { name: 'Albums' }).click();
  await journal.getByRole('button', { name: 'Empty' }).click();
  await journal.getByText('There are no photos in this album yet.').waitFor();
  console.log(JSON.stringify({ width, renderer: await scroller.getAttribute('data-grid-renderer'), restoredContext: lost, resize: layout }));
}
