import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function reviewPlanEditor({ browser, page, modal, subject, step, artifacts }) {
  const plan = modal.getByRole('region', { name: 'Proposed plan' });
  const trigger = plan.locator('[data-focus=step]');
  const pencil = plan.getByRole('button', { name: 'Edit step 1', exact: true });
  const input = plan.getByRole('textbox', { name: 'Edit step 1' });
  const archive = plan.locator('li').last();
  const approve = modal.getByRole('button', { name: 'Approve plan' });
  const undo = plan.getByRole('button', { name: 'Undo remove' });
  const long = 'Check the venue seating plan and confirmation from the workshop coordinator. '.repeat(3).trim();
  const opacity = button => button.locator('..').evaluate(el => getComputedStyle(el).opacity);
  await trigger.waitFor();
  await modal.getByRole('heading', { name: subject }).hover();
  assert.equal(await opacity(pencil), '0');
  await trigger.hover();
  assert.equal(await opacity(pencil), '1');
  assert.equal(await pencil.locator('svg[data-icon=Edit]').count(), 1);
  assert.equal(await plan.getByRole('button', { name: 'Remove step 1' }).locator('svg[data-icon=Trash2]').count(), 1);
  await trigger.click();
  await input.and(page.locator(':focus')).waitFor();
  assert.equal(await input.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), step);
  await input.fill(long);
  await input.press('Enter');
  await trigger.and(page.locator(':focus-visible')).waitFor();
  assert.match(await trigger.innerText(), /Check the venue seating plan/);
  await page.keyboard.press('Tab');
  await pencil.and(page.locator(':focus-visible')).waitFor();
  assert.equal(await opacity(pencil), '1');
  await page.screenshot({ path: join(artifacts, 'plan-editor-keyboard.png') });
  await page.keyboard.press('Enter');
  await input.fill('An edit to cancel.');
  await input.press('Escape');
  await pencil.and(page.locator(':focus')).waitFor();
  assert.match(await trigger.innerText(), /Check the venue seating plan/);
  await pencil.click();
  await input.fill('Save the revised workshop reference.');
  await modal.getByRole('heading', { name: subject }).click();
  await plan.getByRole('button', { name: /Save the revised workshop reference/ }).waitFor();
  assert.equal(await archive.getByRole('button').count(), 0);
  await page.screenshot({ path: join(artifacts, 'plan-editor-desktop.png') });

  const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  touch.setDefaultTimeout(15000);
  try {
    await touch.goto(page.url());
    await touch.getByRole('button', { name: subject, exact: true }).tap();
    const touchPlan = touch.getByRole('region', { name: 'Proposed plan' });
    const touchEdit = touchPlan.getByRole('button', { name: 'Edit step 1', exact: true });
    const touchInput = touchPlan.getByRole('textbox', { name: 'Edit step 1' });
    assert.equal(await opacity(touchEdit), '1');
    await touchEdit.tap();
    await touchInput.fill(long);
    assert.ok(await touchInput.evaluate(el => el.clientHeight > 2 * parseFloat(getComputedStyle(el).lineHeight) &&
      el.scrollHeight - el.clientHeight <= 2 && document.documentElement.scrollWidth <= innerWidth));
    await touch.screenshot({ path: join(artifacts, 'plan-editor-narrow.png') });

    await trigger.click();
    await input.fill('This desktop draft must survive a conflicting save.');
    await touchInput.press('Enter');
    const unsaved = modal.getByRole('textbox', { name: 'Unsaved step text' });
    await unsaved.waitFor();
    assert.equal(await unsaved.inputValue(), 'This desktop draft must survive a conflicting save.');
    assert.equal(await approve.getAttribute('aria-disabled'), 'true');
    await modal.getByRole('button', { name: 'Discard edit' }).click();
    await trigger.and(page.locator(':focus')).waitFor();
    assert.match(await trigger.innerText(), /Check the venue seating plan/);

    let continueApproval;
    const held = new Promise(resolve => { continueApproval = resolve; });
    const staleRequest = page.waitForRequest('**/rpc/deckApprove');
    await page.route('**/rpc/deckApprove', async route => { await held; await route.continue(); }, { times: 1 });
    await approve.click();
    await staleRequest;
    try {
      await touchPlan.getByRole('button', { name: 'Remove step 1' }).tap();
      await touchPlan.getByText('0 of 1 done', { exact: true }).waitFor();
    } finally { continueApproval(); }
    await modal.getByRole('alert').filter({ hasText: 'The plan changed' }).waitFor();
    await plan.getByText('0 of 1 done', { exact: true }).waitFor();
    await undo.click();
    await trigger.and(page.locator(':focus')).waitFor();
    await plan.getByText('0 of 2 done', { exact: true }).waitFor();
    await plan.getByRole('button', { name: 'Remove step 1' }).press('Enter');
    await undo.and(page.locator(':focus')).waitFor();
    await plan.getByText('0 of 1 done', { exact: true }).waitFor();
    assert.equal(await archive.getByRole('button').count(), 0);
  } finally { await touch.close(); }
}

