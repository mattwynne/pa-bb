import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function reviewAdvice({ page, modal, artifacts }) {
  const advice = modal.locator('.deck-advice');
  const surfaces = new Set();
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    for (const [name, width, height] of [['desktop', 1280, 960], ['phone', 390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, colorScheme === 'dark');
      await advice.waitFor();
      assert.equal(await advice.getByRole('heading').count(), 0);
      assert.equal(await advice.locator('p').count(), 2);
      assert.equal(await advice.locator('strong').textContent(), 'Confirm 14 March');
      assert.equal(await advice.getByRole('link', { name: 'See the venue guide' }).getAttribute('href'), 'https://example.com/venue');
      const geometry = await advice.evaluate(node => {
        const style = getComputedStyle(node);
        const card = getComputedStyle(node.closest('dialog'));
        const checklist = getComputedStyle(node.closest('dialog').querySelector('.deck-checklist'));
        const [first, second] = node.querySelectorAll('p');
        return {
          edges: [style.borderTop, style.borderRight, style.borderBottom, style.borderLeft],
          expectedEdge: checklist.borderTop,
          surface: style.backgroundColor, neutral: checklist.backgroundColor, card: card.backgroundColor,
          padding: style.padding, radius: style.borderRadius, size: getComputedStyle(first).fontSize,
          leading: parseFloat(getComputedStyle(first).lineHeight),
          paragraphGap: second.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
          linkDecoration: getComputedStyle(second.querySelector('a')).textDecorationLine,
        };
      });
      assert.deepEqual(geometry.edges, Array(4).fill(geometry.expectedEdge));
      assert.equal(geometry.surface, geometry.neutral);
      assert.notEqual(geometry.surface, geometry.card);
      assert.equal(geometry.padding, '12px 14px');
      assert.equal(geometry.radius, '9px');
      assert.equal(geometry.size, '13px');
      assert.ok(Math.abs(geometry.leading - 13 * 1.55) < .1);
      assert.equal(geometry.paragraphGap, 9);
      assert.equal(geometry.linkDecoration, 'underline');
      surfaces.add(geometry.surface);
      await page.screenshot({ path: join(artifacts, `review-summary-${colorScheme}-${name}.png`) });
    }
  }
  assert.equal(surfaces.size, 2);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: 960 });
  await advice.waitFor();
}

