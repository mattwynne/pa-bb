// Run against an isolated running BB with this plugin installed, never a real account.
// BB_REVIEW_BASE=http://127.0.0.1:<port> node test/rendered-review.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { expect as playwrightExpect } from 'playwright/test';
const base = process.env.BB_REVIEW_BASE;
if (!base) throw new Error('Set BB_REVIEW_BASE to an isolated BB instance.');
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? '/tmp/icloud-rendered-review';
const expect = playwrightExpect.configure({ timeout: 15_000 });
await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--disable-gpu'], ...(process.env.BB_REVIEW_CHROME ? { executablePath: process.env.BB_REVIEW_CHROME } : {}) });
const mirror = { id: 'review-mirror', folder: { id: 'review-folder', name: 'Test Vault', ancestors: [] }, initialized: true, enabled: true, phase: 'ready', lastSuccess: '2026-10-10T12:00:00.000Z', failure: null, blocker: null, retryPending: false, stale: false, recovering: false, progress: null };
const guardStop = { phase: 'failed', enabled: false, failure: 'deletion_guard', blocker: 'deletion_guard',
  local: { available: true, writeAccess: 'ready' }, lastFault: { evidence: { kind: 'command_exit', exitCode: 1, deletionGuard: { side: 'cloud', missing: 4, previous: 6 } } } };
const freshMirrorViews = ['deletion-guard', 'deletion-guard-lost-reply', 'deletion-guard-failed', 'deletion-guard-changed', 'deletion-guard-local', 'legacy-retry'];
const confirmationViews = ['paused', 'disconnect', ...freshMirrorViews, 'reconnected-resume', 'critical', 'initial-block'];

async function openConfirmation(page, trigger, title, description) {
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog', { name: title });
  await expect(dialog).toHaveAccessibleDescription(description);
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  await expect(cancel).toBeFocused();
  // The portal is scoped and only the dialog is reachable while it is open.
  assert.equal(await dialog.getAttribute('data-bb-plugin'), 'icloud');
  await expect.poll(() => dialog.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return rect.left > 0 && rect.right < innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
      element.scrollWidth <= element.clientWidth;
  })).toBe(true);
  return dialog;
}