export async function boardContainment({ browser, url, session, artifacts }) {
  const page = await browser.newPage({ viewport: { width: 390, height: 880 } });
  page.setDefaultTimeout(12000);
  try {
    const template = session.conversations.find(row => row.conversationId === 'Tvenue');
    const token = 'LongSyntheticIdentifier'.repeat(7);
    const subject = 'Synthetic venue dossier ' + token;
    const step = 'Check ' + token + ' before filing the paperwork.';
    const gtd = {
      areas: [
        { title: 'Synthetic workshop area ' + token, href: '/plugins/gtd/areas/area_fixture' },
        { title: 'Synthetic facilities area ' + token, href: '/plugins/gtd/areas/area_facilities' },
        { title: 'Synthetic planning area ' + token, href: '/plugins/gtd/areas/area_planning' },
      ],
      project: { title: 'Synthetic venue project ' + token, href: '/plugins/gtd/projects/project_fixture' },
    };
    const moreAreas = Array.from({ length: 6 }, (_, i) =>
      ({ title: `Synthetic area ${i + 4} ${token}`, href: `/plugins/gtd/areas/area_fixture_${i + 4}` }));
    const stages = [['up_next', 'found'], ['preparing', 'preparing'], ['now', 'ready'], ['applying', 'applying'], ['done', 'done']];
    const conversations = stages.map(([lane, status]) => ({
      ...template, conversationId: 'Tlong-' + lane, lane, status, subject,
      gtd: lane === 'preparing' ? { ...gtd, areas: [...gtd.areas, ...moreAreas] } : gtd,
      mail: { ...template.mail, sender: 'coordinator'.repeat(5) + '@workshopnotifications.example' },
      card: lane === 'now' ? { ...template.card,
        plan: { ...template.card.plan, todos: [{ content: step, status: 'pending' }] } } : undefined,
      planChange: lane === 'applying' ? { approved: [step], current: ['Recheck ' + token] } : undefined,
    }));
    await page.route(/\/rpc\/deck(?:Read|Select)$/, route => route.fulfill({
      json: { ok: true, result: { revision: 1000, session: { ...session, conversations } } },
    }));
    await page.goto(new URL('.', url).href);
    await page.getByRole('button', { name: session.folder, exact: true }).click();
    const board = page.getByRole('region', { name: 'Review board' });
    const ready = board.locator('.deck-ready-card');
    await ready.waitFor();
    for (const width of [390, 800, 1440]) {
      await page.setViewportSize({ width, height: 880 });
      await ready.waitFor();
      const layout = await board.evaluate(node => {
        const lanes = [...node.querySelectorAll('.deck-lane')];
        const deck = node.closest('.deck');
        const ready = node.querySelector('.deck-ready-card');
        const preview = ready.querySelector('.deck-plan-preview');
        const wraps = element => {
          const text = document.createRange();
          text.selectNodeContents(element);
          return text.getClientRects().length > 1;
        };
        const overflow = [];
        const within = (inner, outer) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 &&
          inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
        for (const lane of lanes) {
          const laneBounds = lane.getBoundingClientRect();
          for (const card of lane.querySelectorAll('.deck-results > li')) {
            const bounds = card.getBoundingClientRect();
            if (!within(bounds, laneBounds)) overflow.push([lane.dataset.stage, 'card',
              { width: bounds.width, height: bounds.height }, { width: laneBounds.width, height: laneBounds.height }]);
            for (const child of card.querySelectorAll(':scope > *, .deck-row-title > *, .deck-row-title bdi, .deck-meta > *, ' +
              '.gtd-composer-record > a, .deck-result-head > *, .deck-row-actions > *, .deck-plan-comparison > *, .deck-plan-steps li')) {
              if (!child.getClientRects().length) continue;
              const rect = child.getBoundingClientRect();
              if (!within(rect, bounds)) overflow.push([lane.dataset.stage, child.tagName, child.className, rect.width, bounds.width]);
            }
          }
        }
        return {
          order: lanes.map(lane => lane.dataset.stage), overflow,
          boardOverflow: node.scrollWidth - node.clientWidth, pageOverflow: deck.scrollWidth - deck.clientWidth,
          documentOverflow: document.documentElement.scrollWidth - innerWidth,
          subjectWraps: wraps(ready.querySelector('.deck-row-title bdi')),
          senderWraps: wraps(ready.querySelector('.deck-meta > bdi')),
          previewOverflow: preview.scrollWidth - preview.clientWidth,
        };
      });
      await ready.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifacts, `board-long-cards-${width}.png`) });
      assert.deepEqual(layout.order, stages.map(([lane]) => lane));
      assert.deepEqual(layout.overflow, [], `Card or content crosses its lane at ${width} CSS px`);
      assert.ok(layout.subjectWraps && layout.senderWraps && layout.previewOverflow <= 1);
      assert.ok(layout.pageOverflow <= 1 && layout.documentOverflow <= 1, `Page scrolls horizontally at ${width} CSS px`);
      assert.equal(layout.boardOverflow > 1, width < 1440);
      await board.evaluate(node => { node.scrollLeft = node.scrollWidth; });
      await page.waitForFunction(() => {
        const board = document.querySelector('.deck-board');
        const bounds = board.getBoundingClientRect();
        const last = board.querySelector('[data-stage=done].deck-lane').getBoundingClientRect();
        return last.left >= bounds.left - 1 && last.right <= bounds.right + 1;
      });
    }

    const link = ready.getByRole('link', { name: gtd.areas[1].title, exact: true });
    assert.equal(await ready.getByRole('link').count(), 4);
    assert.ok(await link.evaluate(node => node.clientWidth > 0 && node.scrollWidth > node.clientWidth &&
      getComputedStyle(node).textOverflow === 'ellipsis'));
    await link.click();
    await page.waitForURL(url => url.pathname === gtd.areas[1].href);
    await page.goBack();
    await ready.waitFor();
    const trigger = ready.getByRole('button', { name: subject, exact: true });
    await link.focus();
    await page.keyboard.press('Tab');
    await ready.getByRole('link', { name: gtd.areas[2].title, exact: true }).and(page.locator(':focus-visible')).waitFor();
    const preview = await ready.locator('.deck-plan-preview').boundingBox();
    await page.mouse.click(preview.x + 8, preview.y + 8);
    await page.getByRole('dialog').getByRole('heading', { name: subject, exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await trigger.and(page.locator(':focus')).waitFor();
  } finally {
    await page.close();
  }
}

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
  const row = session.conversations.find(row => row.conversationId === 'Tvenue');
  const threadId = row.threadId;
  await thread.press('Enter');
  await page.waitForURL(url => url.pathname.endsWith('/' + threadId));
  await page.getByRole('button', { name: /0\/3 Checklist/ }).waitFor();
  const composer = page.locator('[contenteditable=true]').first();
  const draft = 'Synthetic unsent workshop reply.';
  await composer.fill(draft);
  const readOnReturn = page.waitForRequest(request =>
    request.url().endsWith('/rpc/deckEmail') && request.postDataJSON().emailId === 'Mrelay');
  await page.goBack();
  await thread.and(page.locator(':focus')).waitFor();
  await modal.getByLabel('Reviewed email').waitFor();
  assert.equal(await modal.getByLabel('Reviewed email').inputValue(), 'Mrelay');
  await modal.getByText('Venue layout.pdf', { exact: true }).waitFor();
  assert.deepEqual((await readOnReturn).postDataJSON(), {
    sessionId: session.id, conversationId: row.conversationId, revision: row.revision, emailId: 'Mrelay',
  });
  await page.waitForFunction(selector => document.querySelector(selector)?.scrollTop === 370, selector);
  assert.equal(await page.evaluate(() => window.reviewBeforeNavigation.isConnected), false);
  await thread.press('Enter');
  await page.waitForURL(url => url.pathname.endsWith('/' + threadId));
  await composer.getByText(draft, { exact: true }).waitFor();
  await page.goBack();
  await thread.and(page.locator(':focus')).waitFor();

  // Closing a nested native dialog must keep the review and its focus target.
  await thread.evaluate(button => {
    const nested = document.createElement('dialog');
    nested.setAttribute('aria-label', 'Synthetic nested dialog');
    nested.innerHTML = '<button type="button">Nested control</button>';
    nested.addEventListener('close', () => nested.remove(), { once: true });
    button.closest('dialog').append(nested);
    nested.showModal();
  });
  await page.getByRole('button', { name: 'Nested control' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await thread.and(page.locator(':focus')).waitFor();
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
      make(2, longSubject, { card: { ...template.card, brief: longBrief } }),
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
    assert.equal(await modal.locator('.deck-todos').getByText(/Archive/).count(), 1);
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
    assert.equal(submissions[0].sessionId, session.id);
    assert.equal(submissions[0].archive, true);
    assert.equal(submissions[0].fingerprint, template.card.plan.fingerprints.archive);
    await page.keyboard.press('Escape');
    assert.ok(await heading.isVisible(), 'Escape must keep the exact plan visible during approval');
    await approve.press('Enter');
    assert.equal(submissions.length, 1);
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