export async function reviewViewportAndReturn({ page, modal, session, artifacts }) {
  const selector = '.deck-modal-scroll';
  const footer = modal.locator('.deck-modal-actions');
  const lastStep = modal.locator('.deck-todos li').last();
  const disclosure = modal.locator('summary');
  const thread = modal.getByRole('button', { name: 'Open thread' });
  const cdp = await page.context().newCDPSession(page);
  assert.match(await page.locator('meta[name=viewport]').getAttribute('content'), /viewport-fit=cover/);

  const bounds = () => modal.evaluate(node => {
    const dialog = node.getBoundingClientRect();
    const footer = node.querySelector('footer').getBoundingClientRect();
    const actions = node.querySelector('.deck-decision-actions').getBoundingClientRect();
    const heading = node.querySelector('h2').getBoundingClientRect();
    const stage = node.querySelector('.deck-badge').getBoundingClientRect();
    const close = node.querySelector('[aria-label="Close email details"]').getBoundingClientRect();
    return { top: dialog.top, bottom: dialog.bottom, footerTop: footer.top, footerRight: footer.right,
      actionsRight: actions.right, stageBottom: stage.bottom, closeBottom: close.bottom, headingTop: heading.top };
  });

  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
  await page.waitForFunction(() => {
    const dialog = document.querySelector('.deck-modal');
    const rect = dialog.getBoundingClientRect();
    return rect.top >= 59 && rect.bottom <= 798;
  });
  const initial = await bounds();
  assert.ok(initial.stageBottom <= initial.headingTop && initial.closeBottom <= initial.headingTop);
  assert.ok(initial.footerRight - initial.actionsRight < 18);
  assert.equal(await disclosure.evaluate(node => getComputedStyle(node).listStyleType), 'none');
  assert.equal(await disclosure.locator('svg').count(), 2);
  assert.equal(await disclosure.locator('..').getAttribute('open'), '');

  // WebKit can pan a unit-scale visual viewport without changing the layout viewport.
  await page.evaluate(() => {
    Object.defineProperties(visualViewport, { offsetTop: { configurable: true, value: 29 },
      height: { configurable: true, value: 690 } });
    visualViewport.dispatchEvent(new Event('scroll'));
  });
  const offset = await bounds();
  assert.ok(offset.top >= 29 + 59 && offset.bottom <= 29 + 690 - 46);
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--bb-safe-area-bottom', '55px');
  });
  assert.ok((await bounds()).bottom <= 29 + 690 - 67);
  await modal.locator(selector).evaluate(node => { node.scrollTop = node.scrollHeight; });
  const last = await lastStep.boundingBox();
  const actions = await footer.boundingBox();
  assert.ok(last.y + last.height <= actions.y, 'The final plan step clears the footer');
  assert.ok(actions.y < initial.bottom);
  await page.screenshot({ path: join(artifacts, 'review-inset-narrow.png') });

  await page.evaluate(() => {
    document.documentElement.style.removeProperty('--bb-safe-area-bottom');
    delete visualViewport.offsetTop;
    delete visualViewport.height;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0 } });
  await cdp.detach();
  await modal.locator(selector).evaluate(node => { node.scrollTop = 370; });
  assert.equal(await modal.locator(selector).evaluate(node => node.scrollTop), 370);
  await modal.evaluate(node => { window.reviewBeforeNavigation = node; });
  const threadId = session.conversations.find(row => row.conversationId === 'Tvenue').threadId;
  await thread.click();
  await page.waitForURL(url => url.pathname.endsWith('/' + threadId));
  await page.getByRole('button', { name: /0\/3 Checklist/ }).waitFor();
  await page.goBack();
  await thread.and(page.locator(':focus')).waitFor();
  await modal.getByLabel('Reviewed email').waitFor();
  assert.equal(await modal.getByLabel('Reviewed email').inputValue(), 'Mrelay');
  await modal.getByText('Venue layout.pdf', { exact: true }).waitFor();
  await page.waitForFunction(selector => document.querySelector(selector)?.scrollTop === 370, selector);
  assert.equal(await page.evaluate(() => window.reviewBeforeNavigation.isConnected), false);
}

