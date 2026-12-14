// Real stock BB and unchanged production UI/core, with generated OAuth/provider data in a disposable source fixture.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { account as bankFixture, capture as bankCaptureFixture, TENANT } from './bank-rec-fixture.mjs';
const secondTenant = '22222222-2222-4222-8222-222222222222';
const secondBank = { ...bankFixture, AccountID: '55aaaa55-55aa-4555-8555-55aaaa555555', Name: 'Épargne & opérations' };
const pkg = fileURLToPath(new URL('../', import.meta.url));
const bb = process.env.BB_REVIEW_APP_ROOT ?? join(pkg, 'node_modules/bb-app');
const chrome = process.env.BB_REVIEW_CHROME;
assert.ok(chrome, 'Set BB_REVIEW_CHROME to a local Chrome executable');
const root = await mkdtemp(join(tmpdir(), 'xero-bb-review-')), source = join(root, 'source');
const port = Number(process.env.BB_REVIEW_PORT ?? 43028), base = `http://127.0.0.1:${port}`;
const env = { PATH: process.env.PATH, HOME: join(root, 'home'), NODE_ENV: 'production', BB_DATA_DIR: join(root, 'data'), BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1', BB_APP_URL: base, BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
await mkdir(env.HOME); await mkdir(source);
const obsidianSource = join(root, 'obsidian'); await mkdir(obsidianSource);
await writeFile(join(obsidianSource, 'package.json'), JSON.stringify({ name: 'bb-plugin-obsidian', version: '0.0.0', type: 'module', bb: { name: 'Obsidian fixture', description: 'Synthetic vault catalog for Xero settings review.', branding: { icon: 'Book' }, server: './server.ts' } }));
await symlink(join(pkg, 'node_modules'), join(obsidianSource, 'node_modules'));
await writeFile(join(obsidianSource, 'server.ts'), `
import { z } from 'zod';
export default async bb => {
  let mode = 'empty';
  bb.rpc.register({ vaultLocations: { input: z.null(), output: z.object({ vaults: z.array(z.object({ id: z.string(), root: z.string(), name: z.string() })), incomplete: z.boolean() }) }, fixtureMode: { input: z.enum(['available', 'empty', 'partial', 'failure']), output: z.null() } }, {
    vaultLocations: () => {
      if (mode === 'failure') throw new Error('SECRET PRIVATE_VAULT');
      return { vaults: mode === 'available' ? [{ id: 'mirror-a', root: 'Notebooks/Business', name: 'Business' }, { id: 'mirror-a', root: 'Notebooks/Personal', name: 'Personal' }] : [], incomplete: mode === 'partial' };
    }, fixtureMode: value => { mode = value; return null; },
  });
};
`);
for (const file of ['package.json', 'app.tsx', 'app.css', 'contract.ts', 'connection-ui.tsx', 'connection-ui.css', 'connection.ts', 'accounting.ts', 'diagnostic.ts', 'attachment.ts', 'api.ts', 'catalog.ts', 'permissions.ts', 'file-transfer.ts', 'evidence.ts', 'evidence-pdf.ts', 'evidence-ocr.ts', 'reconciliation-policy.ts', 'policy-vaults.ts', 'bank-rec.ts', 'bank-rec-store.ts', 'bank-rec-app.tsx', 'bank-rec', 'upstream', 'skills', 'references']) await cp(join(pkg, file), join(source, file), { recursive: true });
await cp(join(pkg, 'server.ts'), join(source, 'production.ts'));
for (const file of ['settings-confirmation.tsx', 'components', 'lib']) await cp(join(pkg, file), join(source, file), { recursive: true });
await symlink(join(pkg, 'node_modules'), join(source, 'node_modules'));
await writeFile(join(source, 'server.ts'), `
import plugin from './production.ts';
import { SCOPES } from './connection.ts';
import { z } from 'zod';
export default async bb => {
  let mode = 'connected', grant = SCOPES.join(' ');
  await plugin(bb, { fetcher: async (url, init) => {
    if (mode === 'failure') throw new Error('SECRET_SENTINEL PRIVATE_ACCOUNT');
    if (String(url).includes('/connect/token')) return Response.json({ access_token: 'SECRET_ACCESS', refresh_token: 'SECRET_REFRESH', expires_in: 1800, scope: grant });
    if (String(url).endsWith('/connections')) return Response.json(mode === 'empty' ? [] : mode === 'practice'
      ? [{ tenantId: '${TENANT}', tenantName: 'Example practice', tenantType: 'PRACTICE' }]
      : [{ tenantId: '${TENANT}', tenantName: 'Example organisation', tenantType: 'ORGANISATION' },
         { tenantId: '${secondTenant}', tenantName: 'Second organisation', tenantType: 'ORGANISATION' }]);
    if (String(url).includes('/Accounts')) return Response.json({ Accounts: [
      new Headers(init.headers).get('xero-tenant-id') === '${secondTenant}' ? ${JSON.stringify(secondBank)} : ${JSON.stringify(bankFixture)}
    ] });
    return Response.json({ Organisations: [{ Name: 'Example organisation' }] });
  } });
  bb.rpc.register({ fixtureMode: { input: z.enum(['connected', 'failure', 'empty', 'practice']), output: z.null() }, fixtureGrant: { input: z.string(), output: z.null() }, fixtureLegacyNote: { input: z.string(), output: z.null() } }, { fixtureMode: input => { mode = input; return null; }, fixtureGrant: input => { grant = input; return null; }, fixtureLegacyNote: async note => { await bb.storage.kv.set('policy-setting-v2', { legacyNote: note }); return null; } });
};
`);
const fd = openSync(join(root, 'bb.log'), 'w', 0o600);
const server = spawn(process.execPath, [join(bb, 'server/dist/index.js')], { env, cwd: root, stdio: ['ignore', fd, fd] }); closeSync(fd);
const exec = promisify(execFile);
const cli = async (...args) => (await exec(process.execPath, [join(bb, 'host-daemon/dist/bb'), ...args], { env, cwd: root, timeout: 90_000 })).stdout;
async function eventually(read, condition) {
  for (let i = 0; i < 120; i++) { const value = await read(); if (condition(value)) return value; await delay(250); }
  throw new Error('Timed out waiting for BB state');
}
const input = join(root, 'input.json');
async function rpc(method, value = null, pluginId = 'xero') {
  await writeFile(input, JSON.stringify(value)); const response = JSON.parse(await cli('plugin', 'rpc', 'call', pluginId, method, '--input-file', input, '--json')); return response?.result ?? response;
}
let browser;
try {
  await eventually(() => fetch(base).then(r => r.ok).catch(() => false), Boolean);
  await cli('plugin', 'install', obsidianSource, '--yes', '--json');
  await cli('plugin', 'install', source, '--yes', '--json');
  const installed = JSON.parse(await cli('plugin', 'list', '--json'));
  const xero = installed.plugins.find(plugin => plugin.id === 'xero');
  assert.deepEqual(xero.capabilities.filter(item => item.kind === 'skill').map(item => item.id).sort(), ['xero', 'xero-reconciliation']);
  assert.ok(xero.capabilities.some(item => item.kind === 'agent-tool' && item.id === 'xero_reconciliation_policy'));
  const config = await (await fetch(base + '/api/v1/system/config')).json();
  assert.ok((await fetch(base + '/api/v1/settings/general', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...config.generalSettings, onboardingCompletedAt: new Date().toISOString() }) })).ok);
  browser = await chromium.launch({ headless: true, executablePath: chrome });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  page.on('pageerror', e => console.error('Browser error:', e.message));
  // All provider navigation is intercepted; there is never a real Xero login.
  await page.route('https://login.xero.com/**', route => {
    const u = new URL(route.request().url()), callback = new URL(u.searchParams.get('redirect_uri')); callback.searchParams.set('state', u.searchParams.get('state')); callback.searchParams.set('code', 'SECRET_CODE');
    return route.fulfill({ contentType: 'text/html', body: '<main><h1>Synthetic Xero consent</h1><a href="' + callback.toString().replaceAll('&', '&amp;') + '">Approve example connection</a></main>' });
  });
  const url = base + '/plugins/xero?configure=xero';
  const region = () => page.getByRole('region', { name: 'Xero connection' });
  const artifacts = process.env.BB_REVIEW_ARTIFACTS;
  if (artifacts) await mkdir(artifacts, { recursive: true });
  async function screen(name) {
    assert.ok(await region().evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Xero region overflows');
    if (artifacts) await region().screenshot({ path: join(artifacts, name + '.png') });
  }
  const focused = element => eventually(() => element.evaluate(el => document.activeElement === el), Boolean);
  async function confirmationScreen(dialog, name) {
    const box = await dialog.boundingBox(), viewport = page.viewportSize();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height, name);
    if (artifacts) await page.screenshot({ path: join(artifacts, name + '.png') });
  }
  if (process.env.BB_REVIEW_REFERENCE_PLUGIN) {
    await cli('plugin', 'install', process.env.BB_REVIEW_REFERENCE_PLUGIN, '--yes', '--json');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 960 });
      await page.goto(base + '/plugins/fastmail?configure=fastmail');
      const reference = page.getByRole('region', { name: 'Fastmail connection' }); await reference.waitFor();
      if (artifacts) await reference.screenshot({ path: join(artifacts, 'reference-fastmail-' + width + '.png') });
    }
    await page.setViewportSize({ width: 1280, height: 960 });
  }
  await page.goto(url); await region().getByRole('heading', { name: 'Get started' }).waitFor();
  assert.ok(await region().getByRole('button', { name: 'Connect Xero', exact: true }).isDisabled());
  const callbackUri = base + '/api/v1/plugins/xero/http/callback';
  assert.equal(await region().locator('code').textContent(), callbackUri);
  assert.equal(await region().locator('ol').evaluate(el => getComputedStyle(el).listStyleType), 'decimal');
  await screen('first-run-desktop');
  const copy = region().getByRole('button', { name: 'Copy Xero callback URL' }); await copy.focus();
  assert.ok(await copy.evaluate(el => el === document.activeElement && el.matches(':focus-visible')));
  await page.keyboard.press('Enter');
  const copied = region().getByRole('status').filter({ hasText: 'Xero callback URL copied.' });
  await copied.waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), callbackUri);
  const alternateUri = 'https://synthetic-bb.example/api/v1/plugins/xero/http/callback';
  const statusRoute = '**/api/v1/plugins/xero/rpc/status';
  await page.route(statusRoute, async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.result.redirectUri = alternateUri;
    await route.fulfill({ response, json: body });
  });
  await page.setViewportSize({ width: 390, height: 880 });
  await page.goto(url);
  await region().locator('code').getByText(alternateUri, { exact: true }).waitFor();
  await screen('first-run-narrow');
  await copy.click(); await copied.waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), alternateUri);
  const desktopWrites = [];
  await page.exposeFunction('recordDesktopCopy', content => desktopWrites.push(content));
  await page.evaluate(() => {
    // Keep the actual BB clipboard logic and stand in only for the OS bridge.
    window.bbDesktop = { writeClipboard: content => window.recordDesktopCopy(content) };
  });
  await copy.click(); await copied.waitFor();
  assert.deepEqual(desktopWrites, [{ text: alternateUri }]);
  await page.evaluate(() => {
    delete window.bbDesktop;
    navigator.clipboard.writeText = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
    document.execCommand = () => false;
  });
  await copy.click();
  const copyError = region().getByRole('alert').filter({ hasText: 'Could not copy.' });
  await copyError.waitFor();
  assert.equal(await copied.count(), 0);
  assert.equal(await copy.innerText(), 'Copy');
  assert.equal(await region().locator('code').evaluate(el => getComputedStyle(el).userSelect), 'all');
  await screen('copy-denied-narrow');
  await page.evaluate(() => { delete navigator.clipboard.writeText; delete document.execCommand; });
  await copy.click(); await copied.waitFor();
  assert.equal(await copyError.count(), 0);
  await page.unroute(statusRoute);
  const policy = page.getByRole('textbox', { name: 'Policy note path', exact: true });
  const vaultPicker = page.getByRole('button', { name: 'Policy vault', exact: true });
  await policy.waitFor(); assert.equal(await policy.inputValue(), '');
  await page.getByText('No Obsidian vaults are currently listed.', { exact: false }).waitFor();
  await vaultPicker.focus(); await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Choose a vault…', exact: true }).waitFor();
  assert.equal(await page.getByRole('menuitem').count(), 1, 'empty catalog has no fabricated vault');
  await page.keyboard.press('Escape');
  await rpc('fixtureMode', 'available', 'obsidian'); await cli('plugin', 'reload', 'xero', '--json'); await page.reload();
  await vaultPicker.click(); await page.getByRole('menuitem', { name: 'Business', exact: true }).click();
  await eventually(() => cli('plugin', 'config', 'xero', '--json'), value => JSON.parse(value).values.reconciliationPolicyVault === 'mirror-a/Notebooks/Business');
  assert.equal(await vaultPicker.innerText(), 'Business');
  await policy.focus(); assert.ok(await policy.evaluate(el => el === document.activeElement && el.matches(':focus-visible')));
  const policyNote = 'Reference/Accounting policies.md';
  await policy.fill(policyNote); await policy.press('Tab');
  await eventually(() => cli('plugin', 'config', 'xero', '--json'), value => JSON.parse(value).values.reconciliationPolicyNote === policyNote);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 960 }); await policy.scrollIntoViewIfNeeded();
    assert.ok(await policy.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth));
    if (artifacts) await page.screenshot({ path: join(artifacts, 'policy-settings-' + width + '.png') });
  }
  await policy.fill('../Policies.md'); await policy.press('Tab');
  await eventually(() => policy.getAttribute('aria-invalid'), value => value === 'true');
  assert.ok((await cli('plugin', 'config', 'xero', '--json')).includes(policyNote), 'invalid input retains the stored reference');
  if (artifacts) await page.screenshot({ path: join(artifacts, 'policy-settings-invalid-narrow.png') });
  // A pre-picker address converts on reload without changing its target.
  const legacyNote = 'mirror-a/Notebooks/Business/' + policyNote;
  await cli('plugin', 'config', 'xero', 'set', 'reconciliationPolicyVault', '__none__');
  await cli('plugin', 'config', 'xero', 'set', 'reconciliationPolicyNote', legacyNote);
  await rpc('fixtureLegacyNote', legacyNote); await cli('plugin', 'reload', 'xero', '--json'); await page.reload();
  await eventually(() => policy.inputValue(), value => value === policyNote);
  assert.equal(await vaultPicker.innerText(), 'Business');
  for (const mode of ['failure', 'partial', 'empty']) {
    await rpc('fixtureMode', mode, 'obsidian'); await cli('plugin', 'reload', 'xero', '--json'); await page.reload();
    await eventually(() => vaultPicker.innerText(), value => value.includes('Business') && value.includes('not currently listed'));
    assert.equal(await policy.inputValue(), policyNote, 'discovery does not erase the saved note');
    if (artifacts) await page.screenshot({ path: join(artifacts, 'policy-vault-' + mode + '-narrow.png') });
  }
  await rpc('fixtureMode', 'available', 'obsidian'); await cli('plugin', 'reload', 'xero', '--json'); await page.reload();
  await policy.fill(''); await policy.press('Tab');
  await eventually(() => cli('plugin', 'config', 'xero', '--json'), value => JSON.parse(value).values.reconciliationPolicyNote === '');
  await page.reload(); assert.equal(await policy.inputValue(), '');
  assert.equal(await vaultPicker.innerText(), 'Business', 'clearing a note does not erase the vault choice');
  await cli('plugin', 'config', 'xero', 'set', 'clientId', 'EXAMPLE_CLIENT');
  await cli('plugin', 'config', 'xero', 'set', 'clientSecret', 'SECRET_CLIENT');
  await page.reload(); await region().getByRole('button', { name: 'Connect Xero', exact: true }).click();
  await page.getByRole('heading', { name: 'Synthetic Xero consent' }).waitFor();
  await page.getByRole('link', { name: 'Approve example connection' }).click();
  await eventually(() => rpc('status'), s => s.connected && s.organisations.length === 2);
  // Host navigation is reviewed, not assumed from the redirect header alone.
  await region().getByRole('heading', { name: 'Connected organisations' }).waitFor({ timeout: 10_000 });
  assert.equal(await region().getByText('Use your own Xero app', { exact: true }).count(), 0);
  await region().getByRole('button', { name: 'Check access to Example organisation' }).focus();
  await page.keyboard.press('Enter'); await region().getByText('Read verified', { exact: true }).waitFor();
  await screen('connected-narrow'); await page.setViewportSize({ width: 1280, height: 960 }); await screen('connected-desktop');
  const rec = region().getByRole('region', { name: 'Bank reconciliation snapshots' });
  const organisation = rec.getByRole('combobox', { name: 'Organisation', exact: true });
  const save = rec.getByRole('button', { name: 'Download bookmarklet installer' });
  assert.ok(await save.isDisabled());
  await organisation.selectOption(TENANT);
  await rec.getByText('No snapshots imported for this organisation.', { exact: false }).waitFor(); await screen('bank-rec-empty-desktop');
  await organisation.focus(); await page.keyboard.press('Tab');
  assert.ok(await save.evaluate(el => el === document.activeElement && el.matches(':focus-visible')));
  await page.keyboard.press('Tab'); assert.equal(await rec.getByLabel('Import capture JSON').evaluate(el => el === document.activeElement), true);
  const saving = rec.getByRole('status').filter({ hasText: 'Installer save started.' });
  async function verifyInstaller(tenantId, bank, activate) {
    const expected = await rpc('bankRecInstaller', { tenantId });
    assert.equal(expected.ok, true);
    assert.equal(expected.filename, 'xero-bank-rec-installer.html');
    assert.ok(expected.html.includes(tenantId) && expected.html.includes(bank.AccountID));
    assert.doesNotMatch(expected.html, /SECRET/);
    const download = page.waitForEvent('download');
    await activate();
    const file = await download;
    assert.equal(file.suggestedFilename(), expected.filename);
    assert.deepEqual(await readFile(await file.path()), Buffer.from(expected.html, 'utf8'));
    await saving.waitFor();
    assert.equal(await organisation.inputValue(), tenantId);
  }
  await verifyInstaller(TENANT, bankFixture, async () => { await save.focus(); await page.keyboard.press('Enter'); });
  await screen('installer-started-desktop');

  await page.setViewportSize({ width: 390, height: 960 });
  await organisation.selectOption(secondTenant);
  const installerRoute = '**/api/v1/plugins/xero/rpc/bankRecInstaller';
  const rpcRelease = Promise.withResolvers();
  await page.route(installerRoute, async route => {
    assert.deepEqual(route.request().postDataJSON(), { tenantId: secondTenant });
    await rpcRelease.promise;
    await route.continue();
  }, { times: 1 });
  const createObjectURL = await page.evaluateHandle(() => URL.createObjectURL);
  await page.evaluate(() => { URL.createObjectURL = () => { throw new Error('Synthetic file handoff denied'); }; });
  await save.click();
  try {
    await rec.getByRole('status').filter({ hasText: 'Preparing private installer…' }).waitFor();
    assert.ok(await save.isDisabled() && await organisation.isDisabled());
  } finally { rpcRelease.resolve(); }
  const saveError = page.getByText("Couldn't save xero-bank-rec-installer.html", { exact: true });
  await saveError.waitFor();
  assert.equal(await saving.count(), 0);
  assert.equal(await organisation.inputValue(), secondTenant);
  await screen('installer-denied-narrow');
  await page.evaluate(original => { URL.createObjectURL = original; }, createObjectURL);
  await createObjectURL.dispose();
  await verifyInstaller(secondTenant, secondBank, () => save.click());
  await page.locator('[data-sonner-toast]').filter({ has: saveError }).getByRole('button', { name: 'Dismiss notification' }).click();
  await saveError.waitFor({ state: 'hidden' });
  await screen('installer-started-narrow');
  await rpc('fixtureMode', 'failure'); await save.click();
  await rec.getByRole('alert').filter({ hasText: 'Could not reach Xero' }).waitFor();
  assert.equal(await saving.count(), 0);
  await rpc('fixtureMode', 'connected');
  await organisation.selectOption(TENANT);
  await page.setViewportSize({ width: 390, height: 960 }); await rec.getByText('How to capture and import', { exact: true }).click(); await screen('bank-rec-guide-narrow');
  await rec.getByText('How to capture and import', { exact: true }).click();
  const file = { name: 'xero-bank-rec-example.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bankCaptureFixture())) };
  await rec.getByLabel('Import capture JSON').setInputFiles(file); await rec.getByRole('status').filter({ hasText: 'Imported: 2 visible lines' }).waitFor();
  await rec.getByRole('button', { name: /^Remove capture/ }).waitFor(); await screen('bank-rec-imported-narrow');
  await rec.getByRole('button', { name: 'Refresh snapshots', exact: true }).focus(); await page.keyboard.press('Enter');
  if (artifacts) await page.screenshot({ path: join(artifacts, 'bank-rec-imported-narrow-bottom.png') });
  await rec.getByLabel('Import capture JSON').setInputFiles(file); await rec.getByRole('status').filter({ hasText: 'Already imported' }).waitFor(); assert.equal(await rec.getByRole('button', { name: /^Remove capture/ }).count(), 1);
  await page.setViewportSize({ width: 1280, height: 960 }); await screen('bank-rec-imported-desktop');
  const invalid = bankCaptureFixture(); invalid.account.CurrencyCode = 'USD';
  await rec.getByLabel('Import capture JSON').setInputFiles({ ...file, buffer: Buffer.from(JSON.stringify(invalid)) });
  await rec.getByRole('alert').filter({ hasText: 'captured currency differs' }).waitFor();
  await page.setViewportSize({ width: 390, height: 960 }); await screen('bank-rec-error-narrow');
  assert.equal(await rec.getByRole('button', { name: /^Remove capture/ }).count(), 1, 'failed import retains prior evidence');
  const captureTrigger = rec.getByRole('button', { name: /^Remove capture/ });
  const snapshotDialog = page.getByRole('alertdialog', { name: 'Remove local Bank Rec snapshot?' });
  const cancelRemoval = snapshotDialog.getByRole('button', { name: 'Cancel' });
  const approveRemoval = snapshotDialog.getByRole('button', { name: 'Remove', exact: true });
  const snapshot = (await rpc('bankRecList', { tenantId: TENANT })).captures[0];
  const expectedRemoval = { connectionRevision: (await rpc('status')).connectionRevision, tenantId: TENANT, captureId: snapshot.id };
  const removals = [];
  let releaseRemoval;
  await page.route('**/rpc/bankRecRemove', async route => {
    const body = route.request().postDataJSON(); removals.push(body.input ?? body);
    if (removals.length === 1) {
      await new Promise(resolve => { releaseRemoval = resolve; });
      await route.fulfill({ status: 500, json: { ok: false } });
    } else await route.continue();
  });
  await page.setViewportSize({ width: 360, height: 720 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await organisation.selectOption(TENANT);
  await captureTrigger.click(); await focused(cancelRemoval);
  assert.match(await snapshotDialog.innerText(), /Example organisation.*Captured/s);
  await confirmationScreen(snapshotDialog, 'snapshot-confirmation-narrow-dark');
  await cancelRemoval.click(); await focused(captureTrigger);
  await captureTrigger.focus(); await page.keyboard.press('Enter'); await focused(cancelRemoval);
  await page.keyboard.press('Shift+Tab'); await focused(approveRemoval);
  await page.keyboard.press('Tab'); await focused(cancelRemoval);
  await page.keyboard.press('Escape'); await focused(captureTrigger);
  await captureTrigger.click(); await snapshotDialog.waitFor();
  await page.locator('.pa-xero-bank-rec select').selectOption(secondTenant); await snapshotDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(removals, []);
  await organisation.selectOption(TENANT); await captureTrigger.click(); await approveRemoval.click();
  await eventually(async () => typeof releaseRemoval, type => type === 'function');
  await snapshotDialog.getByRole('button', { name: 'Working…' }).waitFor();
  await page.keyboard.press('Enter'); await page.keyboard.press('Escape'); assert.equal(await snapshotDialog.isVisible(), true);
  assert.deepEqual(removals, [expectedRemoval]);
  releaseRemoval(); await rec.getByRole('alert').filter({ hasText: 'Removal was not confirmed' }).waitFor(); await focused(captureTrigger);
  await rec.getByRole('button', { name: 'Refresh snapshots' }).click();
  await captureTrigger.click(); await approveRemoval.click();
  await rec.getByText('No snapshots imported for this organisation.', { exact: false }).waitFor();
  await focused(organisation);
  assert.deepEqual(removals, [expectedRemoval, expectedRemoval]);
  await page.unroute('**/rpc/bankRecRemove');
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await rec.getByRole('combobox', { name: 'Organisation', exact: true }).selectOption('');
  await cli('plugin', 'config', 'xero', 'set', 'additionalScopes', 'files');
  await page.reload(); await region().getByRole('status').filter({ hasText: 'awaiting approval' }).waitFor();
  assert.ok(!(await rpc('status')).scopes.includes('files'), 'Saving a scope cannot upgrade an existing grant');
  await screen('requested-permissions-desktop'); await page.setViewportSize({ width: 390, height: 880 }); await screen('requested-permissions-narrow');
  await rpc('fixtureGrant', (await rpc('status')).requestedScopes.join(' '));
  await region().getByRole('button', { name: 'Reconnect', exact: true }).click();
  await page.getByRole('link', { name: 'Approve example connection' }).click();
  await region().getByRole('heading', { name: 'Connected organisations' }).waitFor();
  assert.ok((await rpc('status')).scopes.includes('files')); assert.equal(await region().getByRole('alert').count(), 0);
  const permissions = region().locator('summary').filter({ hasText: 'Access and permissions' });
  await permissions.focus(); await page.keyboard.press('Enter'); await region().getByText('files', { exact: true }).waitFor();
  await screen('granted-permissions-narrow'); await page.setViewportSize({ width: 1280, height: 960 }); await screen('granted-permissions-desktop');
  await permissions.click();
  await rpc('fixtureMode', 'failure'); await region().getByRole('button', { name: 'Check access to Example organisation' }).click();
  await region().getByRole('alert').filter({ hasText: 'Could not reach Xero' }).waitFor();
  assert.equal(await region().getByRole('alert').count(), 1, 'One actionable error, not a repeated generic failure');
  await screen('error-desktop'); await page.setViewportSize({ width: 390, height: 880 }); await screen('error-narrow');
  assert.doesNotMatch(await region().innerText(), /SECRET|PRIVATE_ACCOUNT/);
  await rpc('fixtureMode', 'empty'); await region().getByRole('button', { name: 'Refresh organisations' }).click();
  await region().getByText(/No organisations or practices were returned/).waitFor(); await screen('empty-narrow');
  await page.setViewportSize({ width: 1280, height: 960 }); await screen('empty-desktop');
  await rpc('fixtureMode', 'connected'); await region().getByRole('button', { name: 'Refresh organisations' }).click();
  await region().getByRole('button', { name: 'Check access to Example organisation' }).waitFor();
  await cli('plugin', 'config', 'xero', 'set', 'scopeOverride', 'offline_access practicemanager.job');
  await rpc('fixtureGrant', 'offline_access practicemanager.job'); await rpc('fixtureMode', 'practice');
  await page.reload(); await region().getByRole('button', { name: 'Reconnect', exact: true }).click();
  await page.getByRole('link', { name: 'Approve example connection' }).click();
  await region().getByRole('heading', { name: 'Connected practices' }).waitFor();
  assert.equal(await region().getByRole('button', { name: /^Check access/ }).count(), 0);
  assert.doesNotMatch(await region().innerText(), /Accounting read verified/);
  await screen('practice-desktop'); await page.setViewportSize({ width: 390, height: 880 }); await screen('practice-narrow');
  await cli('plugin', 'config', 'xero', 'set', 'enableAppStore', 'true');
  await page.setViewportSize({ width: 1280, height: 960 }); await page.goto(url);
  const disconnectTrigger = region().getByRole('button', { name: 'Disconnect', exact: true });
  const disconnectDialog = page.getByRole('alertdialog', { name: 'Disconnect Xero login?' });
  const cancelDisconnect = disconnectDialog.getByRole('button', { name: 'Cancel' });
  const approveDisconnect = disconnectDialog.getByRole('button', { name: 'Disconnect', exact: true });
  const disconnects = [];
  await page.route('**/rpc/disconnect', route => {
    const body = route.request().postDataJSON(); disconnects.push(body.input ?? body);
    return route.continue();
  });
  await disconnectTrigger.focus(); await page.keyboard.press('Enter'); await focused(cancelDisconnect);
  assert.match(await disconnectDialog.innerText(), /all its organisations and practices.*snapshots are retained.*App Store partner billing stays enabled separately/s);
  await confirmationScreen(disconnectDialog, 'disconnect-confirmation-desktop-light');
  await cancelDisconnect.click(); await focused(disconnectTrigger);
  await disconnectTrigger.focus(); await page.keyboard.press('Enter'); await focused(cancelDisconnect);
  await page.keyboard.press('Escape'); await focused(disconnectTrigger);
  assert.deepEqual(disconnects, []);
  const reviewed = (await rpc('status')).connectionRevision;
  await disconnectTrigger.focus(); await page.keyboard.press('Enter'); await disconnectDialog.waitFor();
  await rpc('beginConnect');
  const replacement = (await rpc('status')).connectionRevision;
  assert.notEqual(replacement, reviewed);
  await approveDisconnect.click();
  await region().getByRole('alert').filter({ hasText: 'connection changed' }).waitFor(); await focused(disconnectTrigger);
  assert.equal((await rpc('status')).connected, true);
  await disconnectTrigger.focus(); await page.keyboard.press('Enter'); await approveDisconnect.click();
  await region().getByRole('heading', { name: 'Get started' }).waitFor(); await focused(region());
  assert.deepEqual(disconnects, [{ connectionRevision: reviewed }, { connectionRevision: replacement }]);
  assert.equal((await rpc('status')).connected, false);
  const logs = await cli('plugin', 'logs', 'xero', '-n', '15');
  assert.match(logs, /Xero disconnect connection_changed/);
  assert.match(logs, /Xero accounting_read transport/);
  assert.doesNotMatch(logs, /SECRET|PRIVATE_ACCOUNT/);
  console.log('Verified real BB: named native vault picker, vault-relative note save/clear, legacy conversion, discovery outage/partial/empty recovery, validation, first-run, pending provider consent, connected, verified read, Bank Rec installer download/file import/duplicate and currency failure/local removal, empty, error/recovery and disconnect confirmation; desktop/narrow, keyboard activation, safe bounded logs. Synthetic provider only.');
} catch (error) {
  console.error('Review artifacts and disposable data:', root);
  console.error((await readFile(join(root, 'bb.log'), 'utf8')).split('\n').slice(-12).join('\n'));
  throw error;
} finally {
  await browser?.close();
  if (server.exitCode === null) { const stopped = new Promise(resolve => server.once('exit', resolve)); const timer = setTimeout(() => server.kill('SIGKILL'), 6000); server.kill('SIGTERM'); await stopped; clearTimeout(timer); }
  if (server.exitCode === 0) await rm(root, { recursive: true, force: true });
}
