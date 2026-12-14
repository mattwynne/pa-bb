import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import sharp from 'sharp';

const base = process.env.BB_REVIEW_BASE;
if (!base || new URL(base).hostname !== '127.0.0.1') throw new Error('Set BB_REVIEW_BASE to the authorized disposable loopback BB.');
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? '/tmp/pa-photos-original-ui';
await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({ headless: true,
  ...(process.env.BB_REVIEW_CHROME ? { executablePath: process.env.BB_REVIEW_CHROME } : {}) });
const accountDid = 'did:plc:abcdefghijklmnopqrstuvwx';
const library = 'synthetic-library';
const destinations = [
  { kind: 'profile', id: 'profile', name: 'My public profile', visibility: 'public', unavailable: null },
  { kind: 'group', id: 'did:web:picnic.example.test', handle: 'picnic.example.test', name: 'The Saturday picnic and walking club', visibility: 'members', unavailable: null },
];
const thumb = await sharp({ create: { width: 240, height: 160, channels: 3, background: '#527c8a' } }).png().toBuffer();
const jpegs = await Promise.all([1, 2].map(async photo => sharp(Buffer.from(`<svg width="${photo === 1 ? 600 : 400}" height="${photo === 1 ? 400 : 600}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="${photo === 1 ? '#e7b77b' : '#729f8b'}"/><circle cx="120" cy="120" r="80" fill="#303e58"/><path d="M0 330 L600 180 L600 600 L0 600" fill="#bd6e57"/><text x="35" y="270" font-size="36" fill="#fff">Prepared photo ${photo}</text></svg>`)).jpeg().toBuffer()));
const dimensions = [[600, 400], [400, 600]];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const reports = [];
try {
  for (const width of [1280, 360]) {
    const touch = width === 360;
    const context = await browser.newContext({ viewport: { width, height: touch ? 844 : 900 }, hasTouch: touch, isMobile: touch,
      reducedMotion: 'reduce', colorScheme: touch ? 'dark' : 'light' });
    // No external traffic, provider sessions or live Apple/Grain access.
    await context.route('**/*', route => new URL(route.request().url()).origin === base && !/provider.*session|setup-guide/.test(route.request().url()) ? route.continue() : route.abort());
    await context.route('**/api/v1/system/config', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replaceAll('"onboardingCompletedAt":null', '"onboardingCompletedAt":"2026-12-06T00:00:00Z"') });
    });
    await context.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (name, ...args) { return /^webgl/.test(name) ? null : original.call(this, name, ...args); };
      window.reviewUrls = { created: [], revoked: [] };
      const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = blob => { const url = create(blob); if (blob.type === 'image/jpeg') window.reviewUrls.created.push(url); return url; };
      URL.revokeObjectURL = url => { window.reviewUrls.revoked.push(url); revoke(url); };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    await page.clock.install();
    const errors = [], starts = [], decisions = [], reads = [], polls = [];
    page.on('pageerror', error => errors.push(error.message));
    let account = { state: 'signed_in', handle: 'person.example.test' };
    let activeAccount = accountDid, lastDestination = destinations[1].id;
    let mode = 'review', job, phase, holdPreparing = false, readFailures = false, failCancel = false, loseApproval = false;
    let dropApprovalBeforeProcessing = false, rejectCancel = false, receiptFailures = 0, uploadTransitions = 0;
    let readAttempts = new Map(), progressFailures = 0, expire = false, allowExpiryTermination = false;
    let imageGate;
    const asset = i => ({ id: `photo-${i}`, created: '2026-12-01T12:00:00Z', added: null, width: 4000, height: 3000,
      kind: 'photo', favorite: false, filename: null, duration: null,
      versions: { thumb: { width: 240, height: 160, bytes: thumb.length, type: 'image/png' },
        original: { width: 4000, height: 3000, bytes: 10_000, type: 'image/jpeg' } } });
    await page.route('**/api/v1/plugins/photos/rpc/**', async route => {
      const method = new URL(route.request().url()).pathname.split('/').at(-1);
      const body = route.request().postDataJSON(), input = body?.input ?? body;
      let result;
      if (method === 'status') result = { apple: 'shared', grain: 'https://grain.example.test/mcp', group: { did: destinations[1].id, handle: destinations[1].handle }, grainSignIn: account };
      else if (method === 'grainSignIn') result = account;
      else if (method === 'photoLibraries') result = { ok: true, selected: library, libraries: [{ id: library, name: 'Generated library', kind: 'personal' }] };
      else if (method === 'photoIndexStatus') result = { ok: true, state: 'ready', indexed: 6, total: 6, updatedAt: '2026-12-01T12:00:00Z', error: null };
      else if (method === 'photoAssets') result = { ok: true, total: 6, assets: Array.from({ length: Math.max(0, Math.min(input.limit, 6 - input.offset)) }, (_, i) => asset(input.offset + i)) };
      else if (method === 'photoMonths') result = { ok: true, months: [{ month: '2026-12', count: 6, offset: 0 }] };
      else if (method === 'photoAlbums') result = { ok: true, albums: [] };
      else if (method === 'photoVersionTickets') {
        assert.equal(input.version, 'thumb', 'ordinary grid browsing must not request originals');
        result = { ok: true, tickets: Object.fromEntries(input.ids.map(id => [id, randomUUID()])) };
      } else if (method === 'destinations') result = { ok: true, accountDid: activeAccount, destinations, defaultId: destinations[1].id, lastId: lastDestination };
      else if (method === 'destinationAudience') result = { ok: true, people: [{ did: accountDid, displayName: 'Generated member', handle: 'person.example.test' }] };
      else if (method === 'rememberDestination') { lastDestination = input.destination; result = { ok: true }; }
      else if (method === 'galleryLocations') result = { ok: true, locations: input.ids.map(() => null) };
      else if (method === 'shareGallery') {
        starts.push(input); readAttempts = new Map(); expire = false; allowExpiryTermination = false;
        const now = await page.evaluate(() => Date.now());
        job = { input, token: randomUUID(), expires: now + (mode === 'expiry' ? 15_000 : 300_000) };
        if (input.checkOnly && receiptFailures > 0) {
          receiptFailures--; phase = 'receipt_auth'; account = { state: 'expired' };
        } else phase = mode === 'normal' || input.checkOnly ? 'shared' : mode === 'uncertain' ? 'uncertain' : holdPreparing ? 'preparing' : 'review';
        result = { ok: true };
      } else if (method === 'galleryProgress') {
        assert.equal(input.job, job.input.job); polls.push(input.job);
        if (progressFailures > 0) { progressFailures--; return route.fulfill({ status: 503, json: { ok: false, error: 'Synthetic connection loss' } }); }
        if (expire && allowExpiryTermination) phase = 'expired';
        result = phase === 'review' ? { state: 'review', job: job.input.job, review: job.token, expiresAt: new Date(job.expires).toISOString(),
          message: 'Review the prepared original images before sharing. They may differ from your edits or crops.',
          photos: job.input.ids.map((_, i) => ({ photo: i + 1, width: dimensions[i][0], height: dimensions[i][1] })) }
          : phase === 'preparing' || phase === 'uploading' ? { state: phase, current: 1, total: job.input.ids.length }
            : phase === 'shared' ? { state: 'shared', url: null }
              : phase === 'missing' ? { state: 'missing' }
              : phase === 'uncertain' ? { state: 'uncertain', message: 'BB couldn’t confirm the share. Check its status before sharing again.' }
                : { state: 'failed', message: phase === 'expired' ? 'The photo review expired. Prepare the gallery again to review the images.'
                  : phase === 'account' || phase === 'receipt_auth' ? 'Sign in to Grain again in Photos settings.' : 'Photo review was cancelled. Nothing was uploaded or posted.' };
      } else if (method === 'galleryReviewImage' || method === 'galleryReview') {
        assert.equal(input.job, job.input.job); assert.equal(input.review, job.token);
        assert.equal(input.library, job.input.library); assert.deepEqual(input.ids, job.input.ids); assert.equal(input.expectedAccount, accountDid);
        if (method === 'galleryReviewImage') {
          reads.push(input);
          const attempt = (readAttempts.get(input.photo) ?? 0) + 1; readAttempts.set(input.photo, attempt);
          if (imageGate && input.photo === 2) await imageGate.promise;
          result = readFailures && attempt === 1 && input.photo === 1 ? { ok: false, error: 'Generated image unavailable' }
            : { ok: true, jpeg: readFailures && attempt === 1 ? Buffer.from('corrupt JPEG').toString('base64') : jpegs[input.photo - 1].toString('base64'),
              width: dimensions[input.photo - 1][0], height: dimensions[input.photo - 1][1] };
        } else {
          decisions.push(input);
          if (input.action === 'approve' && dropApprovalBeforeProcessing) { dropApprovalBeforeProcessing = false; return route.abort('failed'); }
          if (activeAccount !== accountDid || account.handle !== 'person.example.test') { phase = 'account'; result = { ok: false, error: 'Sign in to Grain again in Photos settings.' }; }
          else if (input.action === 'cancel' && failCancel) { failCancel = false; return route.abort('failed'); }
          else if (input.action === 'cancel' && rejectCancel) { rejectCancel = false; result = { ok: false, error: 'Synthetic cancellation could not be confirmed.' }; }
          else {
            assert.equal(phase, 'review', 'review decision must be one-use');
            assert.equal(expire, false, 'expired reviews cannot publish');
            phase = input.action === 'approve' ? 'uploading' : 'cancelled';
            if (input.action === 'approve') uploadTransitions++;
            if (input.action === 'approve' && loseApproval) { loseApproval = false; return route.abort('failed'); }
            result = { ok: true };
          }
        }
      } else throw new Error(`Unexpected Photos RPC ${method}`);
      await route.fulfill({ json: { ok: true, result } });
    });
    await page.route('**/api/v1/plugins/icloud/http/photo-version?*', route => route.fulfill({ body: thumb, contentType: 'image/png' }));
    await page.route('**/api/v1/plugins/icloud/http/photo-download*', () => assert.fail('Original browser download'));
    await page.goto(`${base}/plugins/photos/journal`, { waitUntil: 'domcontentloaded' });
    const journal = page.locator('.pa-journal');
    const dialog = page.locator('dialog.pa-journal__sheet');
    const shot = name => page.screenshot({ path: `${artifacts}/${name}-${width}.png`, animations: 'disabled', scale: 'css' });
    async function select(indices) {
      for (const i of indices) {
        const tile = journal.locator(`button[data-photo-index="${i}"]`);
        await tile.focus(); await page.keyboard.press('Space');
        assert.equal(await tile.getAttribute('aria-pressed'), 'true');
      }
    }
    async function compose(title = 'Preserved title') {
      await journal.getByRole('button', { name: 'Make a gallery' }).click();
      await dialog.getByLabel('Title', { exact: true }).fill(title);
      await dialog.getByPlaceholder('What was the story?').fill('Preserved description');
    }
    const primary = () => dialog.locator('.pa-journal__sheet-share');
    const loaded = () => dialog.getByText('Every image is loaded. Review them before sharing.', { exact: true }).waitFor();
    async function startReview() {
      await primary().click();
      await dialog.getByRole('heading', { name: 'Review these images' }).waitFor();
      assert.equal(await dialog.getByText('Review the prepared original images before sharing. They may differ from your edits or crops.', { exact: true }).count(), 1);
      assert.equal(await dialog.getByRole('heading', { name: 'Review these images' }).evaluate(el => el === document.activeElement), true);
    }
    async function finishCancel() {
      await page.keyboard.press('Escape');
      await dialog.getByText('Photo review was cancelled. Nothing was uploaded or posted.', { exact: true }).waitFor();
      assert.equal(await dialog.getByLabel('Title', { exact: true }).isEnabled(), true);
      assert.equal(await primary().evaluate(el => el === document.activeElement), true);
    }
    async function preserved() {
      assert.equal(await dialog.getByLabel('Title', { exact: true }).inputValue(), 'Preserved title');
      assert.equal(await dialog.getByPlaceholder('What was the story?').inputValue(), 'Preserved description');
    }
    await select([1, 0]); await compose();
    const titleField = dialog.getByLabel('Title', { exact: true });
    const wordsField = dialog.getByPlaceholder('What was the story?');
    const audienceButton = dialog.getByRole('button', { name: /^Post to/ });
    await titleField.focus();
    await page.keyboard.press('Tab');
    assert.equal(await wordsField.evaluate(el => el === document.activeElement), true);
    await wordsField.press('End');
    await wordsField.pressSequentially(' with keyboard');
    assert.equal(await wordsField.inputValue(), 'Preserved description with keyboard');
    if (touch) {
      // Headless Chromium has no native keyboard. Shrink the visual viewport
      // while editing so the same handler has to keep the field and sheet visible.
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 490 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      assert.equal(await wordsField.evaluate(el => {
        const body = el.closest('.pa-journal__sheet-body').getBoundingClientRect();
        const field = el.getBoundingClientRect();
        return el === document.activeElement && field.top >= body.top && field.bottom <= body.bottom;
      }), true);
      assert.ok(await dialog.evaluate(sheet => sheet.getBoundingClientRect().bottom <= 490));
      assert.ok(await wordsField.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
      await shot('compose-keyboard-inset');
      await page.evaluate(() => {
        delete visualViewport.height;
        visualViewport.dispatchEvent(new Event('resize'));
      });
    }
    await wordsField.fill('Preserved description');
    await shot('compose-fields');
    if (touch) await audienceButton.tap(); else await audienceButton.press('Enter');
    const chooserBack = dialog.getByRole('button', { name: 'Back', exact: true });
    await chooserBack.waitFor();
    assert.equal(await chooserBack.evaluate(el => el === document.activeElement), true);
    await shot('compose-audience');
    await chooserBack.press('Enter');
    assert.equal(await audienceButton.evaluate(el => el === document.activeElement), true);
    await preserved();
    assert.equal(starts.length, 0);
    holdPreparing = true;
    await primary().click();
    await dialog.getByText('Preparing photo 1 of 2…', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Cancel', exact: true }).isDisabled(), true);
    await shot('preparing');
    holdPreparing = false; phase = 'review'; imageGate = Promise.withResolvers();
    await dialog.getByRole('heading', { name: 'Review these images' }).waitFor().catch(async error => {
      throw new Error(`Prepared review did not open after ${polls.length} polls. ${await dialog.innerText()} ${errors.join(', ')}`, { cause: error });
    });
    await dialog.getByRole('img', { name: 'Prepared photo 1 of 2', exact: true }).waitFor();
    assert.equal(await primary().isDisabled(), true, 'RPC/metadata success does not approve an unloaded image');
    assert.equal(await dialog.getByLabel('Title', { exact: true }).isDisabled(), true);
    assert.equal(await dialog.getByRole('button', { name: /^Post to/ }).isDisabled(), true);
    await shot('review-loading');
    imageGate.resolve(); imageGate = undefined;
    await loaded();
    assert.equal(await primary().isEnabled(), true);
    assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth), false);
    await dialog.getByRole('button', { name: `Share reviewed photos with ${destinations[1].name}`, exact: true }).waitFor();
    assert.equal(await audienceButton.getByText(destinations[1].name, { exact: true }).evaluate(el => (
      el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace === 'normal'
    )), true, 'show the whole reviewed group name at narrow widths');
    const heldHashes = await dialog.locator('.pa-journal__review-photo img').evaluateAll(async images => Promise.all(images.map(async image => {
      const bytes = await (await fetch(image.src)).arrayBuffer();
      return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    })));
    assert.deepEqual(heldHashes, jpegs.map(hash), 'review displays the exact held JPEG bytes');
    assert.equal(await dialog.getByRole('heading', { name: 'Review these images' }).evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Tab');
    const focused = await page.locator(':focus').evaluate(el => ({ tag: el.tagName, text: el.textContent }));
    assert.equal(focused.tag, 'BUTTON');
    await shot('review-ready');
    const secondImage = dialog.getByRole('img', { name: 'Prepared photo 2 of 2', exact: true });
    await secondImage.scrollIntoViewIfNeeded();
    const imageBox = await secondImage.boundingBox(), bodyBox = await dialog.locator('.pa-journal__sheet-body').boundingBox();
    assert.ok(imageBox.y >= bodyBox.y && imageBox.y + imageBox.height <= bodyBox.y + bodyBox.height + 1,
      'the full portrait JPEG can be reviewed within the scrolling body');
    assert.equal(await secondImage.evaluate(el => getComputedStyle(el).objectFit), 'contain');
    await shot('review-second-image');
    const sameJob = job.input.job, startCount = starts.length;
    await primary().evaluate(button => { button.click(); button.click(); });
    await dialog.getByText('Uploading photo 1 of 2…', { exact: true }).waitFor();
    assert.equal(starts.length, startCount); assert.equal(decisions.filter(row => row.action === 'approve').length, 1);
    assert.equal(job.input.job, sameJob); assert.equal(polls.at(-1), sameJob);
    await shot('review-approved-uploading');
    phase = 'shared'; await dialog.waitFor({ state: 'hidden' });
    await journal.getByText(`Shared with ${destinations[1].name}.`, { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.reviewUrls.created.every(url => window.reviewUrls.revoked.includes(url))), true);

    // Cancel, including failed cancellation, keeps the draft and makes no upload transition.
    await select([1, 0]); await compose(); await startReview(); await loaded();
    failCancel = true;
    await dialog.getByRole('button', { name: 'Cancel review', exact: true }).click();
    await dialog.getByText('BB couldn’t confirm cancellation. Check the status or try cancelling this same review again.', { exact: true }).waitFor();
    assert.equal(phase, 'review'); assert.equal(await primary().isDisabled(), true);
    await shot('cancel-unconfirmed');
    await finishCancel(); await preserved(); await shot('cancel-preserved');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await journal.getByRole('button', { name: 'Make a gallery' }).click(); await preserved();

    // P2: the approval never reached the server. A same-token read permits
    // cancellation only; neither automatic nor manual approval is retried.
    await startReview(); await loaded();
    const droppedJob = job.input.job, droppedToken = job.token, droppedStarts = starts.length;
    const uploadsBeforeDrop = uploadTransitions, decisionsBeforeDrop = decisions.length;
    dropApprovalBeforeProcessing = true;
    await primary().click();
    await dialog.getByText('BB couldn’t confirm approval. Check this share’s status before taking another action.', { exact: true }).waitFor();
    await dialog.getByText('You can try cancelling this same review. Approval won’t be retried.', { exact: true }).waitFor();
    const recoveredCancel = dialog.getByRole('button', { name: 'Cancel review', exact: true });
    assert.equal(await recoveredCancel.isEnabled(), true);
    assert.equal(await primary().isDisabled(), true);
    assert.equal(await dialog.getByText('These are the JPEGs that will be shared. Nothing has been uploaded.', { exact: true }).count(), 0,
      'a possibly stale review read cannot prove that nothing was uploaded');
    await dialog.getByText('These are the prepared JPEGs for this share. Its outcome is not yet confirmed.', { exact: true }).waitFor();
    assert.equal(phase, 'review'); assert.equal(uploadTransitions, uploadsBeforeDrop);
    assert.equal(decisions.length, decisionsBeforeDrop + 1);
    assert.equal(reads.at(-1).job, droppedJob); assert.equal(reads.at(-1).review, droppedToken);
    await shot('dropped-approval-cancellable');
    failCancel = true;
    await recoveredCancel.click();
    await dialog.getByText('BB couldn’t confirm cancellation. Check the status or try cancelling this same review again.', { exact: true }).waitFor();
    assert.equal(await primary().isDisabled(), true); assert.equal(phase, 'review');
    rejectCancel = true;
    await recoveredCancel.click();
    await dialog.getByText('BB couldn’t confirm cancellation. Synthetic cancellation could not be confirmed.', { exact: true }).waitFor();
    assert.equal(await primary().isDisabled(), true, 'a refused cancellation must not re-enable the uncertain approval');
    await shot('dropped-approval-cancel-failed');
    await finishCancel(); await preserved();
    assert.equal(starts.length, droppedStarts); assert.equal(uploadTransitions, uploadsBeforeDrop);
    assert.deepEqual(decisions.slice(decisionsBeforeDrop).map(row => row.action), ['approve', 'cancel', 'cancel', 'cancel']);
    assert.ok(decisions.slice(decisionsBeforeDrop).every(row => row.job === droppedJob && row.review === droppedToken));
    await shot('dropped-approval-cancelled');

    // A successful RPC containing a corrupt JPEG is still not a loaded review.
    readFailures = true; await startReview();
    for (const position of [1, 2]) await dialog.getByRole('button', { name: `Retry photo ${position}`, exact: true }).waitFor();
    assert.equal(await primary().isDisabled(), true); await shot('image-error');
    await writeFile(`${artifacts}/image-error-dom-${width}.txt`, await dialog.innerText());
    for (const position of [1, 2]) await dialog.getByRole('button', { name: `Retry photo ${position}`, exact: true }).click();
    await loaded(); readFailures = false; assert.equal(await primary().isEnabled(), true); await shot('image-recovered');

    // Lost polling replies retain this review and job; recovery only polls it.
    const beforeRecovery = starts.length, recoveryJob = job.input.job, recoveryToken = job.token, beforeRecoveryReads = reads.length;
    progressFailures = 5;
    await dialog.getByText('BB lost contact with the share. Check its status before sharing this gallery again.', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('img', { name: 'Prepared photo 1 of 2', exact: true }).count(), 1);
    await shot('connection-lost');
    await dialog.getByRole('button', { name: 'Check share status', exact: true }).click();
    await primary().and(dialog.locator('button:enabled')).waitFor();
    assert.equal(starts.length, beforeRecovery); assert.equal(job.input.job, recoveryJob); assert.equal(job.token, recoveryToken);
    assert.equal(reads.length, beforeRecoveryReads, 'same-job polling retains the already loaded images');
    await finishCancel();

    // Local expiry disables approval before the server's terminal reply arrives.
    mode = 'expiry'; await startReview(); await loaded();
    const expiryStarts = starts.length;
    expire = true; await page.clock.fastForward(16_000);
    await dialog.getByText(/This review expired\. Wait for its status/).waitFor();
    assert.equal(await primary().isDisabled(), true); assert.equal(starts.length, expiryStarts);
    await shot('review-expired');
    allowExpiryTermination = true;
    await dialog.getByText('The photo review expired. Prepare the gallery again to review the images.', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Prepare again', exact: true }).waitFor();
    await preserved(); mode = 'review';

    // Account changes cannot approve the previously bound job.
    await startReview(); await loaded(); account = { state: 'signed_in', handle: 'other.example.test' };
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await dialog.getByText('The account or draft changed. Cancel this review before preparing the gallery again.', { exact: true }).waitFor();
    assert.equal(await primary().isDisabled(), true); await shot('account-changed');
    await dialog.getByRole('button', { name: 'Cancel review', exact: true }).click();
    await dialog.getByText('Sign in to Grain again in Photos settings.', { exact: true }).waitFor();
    account = { state: 'signed_in', handle: 'person.example.test' };
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));

    // A parent selection change (normally blocked by the modal) also disables approval.
    await startReview(); await loaded();
    const boundIds = [...job.input.ids];
    await journal.locator('button[data-photo-index="2"]').evaluate(button => button.click());
    await dialog.getByText('The account or draft changed. Cancel this review before preparing the gallery again.', { exact: true }).waitFor();
    assert.equal(await primary().isDisabled(), true);
    await finishCancel(); assert.deepEqual(decisions.at(-1).ids, boundIds);
    await journal.locator('button[data-photo-index="2"]').evaluate(button => button.click());

    // Public review approval is explicit and keeps the existing audience context.
    await dialog.getByRole('button', { name: /^Post to/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: /My public profile/ }).click();
    await startReview(); await loaded();
    await dialog.getByRole('button', { name: 'Share reviewed photos publicly', exact: true }).waitFor();
    await dialog.getByText('Public — anyone can see', { exact: true }).waitFor();
    await shot('public-review');
    const publicJob = job.input.job, beforeApproval = decisions.length, beforeMissing = starts.length;
    loseApproval = true;
    await dialog.getByRole('button', { name: 'Share reviewed photos publicly', exact: true }).focus();
    await page.keyboard.press('Enter');
    await dialog.getByText('BB couldn’t confirm approval. Check this share’s status before taking another action.', { exact: true }).waitFor();
    await shot('approval-unconfirmed');
    await dialog.getByText('Uploading photo 1 of 2…', { exact: true }).waitFor();
    assert.equal(starts.length, beforeMissing); assert.equal(decisions.length, beforeApproval + 1);
    // A lost server job requires an explicit, read-only saved receipt check.
    phase = 'missing';
    await dialog.getByRole('button', { name: 'Check share status', exact: true }).waitFor();
    const originalInput = { ...job.input };
    const readsBeforeReceipt = reads.length;
    receiptFailures = 1;
    await dialog.getByRole('button', { name: 'Check share status', exact: true }).click();
    await dialog.getByText('Sign in to Grain again in Photos settings.', { exact: true }).waitFor();
    assert.equal(starts.length, beforeMissing + 1); assert.equal(starts.at(-1).checkOnly, true);
    // P1: this lookup failed before the receipt was inspected. It cannot
    // release the original draft or authorize another publication.
    for (const control of [dialog.getByLabel('Title', { exact: true }), dialog.getByPlaceholder('What was the story?'), dialog.getByRole('button', { name: /^Post to/ })])
      assert.equal(await control.isDisabled(), true);
    await preserved();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await dialog.getByRole('link', { name: 'Sign in to Grain again', exact: true }).waitFor();
    await shot('receipt-auth-failed-locked');
    lastDestination = destinations[1].id; // A changed default must not replace the original public destination.
    account = { state: 'signed_in', handle: 'person.example.test' };
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const retryReceipt = dialog.getByRole('button', { name: 'Check share status', exact: true });
    await retryReceipt.and(dialog.locator('button:enabled')).waitFor();
    for (const control of [dialog.getByLabel('Title', { exact: true }), dialog.getByPlaceholder('What was the story?'), dialog.getByRole('button', { name: /^Post to/ })])
      assert.equal(await control.isDisabled(), true, 'reconnecting cannot unlock an unresolved publication');
    await dialog.getByText('Public — anyone can see', { exact: true }).waitFor();
    await shot('receipt-reconnected-locked');
    await retryReceipt.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(starts.length, beforeMissing + 2); assert.equal(starts.at(-1).checkOnly, true);
    assert.notEqual(starts.at(-1).job, publicJob);
    for (const receiptInput of starts.slice(beforeMissing)) {
      assert.equal(receiptInput.checkOnly, true);
      for (const key of ['library', 'ids', 'destination', 'expectedAccount', 'expectedVisibility', 'title', 'words'])
        assert.deepEqual(receiptInput[key], originalInput[key]);
    }
    assert.equal(reads.length, readsBeforeReceipt, 'failed receipt recovery does not prepare or review another gallery');
    assert.equal(decisions.length, beforeApproval + 1, 'lost approval is never automatically retried');

    // Preview-only sharing adds no review; uncertain outcomes still require checkOnly.
    mode = 'normal'; const beforeNormalReads = reads.length;
    await select([1, 0]); await compose('Normal preview share'); await primary().click(); await dialog.waitFor({ state: 'hidden' });
    assert.equal(reads.length, beforeNormalReads);
    await select([0]); await compose('Uncertain gallery'); mode = 'uncertain'; await primary().click();
    await dialog.getByRole('button', { name: 'Check share status', exact: true }).waitFor();
    assert.equal(await dialog.getByLabel('Title', { exact: true }).isDisabled(), true);
    const uncertainInput = starts.at(-1), beforeCheck = starts.length;
    await dialog.getByRole('button', { name: 'Check share status', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(starts.length, beforeCheck + 1); assert.equal(starts.at(-1).checkOnly, true);
    for (const key of ['library', 'ids', 'destination', 'expectedAccount', 'expectedVisibility', 'title', 'words'])
      assert.deepEqual(starts.at(-1)[key], uncertainInput[key]);
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => window.reviewUrls.created.every(url => window.reviewUrls.revoked.includes(url))), true);
    reports.push({ width, starts: starts.length, decisions: decisions.length, reviewedJpegHashes: heldHashes,
      states: ['preparing', 'review loading/ready', 'same-job approval/upload', 'cancel failed/confirmed/draft preserved', 'RPC/decode error and retry',
        'connection loss/same-job recovery', 'expiry/prepare-again', 'account/selection mismatch', 'public review/keyboard approval', 'lost approval/missing job/receipt reconciliation',
        'failed receipt auth/reconnect/exact checkOnly lock', 'approval dropped before processing/same-review cancellation/zero upload',
        'ordinary preview', 'uncertain/checkOnly', 'keyboard', 'Blob URL cleanup'], errors });
    console.log(`Original review ${width}px passed: ${reports.at(-1).states.join(', ')}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.unrouteAll({ behavior: 'ignoreErrors' }); await context.close();
  }
  await writeFile(`${artifacts}/results.json`, JSON.stringify(reports, null, 2));
} finally { await browser.close(); }