async function dismissConfirmation(page, dialog, trigger, methods) {
  const actions = () => methods.filter(method => !['status', 'attentionPresence'].includes(method));
  const before = actions();
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  await page.keyboard.press('Shift+Tab');
  assert.equal(await dialog.evaluate(element => element.contains(document.activeElement)), true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(cancel).toBeFocused();
  if (page.viewportSize().width === 390) await cancel.tap();
  else await cancel.click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  assert.deepEqual(actions(), before);
}
try {
  const statusViews = ['draining', 'drained', 'first', 'prerequisite', 'pending', 'empty', 'connected', 'disconnect', 'paused', 'running', 'retry-pending', 'repeated-stale', 'source-changed', 'recovering', 'reconnect-needed', 'reconnected-resume', 'multi-reconnected-resume', 'account-backoff', 'binding-hold', 'capacity', 'configuration', 'critical', 'critical-paused', 'continuing-interrupted', 'critical-disconnected', 'checkpoint-pending', 'checkpoint-held', 'retry-exhausted', ...freshMirrorViews, 'initial-block', 'downloaded-setup', 'downloaded-setup-failure', 'setup-completing', 'setup-attempted', 'setup-disconnected', 'retained', 'error'];
  for (const view of statusViews.filter(view => (!process.env.BB_REVIEW_RENEWAL_ONLY || ['first', 'connected', 'reconnect-needed', 'reconnected-resume', 'account-backoff', 'binding-hold'].includes(view)) && (!process.env.BB_REVIEW_CONFIRMATIONS_ONLY || confirmationViews.includes(view)) && (!process.env.BB_REVIEW_CHECKPOINT_ONLY || ['checkpoint-pending', 'checkpoint-held', 'retry-exhausted', ...freshMirrorViews].includes(view)) && (!process.env.BB_REVIEW_LIFECYCLE_ONLY || ['draining', 'drained', 'error', 'first', 'empty'].includes(view)) && (!process.env.BB_REVIEW_INITIAL_COMPLETION_ONLY || ['initial-block', 'downloaded-setup', 'downloaded-setup-failure', 'setup-completing', 'setup-attempted', 'setup-disconnected', 'retained'].includes(view)) && (!process.env.BB_REVIEW_RECOVERY_ONLY || ['critical', 'critical-paused', 'continuing-interrupted', 'critical-disconnected', 'initial-block', 'retained', 'capacity', 'configuration', 'recovering'].includes(view)))) for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 700 : 1100 }, hasTouch: width === 390, colorScheme: width === 390 ? 'dark' : 'light' });
    page.setDefaultTimeout(90_000);
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(base).origin ? route.continue() : route.abort());
    if (['paused', 'disconnect', 'deletion-guard-changed'].includes(view)) await page.clock.install();
    await page.route('**/api/v1/plugins/icloud/http/**', route => route.abort());
    const methods = [];
    const state = { available: view !== 'prerequisite', prerequisite: view === 'prerequisite' ? 'The host needs stock rclone v1.75.2.' : null,
      connected: !['first', 'prerequisite', 'pending', 'reconnect-needed', 'critical-disconnected', 'setup-disconnected'].includes(view), challenge: view === 'pending' ? 'verification_code' : null,
      lastSignInCompletedAt: '2026-10-10T11:00:00.000Z',
      mirrors: ['first', 'prerequisite', 'pending', 'empty', 'error'].includes(view) ? [] : [{ ...mirror }] };
    if (view === 'account-backoff') { state.connectionCheck = 'unavailable'; state.accountRetry = { attempts: 2, after: Date.now() + 120_000 }; }
    if (view === 'binding-hold') { state.connectionCheck = 'unavailable'; state.accountBindingBlocked = true; }
    const item = state.mirrors[0];
    if (item) {
      if (['draining', 'drained'].includes(view)) {
        Object.assign(item, { enabled: false, phase: view === 'draining' ? 'running' : 'paused' });
        state.maintenance = { admissionPaused: true, active: view === 'draining', ready: view === 'drained' };
      }
      if (view === 'paused') Object.assign(item, { initialized: false, enabled: false, phase: 'paused', lastSuccess: null });
      if (view === 'running') Object.assign(item, { phase: 'running' });
      if (view === 'retry-pending') Object.assign(item, { phase: 'failed', failure: 'sync_failed', retryPending: true, stale: true });
      if (view === 'repeated-stale') Object.assign(item, { phase: 'failed', failure: 'sync_failed', retryPending: true, stale: true, lastSuccess: '2026-10-08T12:00:00.000Z' });
      if (view === 'source-changed') Object.assign(item, { phase: 'failed', failure: 'source_changed', retryPending: true, stale: true });
      if (view === 'recovering') Object.assign(item, { phase: 'running', failure: 'interrupted', recovering: true, stale: true });
      if (['reconnect-needed', 'reconnected-resume', 'multi-reconnected-resume'].includes(view)) Object.assign(item, { phase: 'failed', failure: 'authentication', blocker: 'reconnect', stale: true });
      if (view === 'multi-reconnected-resume') state.mirrors.push({ ...item, id: 'review-second', folder: { ...item.folder, name: 'Other Vault' } });
      if (view === 'capacity') Object.assign(item, { phase: 'failed', failure: 'capacity', blocker: 'capacity', stale: true });
      if (view === 'configuration') Object.assign(item, { phase: 'failed', failure: 'configuration', blocker: 'configuration', stale: true });
      if (['critical', 'critical-paused', 'critical-disconnected', 'continuing-interrupted'].includes(view)) Object.assign(item, { phase: 'failed', failure: 'recovery_required', blocker: 'rebuild', stale: true });
      if (view.startsWith('checkpoint-')) Object.assign(item, { phase: 'failed', failure: 'recovery_required', blocker: 'rebuild',
        recoveryPending: view === 'checkpoint-pending', local: { available: true, writeAccess: 'read_only' },
        ...(view === 'checkpoint-held' ? { recoveryHold: { stage: 'final_verification', dispatched: true } } : {}) });
      if (view === 'retry-exhausted') Object.assign(item, { phase: 'failed', failure: 'sync_failed', blocker: 'retry_exhausted' });
      if (view.startsWith('deletion-guard')) Object.assign(item, guardStop);
      if (view === 'deletion-guard-local') item.lastFault = { evidence: { ...guardStop.lastFault.evidence, deletionGuard: { side: 'local', missing: 4, previous: 6 } } };
      if (view === 'critical-paused') item.enabled = false;
      if (view === 'continuing-interrupted') Object.assign(item, { phase: 'running', recovering: true });
      if (view === 'legacy-retry') Object.assign(item, { phase: 'failed', enabled: false, failure: 'sync_failed', stale: true });
      if (view === 'initial-block') Object.assign(item, { initialized: false, enabled: false, phase: 'failed', lastSuccess: null, failure: 'interrupted', blocker: 'initialization' });
      if (['downloaded-setup', 'downloaded-setup-failure', 'setup-completing', 'setup-attempted', 'setup-disconnected'].includes(view)) Object.assign(item, { initialized: false, enabled: false, phase: 'failed', lastSuccess: null, failure: 'source_changed', blocker: 'initialization', initialCompletionAttempted: ['setup-completing', 'setup-attempted'].includes(view), completingInitial: view === 'setup-completing' });
      if (view === 'retained') Object.assign(item, { enabled: false, phase: 'retained', stale: true });
    }
    await page.route('**/api/v1/plugins/icloud/rpc/**', route => {
      const method = new URL(route.request().url()).pathname.split('/').at(-1);
      methods.push(method);
      if (method === 'pause' && view === 'running') item.enabled = false;
      if (method === 'retry' && view === 'legacy-retry') Object.assign(item, guardStop);
      if (method === 'enable') {
        const payload = route.request().postDataJSON();
        assert.deepEqual(payload?.input ?? payload, { id: mirror.id });
        Object.assign(item, { phase: 'ready', enabled: true, initialized: true, blocker: null, failure: null, lastSuccess: mirror.lastSuccess });
      }
      if (method === 'disconnect') {
        const payload = route.request().postDataJSON();
        assert.equal(payload && 'input' in payload ? payload.input : payload, null);
        state.connected = false;
        Object.assign(item, { phase: 'paused', enabled: false });
      }
      if (method === 'rebuild' && ['deletion-guard', 'deletion-guard-lost-reply', 'deletion-guard-failed'].includes(view)) {
        const payload = route.request().postDataJSON();
        assert.deepEqual(payload?.input ?? payload, { id: mirror.id, afterCloudDeletion: true });
        Object.assign(item, { phase: 'retained', replacementId: 'review-replacement' });
        const replacement = { ...mirror, id: item.replacementId };
        if (view === 'deletion-guard-failed') Object.assign(replacement, { phase: 'failed', enabled: false, initialized: false, lastSuccess: null, failure: 'interrupted', blocker: 'initialization' });
        state.mirrors.push(replacement);
        if (view === 'deletion-guard-lost-reply') return route.abort();
      }
      if (method === 'completeInitialRegistration') {
        Object.assign(item, { initialCompletionAttempted: true });
        if (view === 'downloaded-setup') Object.assign(item, { initialized: true, phase: 'paused', failure: null, blocker: null, lastSuccess: '2026-10-10T12:05:00.000Z' });
      }
      const result = method === 'browse' ? [{ id: 'review-folder', name: 'Test Vault', ancestors: [] }, { id: 'other', name: 'Other Vault', ancestors: [] }] : state;
      return route.fulfill({ json: view === 'error' ? { ok: false, error: { code: 'synthetic_failure', message: 'Controlled review failure' } } : { ok: true, result } });
    });
    await page.goto(base + '/plugins/icloud?configure=icloud');
    const section = page.locator('.pa-icloud'); await section.waitFor();
    await page.waitForFunction(() => [...document.styleSheets].some(sheet => {
      try { return [...sheet.cssRules].some(rule => rule.selectorText === '.pa-icloud__form'); } catch { return false; }
    }));
    await section.getByText(view === 'error' ? 'Connection status unavailable.' : view === 'pending' ? 'Finish connecting' : ['first', 'prerequisite', 'reconnect-needed', 'critical-disconnected', 'setup-disconnected'].includes(view) ? 'Get started' : 'Connected', { exact: true }).waitFor();
    assert.equal(await section.evaluate(element => element.scrollWidth > element.clientWidth), false);
    if (['first', 'prerequisite', 'pending'].includes(view)) {
      if (view !== 'pending') assert.equal(await section.locator('ol').evaluate(element => getComputedStyle(element).listStyleType), 'decimal');
      const secret = section.getByLabel(view === 'pending' ? 'Verification code' : 'Apple password', { exact: true });
      assert.equal(await secret.getAttribute('type'), 'password');
      await secret.focus(); assert.equal(await secret.evaluate(element => element === document.activeElement), true);
      await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement !== document.body), true);
      if (view === 'prerequisite') assert.equal(await section.getByRole('button', { name: 'Connect account', exact: true }).isDisabled(), true);
    }
    if (['draining', 'drained'].includes(view)) {
      await section.getByText(view === 'draining' ? 'Scheduling is paused. Work is still draining; wait before maintenance.' : 'Scheduling is paused and local work is idle. This is a status snapshot, not a maintenance reservation.', { exact: true }).waitFor();
      const button = section.getByRole('button', { name: 'Choose a folder', exact: true });
      await button.focus(); assert.equal(await button.evaluate(e => e === document.activeElement && getComputedStyle(e).outlineStyle === 'solid'), true);
      await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement !== document.body), true);
    }
    if (view === 'connected') {
      await section.getByText('Sync and file safety', { exact: true }).click();
      await section.getByText(/BB does not create whole-folder backups or provide undo/).waitFor();
      assert.equal(await section.getByText(/1 GiB|30 days|reusing unchanged/).count(), 0);
    }
    if (view === 'connected' || view === 'empty') {
      assert.equal(await section.getByLabel('Apple password', { exact: true }).count(), 0);
      await section.getByRole('button', { name: 'Choose a folder', exact: true }).click();
      if (view === 'connected') {
        await section.getByLabel('Test Vault: Selected', { exact: true }).waitFor();
        assert.equal(await section.getByRole('button', { name: 'Select Test Vault', exact: true }).count(), 0);
      }
      const select = section.getByRole('button', { name: view === 'connected' ? 'Select Other Vault' : 'Select Test Vault', exact: true }); await select.waitFor();
      await page.keyboard.press('Tab'); await select.focus(); assert.equal(await select.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      assert.equal(await section.evaluate(element => element.scrollWidth > element.clientWidth), false);
    }
    if (view.startsWith('checkpoint-')) {
      await section.getByRole('status').filter({ hasText: /Your notes are available/ }).waitFor();
      await section.getByText(view === 'checkpoint-pending' ? /iCloud sync is paused while BB checks recovery/ : /The transfer may have changed files/).waitFor();
      assert.equal(await section.getByRole('button', { name: /Continue interrupted sync/ }).count(), 0);
      assert.equal(await section.getByRole('alert').count(), 0);
    }
    if (view === 'retry-exhausted') {
      const retry = section.getByRole('button', { name: 'Retry Test Vault', exact: true });
      await retry.focus();
      assert.equal(await retry.evaluate(button => document.activeElement === button && getComputedStyle(button).outlineStyle === 'solid'), true);
      await page.keyboard.press('Enter');
      assert.ok(methods.includes('retry'));
    }
    if (view === 'deletion-guard-local') {
      await section.getByRole('alert').filter({ hasText: /absent from the local listing/ }).waitFor();
      assert.equal(await section.getByText('After intentional iCloud deletions', { exact: true }).count(), 0);
      assert.equal(await section.getByRole('button', { name: 'Create fresh mirror' }).count(), 0);
    } else if (view.startsWith('deletion-guard')) {
      await section.getByRole('status').filter({ hasText: 'Deletion safety stop' }).waitFor();
      await section.getByRole('alert').filter({ hasText: /The local copy is available.*4 of 6 previously listed entries were absent from the iCloud listing.*restore any unintentionally missing files/ }).waitFor();
      const retry = section.getByRole('button', { name: 'Retry Test Vault', exact: true });
      await retry.focus();
      assert.equal(await retry.evaluate(button => document.activeElement === button && getComputedStyle(button).outlineStyle === 'solid'), true);
      const disclosure = section.getByText('After intentional iCloud deletions', { exact: true });
      const fresh = section.getByRole('button', { name: 'Create fresh mirror', exact: true });
      assert.equal(await fresh.count(), 0);
      await page.keyboard.press('Tab');
      await disclosure.focus();
      assert.equal(await disclosure.evaluate(element => element === document.activeElement), true);
      await page.keyboard.press('Enter');
      await fresh.waitFor();
      await page.keyboard.press('Tab');
      await fresh.focus();
      assert.equal(await fresh.evaluate(element => element === document.activeElement && getComputedStyle(element).outlineStyle === 'solid'), true);
      await section.screenshot({ path: artifacts + '/' + view + '-options-' + width + '.png' });
      const title = 'Create a fresh mirror of “Test Vault”?';
      const description = /deletions were intentional.*unsent edits will be kept separately, not merged or uploaded/;
      const dialog = await openConfirmation(page, fresh, title, description);
      await page.screenshot({ path: `${artifacts}/fresh-mirror-confirmation-${view}-${width}.png` });
      if (view === 'deletion-guard-changed') {
        item.lastFault = { evidence: { ...guardStop.lastFault.evidence, deletionGuard: { side: 'local', missing: 4, previous: 6 } } };
        await page.clock.fastForward(15_000);
        await expect(dialog).toHaveCount(0);
        await expect(disclosure).toHaveCount(0);
        assert.equal(methods.includes('rebuild'), false);
      } else {
        await dismissConfirmation(page, dialog, fresh, methods);
        await openConfirmation(page, fresh, title, description);
        await dialog.getByRole('button', { name: 'Create fresh mirror', exact: true }).click();
        if (view === 'deletion-guard-lost-reply') {
          await section.getByRole('alert').filter({ hasText: /BB could not confirm the fresh download/ }).waitFor();
          await section.getByRole('button', { name: 'Refresh status' }).click();
        } else if (view === 'deletion-guard-failed') {
          await section.getByRole('status').filter({ hasText: /BB could not confirm the fresh download/ }).waitFor();
          await section.getByText('Setup blocked', { exact: true }).waitFor();
          await section.getByText(/Scheduling is paused/).waitFor();
          await expect(section.getByText(/Fresh mirror downloaded/)).toHaveCount(0);
        } else {
          await section.getByText('Fresh mirror downloaded. The previous local folder is kept separately.').waitFor();
        }
        await section.getByText('Previous mirror kept', { exact: true }).waitFor();
        if (view !== 'deletion-guard-failed') await section.getByText('Sync enabled', { exact: true }).waitFor();
        assert.equal(methods.filter(method => method === 'rebuild').length, 1);
        await expect(disclosure).toHaveCount(0);
      }
    }
    if (view === 'running') {
      assert.equal(await section.getByText('Syncing…', { exact: true }).count(), 1);
      await section.getByRole('button', { name: 'Choose a folder', exact: true }).click();
      const select = section.getByRole('button', { name: 'Select Other Vault', exact: true }); await select.waitFor();
      await page.keyboard.press('Tab'); await select.focus(); assert.equal(await select.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => [...document.querySelectorAll('.pa-icloud button')].some(button => button.textContent === 'Pause' && !button.disabled));
      const pause = section.getByRole('button', { name: 'Pause Test Vault', exact: true });
      await pause.focus(); assert.equal(await pause.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      await page.keyboard.press('Enter');
      await section.getByText('Pausing. This run will finish; no further syncs will start.', { exact: true }).waitFor();
      assert.equal(methods.includes('browse'), true); assert.equal(methods.includes('select'), true); assert.equal(methods.includes('pause'), true);
      assert.equal(await section.getByRole('button', { name: 'Choose a folder', exact: true }).isEnabled(), true);
      assert.equal(await section.evaluate(element => element.scrollWidth > element.clientWidth), false);
    }
    if (view === 'paused') {
      const enable = section.getByRole('button', { name: 'Enable sync for Test Vault', exact: true });
      const title = 'Enable two-way sync for “Test Vault”?';
      const description = /send local edits and deletions.*does not back up/;
      const dialog = await openConfirmation(page, enable, title, description);
      await page.screenshot({ path: `${artifacts}/enable-confirmation-${width}.png` });
      await dismissConfirmation(page, dialog, enable, methods);
      await openConfirmation(page, enable, title, description);
      const newName = width === 390 ? 'LongUnbrokenFolderName'.repeat(8) : item.folder.name;
      item.folder = { ...item.folder, name: newName, ancestors: ['changed-parent-id'] };
      await page.clock.fastForward(15_000);
      await expect(dialog).toHaveCount(0);
      assert.equal(methods.includes('enable'), false);
      const changedEnable = section.getByRole('button', { name: `Enable sync for ${newName}`, exact: true });
      const changedDialog = await openConfirmation(page, changedEnable, `Enable two-way sync for “${newName}”?`, description);
      if (width === 390) await page.screenshot({ path: `${artifacts}/enable-long-name-${width}.png` });
      await changedDialog.getByRole('button', { name: 'Enable sync', exact: true }).click();
      await section.getByText('Sync enabled', { exact: true }).waitFor();
      assert.equal(methods.filter(method => method === 'enable').length, 1);
    }
    if (view === 'disconnect') {
      const disconnect = section.getByRole('button', { name: 'Disconnect', exact: true });
      const title = 'Disconnect Apple and pause all syncing?';
      const description = /Local folders and any previously saved recovery copies remain on the host/;
      const dialog = await openConfirmation(page, disconnect, title, description);
      await page.screenshot({ path: `${artifacts}/disconnect-confirmation-${width}.png` });
      await dismissConfirmation(page, dialog, disconnect, methods);
      await openConfirmation(page, disconnect, title, description);
      state.lastSignInCompletedAt = '2026-10-10T11:30:00.000Z';
      await page.clock.fastForward(15_000);
      await expect(dialog).toHaveCount(0);
      assert.equal(methods.includes('disconnect'), false);
      await openConfirmation(page, disconnect, title, description);
      await dialog.getByRole('button', { name: 'Disconnect Apple', exact: true }).click();
      await section.getByText('Apple disconnected. Local folders remain available.').waitFor();
      await section.getByText('Paused', { exact: true }).waitFor();
      await section.getByText('Test Vault', { exact: true }).waitFor();
      assert.equal(methods.filter(method => method === 'disconnect').length, 1);
    }
    if (['retry-pending', 'repeated-stale', 'source-changed'].includes(view)) {
      await section.getByText('Retry pending', { exact: true }).waitFor();
      assert.equal(await section.getByRole('alert').count(), 0);
      await section.getByRole('status').filter({ hasText: /previous attempt|last sync/ }).waitFor();
      const pause = section.getByRole('button', { name: 'Pause Test Vault', exact: true }); await pause.focus();
      assert.equal(await pause.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      assert.equal(await section.getByRole('button', { name: 'Create fresh mirror' }).count(), 0);
    }
    if (view === 'recovering') {
      await section.getByText('Retrying…', { exact: true }).waitFor();
      await section.getByRole('status').filter({ hasText: /Retrying with rclone’s normal checks/ }).waitFor();
      assert.equal(await section.getByRole('alert').count(), 0);
      assert.equal(await section.getByRole('button', { name: 'Pause Test Vault', exact: true }).isEnabled(), true);
      assert.equal(await section.getByRole('button', { name: /Retry|Create fresh mirror/ }).count(), 0);
    }
    if (view === 'account-backoff') await section.getByRole('status').filter({ hasText: 'BB will check again automatically' }).waitFor();
    if (view === 'binding-hold') await section.getByText(/could not verify the saved Apple account binding/).waitFor();
    if (view === 'reconnect-needed') {
      await section.getByText(/Eligible enabled folders return to the sync schedule/).waitFor();
      await section.getByText('Reconnect required', { exact: true }).waitFor();
      assert.equal(await section.getByRole('button', { name: 'Resume Test Vault', exact: true }).count(), 0);
    }
    if (view === 'reconnected-resume') {
      await section.getByText('Resume required', { exact: true }).waitFor();
      await section.getByText(/Apple is connected again/).waitFor();
      assert.equal(await section.getByText('Reconnect required', { exact: true }).count(), 0);
      await section.getByText(['critical', 'critical-paused', 'critical-disconnected', 'initial-block'].includes(view) ? 'Recovery details and other options' : 'Recovery steps', { exact: true }).click();
      const resume = section.getByRole('button', { name: 'Resume Test Vault', exact: true }); await page.keyboard.press('Tab'); await resume.focus();
      assert.equal(await resume.evaluate(element => element === document.activeElement), true);
      assert.equal(await resume.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      assert.equal(await section.getByRole('button', { name: 'Create fresh mirror' }).count(), 0);
      await page.keyboard.press('Enter');
      await section.getByText('Sync enabled', { exact: true }).waitFor();
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      assert.equal(methods.filter(method => method === 'enable').length, 1);
    }
    if (view === 'multi-reconnected-resume') {
      assert.equal(await section.getByText('Resume required', { exact: true }).count(), 2);
      const steps = section.getByText(['critical', 'critical-paused', 'critical-disconnected', 'initial-block'].includes(view) ? 'Recovery details and other options' : 'Recovery steps', { exact: true });
      for (let i = 0; i < 2; i++) await steps.nth(i).click();
      for (const folder of ['Test Vault', 'Other Vault']) {
        const resume = section.getByRole('button', { name: `Resume ${folder}`, exact: true }); await page.keyboard.press('Tab'); await resume.focus();
        assert.equal(await resume.evaluate(element => element === document.activeElement), true);
        assert.equal(await resume.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      }
      assert.equal(await section.getByRole('button', { name: /Create fresh mirror/ }).count(), 0);
      assert.equal(await section.getByRole('button', { name: /Pause scheduling for/ }).count(), 2);
    }
    if (['capacity', 'configuration'].includes(view)) {
      await section.getByText(['critical', 'critical-paused', 'critical-disconnected', 'initial-block'].includes(view) ? 'Recovery details and other options' : 'Recovery steps', { exact: true }).click();
      await section.getByText(/Fix .* first\. Ask the host operator if needed, then Retry\./).waitFor();
      const retry = section.getByRole('button', { name: 'Retry Test Vault', exact: true }); await page.keyboard.press('Tab'); await retry.focus();
      assert.equal(await retry.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      assert.equal(await section.getByRole('button', { name: 'Create fresh mirror' }).count(), 0);
      await retry.click(); await section.getByText(view === 'capacity' ? 'Storage blocked' : 'Configuration blocked', { exact: true }).waitFor();
      assert.equal(methods.includes('retry'), true);
      assert.equal(await section.getByText(/Sync resumed|Initial preparation finished|Check the new mirror/).count(), 0);
      await page.keyboard.press('Tab'); await retry.focus();
    }
    if (view === 'critical') {
      await section.getByRole('alert').getByText(/Sync needs recovery checks. Local notes and unsent edits are kept/).waitFor();
      assert.equal(await section.getByText(/Rclone cannot safely continue/).count(), 0);
    }
    if (['critical', 'critical-paused', 'critical-disconnected'].includes(view)) {
      await section.getByText(['critical', 'critical-paused', 'critical-disconnected', 'initial-block'].includes(view) ? 'Recovery details and other options' : 'Recovery steps', { exact: true }).click();
      const continuation = section.getByRole('button', { name: 'Continue interrupted sync for Test Vault', exact: true });
      assert.equal(await continuation.isDisabled(), view === 'critical-disconnected');
      if (view !== 'critical-disconnected') {
        await page.keyboard.press('Tab'); await continuation.focus(); assert.equal(await continuation.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
        await page.keyboard.press('Enter');
        await section.getByText('Recovery required', { exact: true }).waitFor();
        assert.equal(methods.includes('continueInterrupted'), true);
        await expect(page.getByRole('alertdialog')).toHaveCount(0);
        assert.equal(await section.getByText(/Sync resumed|Initial preparation finished/).count(), 0);
      }
      if (view === 'critical-paused') {
        await section.getByText('Scheduling is paused. The recovery reason and saved edits are unchanged.', { exact: true }).waitFor();
        assert.equal(await section.getByRole('button', { name: /Pause scheduling/ }).count(), 0);
      } else {
        const pause = section.getByRole('button', { name: 'Pause scheduling for Test Vault', exact: true });
        await page.keyboard.press('Tab'); await pause.focus(); assert.equal(await pause.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
        await pause.click(); assert.equal(methods.includes('pause'), true);
      }
    }
    if (view === 'continuing-interrupted') {
      await section.getByText('Continuing interrupted sync…', { exact: true }).waitFor();
      await section.getByText(/iCloud sync is paused while BB checks recovery/).waitFor();
      assert.equal(await section.getByRole('button', { name: 'Pause Test Vault', exact: true }).isEnabled(), true);
      assert.equal(await section.getByRole('button', { name: /Continue interrupted|Create fresh mirror/ }).count(), 0);
    }
    if (['critical', 'initial-block'].includes(view)) {
      if (view === 'initial-block') await section.getByText(['critical', 'critical-paused', 'critical-disconnected', 'initial-block'].includes(view) ? 'Recovery details and other options' : 'Recovery steps', { exact: true }).click();
      const fresh = section.getByRole('button', { name: 'Create fresh mirror' });
      await section.getByRole('button', { name: 'Create fresh mirror', disabled: false }).waitFor();
      await page.keyboard.press('Tab'); await fresh.focus();
      assert.equal(await fresh.evaluate(element => element === document.activeElement), true);
      assert.equal(await fresh.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      const dialog = await openConfirmation(page, fresh, 'Create a fresh mirror of “Test Vault”?', /not merged or uploaded/);
      await dismissConfirmation(page, dialog, fresh, methods);
    }
    if (view === 'legacy-retry') {
      const retry = section.getByRole('button', { name: 'Retry Test Vault', exact: true }); await retry.focus();
      assert.equal(await retry.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
      assert.equal(await section.getByText(/runs the normal safety checks again/).count(), 1);
      assert.equal(await section.getByText('After intentional iCloud deletions', { exact: true }).count(), 0);
      await retry.click(); await section.getByText('Deletion safety stop', { exact: true }).waitFor();
      await section.getByText('After intentional iCloud deletions', { exact: true }).waitFor();
      assert.equal(methods.includes('retry'), true);
      assert.equal(await section.getByText(/Sync resumed|Initial preparation finished|Check the new mirror/).count(), 0);
      await page.keyboard.press('Tab'); await retry.focus();
    }
    if (['downloaded-setup', 'downloaded-setup-failure', 'setup-disconnected'].includes(view)) {
      const finish = section.getByRole('button', { name: 'Finish downloaded setup for Test Vault', exact: true });
      await finish.waitFor();
      await section.getByText(/No forced resync or fresh mirror/).waitFor();
      assert.equal(await finish.isDisabled(), view === 'setup-disconnected');
      await page.screenshot({ path: `${artifacts}/${view}-before-${width}.png` });
      if (view !== 'setup-disconnected') {
        await page.keyboard.press('Tab'); await finish.focus();
        assert.equal(await finish.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
        await page.keyboard.press('Enter');
        await section.getByText(view === 'downloaded-setup' ? 'Downloaded setup finished. The folder is paused; choose Resume when ready.' : 'Setup completion did not pass. The folder remains stopped. Preserve its files and ask the host operator to inspect diagnostics before any further action.', { exact: true }).waitFor();
        assert.equal(methods.filter(method => method === 'completeInitialRegistration').length, 1);
        assert.equal(await section.getByRole('button', { name: /Finish downloaded setup/ }).count(), 0);
        assert.equal(await section.getByRole('button', { name: 'Resume Test Vault', exact: true }).count(), view === 'downloaded-setup' ? 1 : 0);
        assert.equal(methods.includes('enable'), false);
      }
    }
    if (view === 'setup-completing') {
      await section.getByText('Finishing downloaded setup…', { exact: true }).waitFor();
      assert.equal(await section.getByRole('alert').count(), 0);
    }
    if (['setup-completing', 'setup-attempted', 'initial-block', 'retained'].includes(view)) assert.equal(await section.getByRole('button', { name: /Finish downloaded setup/ }).count(), 0);
    assert.equal(await section.evaluate(element => element.scrollWidth > element.clientWidth), false);
    if (view === 'retained') assert.equal(await section.getByRole('button', { name: 'Resume Test Vault' }).count(), 0);
    await page.screenshot({ path: `${artifacts}/${view}-${width}.png` });
    console.log(`${view} ${width}: rendered in BB, no section overflow, relevant controls checked`);
    await page.close();
  }
  if (!process.env.BB_REVIEW_RENEWAL_ONLY && !process.env.BB_REVIEW_CONFIRMATIONS_ONLY && !process.env.BB_REVIEW_CHECKPOINT_ONLY && !process.env.BB_REVIEW_RECOVERY_ONLY && !process.env.BB_REVIEW_INITIAL_COMPLETION_ONLY) for (const view of ['nested', 'empty-folder', 'overlap', 'long-names', 'pending-browser', 'browse-error', 'late-close']) for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1100 } });
    const state = { available: true, prerequisite: null, connected: true, challenge: null, mirrors: view === 'overlap' ? [{ ...mirror, folder: { id: 'vault', name: 'Test Vault', ancestors: ['notes'] } }] : [] };
    const notes = { id: 'notes', name: view === 'long-names' ? 'Notes with a very long folder name that must stay readable on a narrow phone screen' : 'Notes', ancestors: [] };
    const vault = { id: 'vault', name: 'Test Vault', ancestors: ['notes'] };
    let release; let nestedCalls = 0;
    await page.route('**/api/v1/plugins/icloud/rpc/**', async route => {
      const method = new URL(route.request().url()).pathname.split('/').at(-1);
      const payload = route.request().postDataJSON(); const input = payload?.input ?? payload;
      let result = state;
      if (method === 'browse') {
        const parent = input?.parent;
        if (parent) {
          nestedCalls++;
          if (['pending-browser', 'late-close'].includes(view)) await new Promise(resolve => { release = resolve; });
          if (view === 'browse-error') return route.fulfill({ json: { ok: false, error: { code: 'synthetic_failure', message: 'Controlled browse failure' } } });
        }
        result = !parent ? [notes] : parent === 'notes' ? view === 'empty-folder' ? [] : [vault] : [{ id: 'child', name: 'Child', ancestors: ['notes', 'vault'] }];
      }
      if (method === 'select') state.mirrors.push({ ...mirror, folder: input.folderId === 'notes' ? notes : vault, initialized: false, enabled: false, phase: 'paused', lastSuccess: null });
      return route.fulfill({ json: { ok: true, result } });
    });
    await page.goto(base + '/plugins/icloud?configure=icloud'); const section = page.locator('.pa-icloud');
    await section.getByRole('button', { name: 'Choose a folder', exact: true }).click();
    const picker = section.getByLabel('iCloud folder browser', { exact: true }); await picker.waitFor();
    await page.waitForFunction(() => [...document.styleSheets].some(sheet => { try { return [...sheet.cssRules].some(rule => rule.selectorText === '.pa-icloud__folder-open'); } catch { return false; } }));
    const open = picker.getByRole('button', { name: `Open ${notes.name}`, exact: true });
    await page.keyboard.press('Tab'); await open.focus(); assert.equal(await open.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
    assert.ok(await open.locator('svg').count() >= 2);
    await page.keyboard.press('Enter');
    if (['pending-browser', 'late-close'].includes(view)) {
      await picker.getByText('Loading folders…', { exact: true }).waitFor(); assert.equal(await picker.getAttribute('aria-busy'), 'true');
      assert.equal(await open.isDisabled(), true);
      if (view === 'late-close') await picker.getByRole('button', { name: 'Close folder browser', exact: true }).click();
      assert.equal(typeof release, 'function'); release();
    }
    if (view === 'late-close') {
      await section.getByRole('button', { name: 'Choose a folder', exact: true }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('.pa-icloud button')].some(button => button.textContent === 'Choose a folder' && !button.disabled));
      assert.equal(await picker.count(), 0);
    } else if (view === 'browse-error') {
      await section.getByRole('alert').getByText(/Could not list iCloud folders/).waitFor();
      assert.equal(await picker.getByRole('button', { name: `Open ${notes.name}`, exact: true }).isDisabled(), false);
    } else {
      await picker.getByRole('button', { name: 'Back to parent folder', exact: true }).waitFor();
      await picker.locator('[aria-current="location"]').getByText(notes.name, { exact: true }).waitFor();
      assert.equal(nestedCalls, 1);
      if (view === 'empty-folder') await picker.getByText('No child folders. You can select this folder below.', { exact: true }).waitFor();
      if (view === 'overlap') {
        await picker.getByLabel('Test Vault: Selected', { exact: true }).waitFor();
        assert.equal(await picker.getByRole('button', { name: 'Select Test Vault', exact: true }).count(), 0);
        await picker.getByRole('button', { name: 'Open Test Vault', exact: true }).click();
        await picker.getByLabel('Child: Inside a selected folder', { exact: true }).waitFor();
        await picker.getByRole('button', { name: 'Back to parent folder', exact: true }).click();
        await picker.getByRole('button', { name: 'Back to parent folder', exact: true }).click();
        await picker.getByLabel(`${notes.name}: Contains a selected folder`, { exact: true }).waitFor();
      } else {
        const current = picker.getByRole('button', { name: `Select current folder ${notes.name}`, exact: true }); await current.waitFor();
        if (view === 'nested') {
          await current.click(); await picker.getByLabel(`${notes.name}: Selected`, { exact: true }).waitFor();
          await picker.getByRole('button', { name: 'iCloud Drive', exact: true }).click();
          await picker.getByLabel(`${notes.name}: Selected`, { exact: true }).waitFor();
        }
      }
      assert.equal(await picker.evaluate(element => element.scrollWidth > element.clientWidth), false);
      assert.equal(await picker.evaluate(element => [...element.querySelectorAll('button')].every(button => button.getBoundingClientRect().right <= window.innerWidth)), true);
    }
    await page.screenshot({ path: `${artifacts}/${view}-${width}.png` });
    console.log(`${view} ${width}: folder icons, navigation, selection state and layout checked`);
    await page.close();
  }
  const progressCases = [
    { key: 'checking', stage: 'checking', percent: null },
    { key: 'transfer', stage: 'transferring', bytes: 1024, totalBytes: 4096, files: 1, totalFiles: 4, percent: 25 },
    { key: 'zero-byte-files', stage: 'transferring', files: 2, totalFiles: 4, percent: 50 },
    { key: 'unknown-total', stage: 'transferring', bytes: 4096, files: 1, percent: null },
    { key: 'all-transferred', stage: 'transferring', bytes: 4096, totalBytes: 4096, files: 4, totalFiles: 4, percent: 100 },
    { key: 'finishing', stage: 'verifying', percent: null },
    { key: 'growing-total', stage: 'transferring', bytes: 1024, totalBytes: 4096, files: 1, totalFiles: 4, percent: 25 },
    { key: 'progress-success', stage: 'transferring', bytes: 1024, totalBytes: 4096, files: 1, totalFiles: 4, percent: 25 },
    { key: 'progress-failure', stage: 'transferring', bytes: 1024, totalBytes: 4096, files: 1, totalFiles: 4, percent: 25 },
  ];
  if (!process.env.BB_REVIEW_RENEWAL_ONLY && !process.env.BB_REVIEW_CONFIRMATIONS_ONLY && !process.env.BB_REVIEW_CHECKPOINT_ONLY && !process.env.BB_REVIEW_RECOVERY_ONLY && !process.env.BB_REVIEW_INITIAL_COMPLETION_ONLY) for (const fixture of progressCases) for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1100 } });
    const progress = { stage: fixture.stage, bytes: fixture.bytes ?? 0, totalBytes: fixture.totalBytes ?? null, files: fixture.files ?? 0, totalFiles: fixture.totalFiles ?? null };
    const state = { available: true, prerequisite: null, connected: true, challenge: null, mirrors: [{ ...mirror, phase: 'running', progress }] };
    let calls = 0;
    await page.route('**/api/v1/plugins/icloud/rpc/**', route => { calls++; return route.fulfill({ json: { ok: true, result: state } }); });
    await page.goto(base + '/plugins/icloud?configure=icloud'); const section = page.locator('.pa-icloud');
    const bar = section.getByRole('progressbar'); await bar.waitFor();
    await page.waitForFunction(() => document.querySelector('.pa-icloud__progress-track')?.clientHeight > 0);
    assert.equal(await bar.getAttribute('aria-valuenow'), fixture.percent === null ? null : String(fixture.percent));
    assert.equal(await section.getByText(/local copy may be stale/i).count(), 0);
    assert.equal(await section.getByText('Last successful host sync finished:', { exact: false }).textContent(), `Last successful host sync finished: ${await page.evaluate(value => new Date(value).toLocaleString(undefined, { timeZoneName: 'short' }), mirror.lastSuccess)}`);
    assert.equal(await section.getByRole('button', { name: 'Pause Test Vault', exact: true }).isEnabled(), true);
    await section.getByText('Pause lets this run finish, then stops further syncs.', { exact: true }).waitFor();
    assert.equal(await section.evaluate(element => element.scrollWidth > element.clientWidth), false);
    await page.keyboard.press('Tab'); const focus = section.getByRole('button', { name: 'Reconnect', exact: true }); await focus.focus();
    assert.ok(await focus.evaluate(element => {
      const style = getComputedStyle(element);
      return element.matches(':focus-visible') && (style.outlineStyle === 'solid' || style.boxShadow !== 'none');
    }));
    if (fixture.percent === null) {
      const indicator = bar.locator('[data-state="indeterminate"]');
      assert.equal(await indicator.evaluate(element => getComputedStyle(element).animationName), 'pa-icloud-activity');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await indicator.evaluate(element => getComputedStyle(element).animationName), 'none');
      const trackBounds = await bar.boundingBox(), indicatorBounds = await indicator.boundingBox();
      assert.ok(indicatorBounds.x > trackBounds.x && indicatorBounds.x + indicatorBounds.width < trackBounds.x + trackBounds.width);
    }
    if (fixture.key === 'all-transferred') await section.getByText('Transfers complete. Waiting for sync checks.', { exact: true }).waitFor();
    if (fixture.key === 'growing-total') {
      state.mirrors[0].progress = { ...progress, totalBytes: 8192 };
      await page.waitForFunction(() => document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') === '12');
      assert.ok(calls >= 2);
    }
    if (fixture.key === 'progress-success' || fixture.key === 'progress-failure') {
      state.mirrors[0].phase = fixture.key === 'progress-success' ? 'ready' : 'failed'; state.mirrors[0].progress = null;
      state.mirrors[0].enabled = fixture.key === 'progress-success'; state.mirrors[0].failure = fixture.key === 'progress-failure' ? 'interrupted' : null;
      if (fixture.key === 'progress-success') state.mirrors[0].lastSuccess = '2026-10-10T06:00:00.000Z';
      await bar.waitFor({ state: 'hidden' });
      if (fixture.key === 'progress-failure') await section.getByRole('alert').waitFor();
    }
    await page.screenshot({ path: `${artifacts}/${fixture.key}-${width}.png` });
    console.log(`${fixture.key} ${width}: visible progress, safe totals, timestamp, focus and lifecycle checked`);
    await page.close();
  }
} finally { await browser.close(); }