export async function reviewQueue({ browser, url, session, artifacts }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.setDefaultTimeout(12000);
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    window.reviewAnimations = [];
    Element.prototype.animate = function (keyframes, options) {
      if (this.matches('.deck-modal')) window.reviewAnimations.push(keyframes);
      return animate.call(this, keyframes, options);
    };
  });
  try {
    const template = session.conversations.find(row => row.conversationId === 'Tvenue');
    const make = (sequence, subject, changes = {}) => ({
      ...template, conversationId: 'Tfixture' + sequence, subject, emailCount: 1, mail: undefined, gtd: undefined,
      covered: undefined, lane: 'now', status: 'ready', ...changes,
    });
    const longSubject = 'Middle plan for the November workshop and follow-up with the venue coordinator';
    const longBrief = Array.from({ length: 40 }, () => 'Follow up with the Spring workshop project.').join('\n\n');
    const rows = [
      make(1, 'Earlier plan'),
      make(2, longSubject, { card: { ...template.card, brief: longBrief, archive: false } }),
      make(3, 'Unavailable plan', { card: { ...template.card, plan: { state: 'unavailable' } } }),
      make(4, 'Needs a decision', { card: undefined, lane: 'applying', status: 'needs_you',
        attention: { reason: 'Choose a date.', nextStep: 'Open the thread.', thread: { state: 'open', threadId: template.threadId } } }),
      make(5, 'Later plan'),
    ];
    let revision = 1000;
    const result = () => ({ ok: true, result: { revision, session: { ...session, conversations: rows } } });
    await page.route('**/api/v1/plugins/inbox-zero/rpc/deckRead', route => route.fulfill({ json: result() }));
    const submissions = [];
    const firstRequest = Promise.withResolvers();
    const firstConfirmation = Promise.withResolvers();
    await page.route('**/api/v1/plugins/inbox-zero/rpc/deckApprove', async route => {
      const input = route.request().postDataJSON();
      submissions.push(input);
      if (submissions.length === 1) {
        firstRequest.resolve();
        await firstConfirmation.promise;
      }
      const row = rows.find(row => row.conversationId === input.conversationId);
      Object.assign(row, { card: undefined, lane: 'applying', status: 'applying' });
      revision++;
      await route.fulfill({ json: result() });
    });

    await page.goto(url);
    const modal = page.getByRole('dialog');
    const card = page.locator('.deck-ready-card').filter({ hasText: longSubject });
    const preview = card.locator('.deck-plan-preview');
    await preview.waitFor();
    const target = await preview.boundingBox();
    await page.mouse.click(target.x + target.width * .9, target.y + target.height / 2);
    const heading = modal.getByRole('heading', { name: longSubject });
    await heading.and(page.locator(':focus')).waitFor();
    assert.equal(await heading.evaluate(node => getComputedStyle(node).outlineStyle), 'none');
    await modal.getByText('Follow up with the Spring workshop project.').first().waitFor();
    assert.equal(await modal.getByRole('link', { name: /Spring workshop|Workshops/ }).count(), 0);
    assert.equal(await modal.locator('.deck-todos').getByText(/Archive/).count(), 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await heading.and(page.locator(':focus')).waitFor();
    assert.ok(await heading.evaluate(node => {
      const titleBox = node.getBoundingClientRect();
      const stageBox = node.closest('dialog').querySelector('.deck-modal-tools').getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(node.querySelector('bdi'));
      return text.getClientRects().length > 1 && titleBox.top >= stageBox.bottom;
    }));
    await page.setViewportSize({ width: 1280, height: 960 });
    await page.reload();
    await heading.and(page.locator(':focus')).waitFor();
    await modal.locator('.deck-modal-scroll').evaluate(node => { node.scrollTop = 600; });

    const approve = modal.getByRole('button', { name: 'Approve plan' });
    await approve.click();
    await page.waitForFunction(() => document.querySelector('.deck-modal .deck-primary')?.getAttribute('aria-disabled') === 'true');
    await firstRequest.promise;
    assert.equal(await heading.isVisible(), true);
    assert.equal(await page.evaluate(() => window.reviewAnimations.length), 0);
    assert.equal(submissions[0].conversationId, 'Tfixture2');
    assert.equal(submissions[0].archive, false);
    assert.equal(submissions[0].fingerprint, template.card.plan.fingerprints.keep);
    firstConfirmation.resolve();
    await modal.getByRole('button', { name: 'Approved', exact: true }).waitFor();
    const later = modal.getByRole('heading', { name: 'Later plan' });
    await later.and(page.locator(':focus')).waitFor();
    assert.equal(await modal.locator('.deck-modal-scroll').evaluate(node => node.scrollTop), 0);
    assert.equal(await page.evaluate(() => window.reviewAnimations.length), 2);
    assert.match(await page.evaluate(() => window.reviewAnimations[0].at(-1).transform), /translateX\([1-9]\d+px\)/);
    assert.equal(await page.evaluate(() => window.reviewAnimations[1][0].transform), 'translateX(-32px)');
    await page.screenshot({ path: join(artifacts, 'review-advanced-desktop.png') });

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await approve.click();
    await modal.getByRole('button', { name: 'Approved', exact: true }).waitFor();
    await modal.getByRole('heading', { name: 'Earlier plan' }).and(page.locator(':focus')).waitFor();
    assert.equal(submissions[1].conversationId, 'Tfixture5');
    assert.equal(submissions[1].fingerprint, template.card.plan.fingerprints.archive);
    assert.equal(await page.evaluate(() => window.reviewAnimations.length), 2);
    await approve.click();
    await modal.waitFor({ state: 'hidden' });
    assert.equal(submissions[2].conversationId, 'Tfixture1');
    await page.getByRole('status').filter({ hasText: 'Plan approved.' }).waitFor();
  } finally {
    await page.close();
  }
}
