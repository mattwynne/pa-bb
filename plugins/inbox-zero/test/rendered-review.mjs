// Stock BB with disposable state, synthetic Fastmail and GTD, and a local ACP agent.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { renderedHistory } from './rendered-history.mjs';
import { renderedHistoryLoading } from './rendered-history-loading.mjs';
import { renderedHistoryTouch } from './rendered-history-touch.mjs';
import { deckRpc } from '../deck-contract.ts';

const fixtures = {
  account: 'u12345678',
  area: 'Community events',
  project: 'Organize the Repair Café',
  nextProject: 'Find a summer venue',
  subjects: ['Confirm the volunteer rota', 'Summer venue availability', 'Loading entrance and arrival time'],
  pitchSubject: 'Generic unsolicited service pitch',
  largeSubjects: ['Cedar procurement', 'Stadium insurance', 'Ceramics invoice', 'Winter athletics'],
  sender: { address: 'alex@library.example', name: 'Alex' },
};
const script = fileURLToPath(import.meta.url);
const pkg = fileURLToPath(new URL('../', import.meta.url));
const senderRouting = process.argv.includes('--sender-routing');
const contextualUnsubscribe = process.argv.includes('--contextual-unsubscribe');
const contextRefresh = process.argv.includes('--context-refresh');
const contactAddress = process.argv.includes('--contact-address');
const ticketCalendar = process.argv.includes('--ticket-calendar');
const markDone = process.argv.includes('--mark-done');
const archiveResult = process.argv.includes('--archive-result');
const queueOrder = process.argv.includes('--queue-order');
const needsYouThread = process.argv.includes('--needs-you-thread');
const preparationRecheck = process.argv.includes('--preparation-recheck') || needsYouThread;
const gtdArchiveGate = process.argv.includes('--gtd-archive-gate');
const gtdHandoff = process.argv.includes('--gtd-handoff');
const explicitCc = process.argv.includes('--explicit-cc');
const coordinator = 'coordinator@example.org';
const organizer = 'organizer@example.org';
const venueReply = 'Hi Alex, we will arrive at 9:30.';
const boardTabName = label => new RegExp(`^${label} \\d+(?:, |$)`);
const existingContact = { contactId: 'C1', name: 'Alex Rivera', existingAddress: 'alex.old@example.com' };
const ref = (kind, title) => {
  const id = (kind === 'area' ? 'Areas/' : 'Projects/') + title + '.md';
  return { kind, id, source: 'one', title, href: '/plugins/gtd/' + kind + 's/' + Buffer.from(JSON.stringify(['one', id])).toString('base64url') };
};
const personHref = id => '/plugins/gtd/people/' + Buffer.from(JSON.stringify(['one', id])).toString('base64url');
const area = ref('area', fixtures.area);
const project = ref('project', fixtures.project);
const nextProject = ref('project', fixtures.nextProject);
const replyUrl = 'https://example.com/message';
const excerpt = 'Can you confirm the details for our visit? [Quoted email text](https://example.com/quoted)';
const consentAction = 'Sign [Example consent form](https://example.com/form) and send the PDF back to [[People/Alex Example]]';
const customRows = ['Check the venue’s availability', 'Check whether the venue has a loading area'].map((effect, index) => ({
  type: 'custom', id: '6b9fb8b2-d45b-42ba-8b7b-af1697de888' + index, evidenceIds: ['M2'],
  operation: { kind: 'follow_up', intent: 'investigate', target: 'Synthetic venue', effect, blocksArchive: index === 0 },
}));
const example = index => ({
  context: [
    `A reply arrived. [Read the reply](${replyUrl})`,
    'The Area already coordinates the volunteer team. The venue still needs a project.',
    'The project note confirms that volunteers arrive at 9:30 and use the loading entrance.',
  ][index - 1],
  excerpt: 'Can you confirm the details for our visit?',
  sender: fixtures.sender, area, ...(index === 2 ? {} : { project }),
  items: [
    ...(index === 2 ? [{ type: 'project', area, title: nextProject.title, expectedId: nextProject.id }] : []),
    { type: 'action', title: [consentAction, 'Book a venue tour', 'Confirm the loading entrance and arrival time with [[People/Alex Example|Alex]]'][index - 1],
      target: index === 2 ? area : project, context: index === 1 ? 'Errands' : 'Email', due: '2026-12-12', recommended: true,
      ...(gtdHandoff && index === 1 ? { archiveAfterGtd: 'accepted' } : {}) },
    ...(index === 3 ? [{ type: 'draft', title: 'Confirm arrival and the loading entrance', recommended: true,
      body: 'Hi Alex, we will arrive at 9:30 and use the loading entrance.' }] : []),
    ...(index === 2 ? customRows : []),
  ],
});

// Rendered states from mocked reads, including the three cards from the iteration 005 synthetic Screener.
async function checkStates({ page, base, artifacts }) {
  const rpc = method => '**/api/v1/plugins/inbox-zero/rpc/' + method;
  const status = page.locator('.deck-activity');
  const id = randomUUID();
  const mail = (subject, extra = {}) => ({ message: { id: 'M' + subject.length, subject, receivedAt: extra.receivedAt ?? '2026-12-04T17:00:00Z',
    url: 'https://app.fastmail.com/mail/Archive/T1.M1?u=12345678' }, sender: extra.sender ?? 'news@club.example' });
  const row = (conversationId, subject, rest) => ({ conversationId, subject, emailCount: 1, ...rest });
  const item = (index, type, label, detail, rest = {}) => ({ id: 'i' + index, type, label, detail, recommended: true, available: true, ...rest });
  const cards = {
    newsletter: row('Ta', 'Club news: December', { status: 'ready', revision: randomUUID(), mail: mail('Club news: December'),
      card: { context: 'A monthly newsletter you have never opened.\nThe list offers one-click unsubscribe.\n\nNo reply is needed.',
        excerpt: 'December news: the winter social, new route maps and the AGM date.', items: [
        item(0, 'unsubscribe', 'Unsubscribe', 'Club news · One-click unsubscribe')] } }),
    trip: row('Tb', 'Museum trip moved to 11:00', { status: 'ready', revision: randomUUID(),
      mail: mail('Museum trip moved to 11:00', { sender: 'office@school.example' }),
      card: { excerpt: 'The museum trip on Thursday now starts at 11:00 instead of 10:00.', context: 'The school moved Thursday’s museum trip. It is already in the Family calendar and the **School trips** project.', project,
        items: [item(0, 'event', 'Change event to 11:00', 'Museum trip · Thu, Dec 10, 10:00 → 11:00 · Family'),
          item(1, 'action', 'Add GTD action', 'Sign Example consent form · In ' + project.title + ' · Due 2026-12-09', { action: {
            text: consentAction + ' [[Contexts/Errands]]',
            contextColors: { Errands: '#2f9e44' }, target: project, due: '2026-12-09',
            people: [{ link: 'People/Alex Example', name: 'Alex Example', href: personHref('People/Alex Example.md') }] } }),
          item(2, 'correspondence', 'Link conversation to project', project.title + ' · GTD correspondence'),
          item(3, 'contact', 'Add sender to Fastmail Contacts', 'office@school.example', { available: false, recommended: false,
            problem: 'The sender is already a Fastmail contact.' })] } }),
    invite: row('Tc', 'Invitation: Planning @ Fri Dec 11', { status: 'ready', revision: randomUUID(),
      mail: mail('Invitation: Planning @ Fri Dec 11', { sender: 'host@example.test' }),
      card: { excerpt: 'You have been invited to Planning.', context: 'The invitation is for your Gmail address, so Review answers from that Google account.',
        items: [item(0, 'invitation', 'Accept invitation', 'Planning · Fri, Dec 11, 09:00 · as me@gmail.example · Google Calendar')] } }),
    // An Apple Mail forward: text split around six inline images, plus a PDF. The agent chose the quote.
    forward: row('Td', 'Fwd: Allotment rota', { status: 'ready', revision: randomUUID(), mail: mail('Fwd: Allotment rota', { sender: 'sam@example.test' }),
      card: { context: 'Sam forwarded the allotment society’s spring rota (PDF attached).',
        excerpt: 'Hi all, the spring rota is attached.\nPlease pick two Saturdays by Friday.', items: [
          item(0, 'action', 'Add GTD action', 'Pick two Saturdays on the allotment rota · In ' + project.title + ' · Due 2026-12-11', { action: {
            text: 'Pick two Saturdays on the allotment rota and tell [[People/Sam Unknown|Sam]]', contextColors: {}, target: project,
            newProject: 'Allotment spring season', due: '2026-12-11', people: [] } })] } }),
    venue: row('Te', 'Venue hold for December', { status: 'ready', revision: randomUUID(), emailCount: 2,
      mail: mail('Venue hold for December', { receivedAt: '2026-12-05T06:30:00Z' }),
      card: { excerpt: 'We can hold the hall until 5 pm on Monday.',
        context: 'Reply by **5 pm on Monday, Dec 7** to keep the venue hold.\n\n' +
          '- [Confirm the deposit with the treasurer.](javascript:example)\n' +
          '- Check the [venue booking note](https://example.com/venue). ' +
          '<img src="https://example.com/raw-image"> ![Tracking](https://example.com/markdown-image)',
        otherMessages: [{ id: 'MvenueEarlier', subject: 'Venue hire enquiry', receivedAt: '2026-12-03T14:45:00Z' }], items: [] } }),
  };
  const session = (rest = {}) => ({ id, mailbox: { accountId: fixtures.account, mailboxId: 'screener' }, folder: 'Screener', phase: 'active',
    current: null, attentionCount: 0, counts: { total: 12, finished: 4, automatic: 2, moved: 0, complete: true }, discovery: 'verified', activity: [],
    cleanup: { archives: [{ emailId: 'A1', subject: 'Generic unsolicited service pitch', ruleTitle: 'Unsolicited pitches' }],
      archived: 7, ambiguous: 0, blocked: 0, uncertain: 0 }, conversations: [], ...rest });
  let snapshot = session({ counts: { total: 0, finished: 0, automatic: 0, moved: 0, complete: false }, activity: ['rules', 'discovering'] });
  let revision = 0;
  const respond = route => {
    const conversations = snapshot.conversations.map(row => ({
      lane: row.conversationId === snapshot.current ? 'now' : 'preparing', ...row,
    }));
    return route.fulfill({ json: { ok: true, result: deckRpc.deckRead.output.parse({
      revision: ++revision, session: { ...snapshot, conversations },
    }) } });
  };
  await page.route(rpc('deckRead'), respond);
  // A remount in a clear state checks for new mail; keep that in the mocked review.
  await page.route(rpc('deckStart'), respond);
  const shot = async (name, narrow = true, visible) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await visible?.waitFor();
    await page.screenshot({ path: join(artifacts, name + (narrow ? '-narrow' : '-desktop') + '.png'), fullPage: false });
    await page.setViewportSize({ width: 1280, height: 960 });
    await visible?.waitFor();
  };
  try {
    await page.goto(base + '/plugins/inbox-zero/inbox-zero');
    await status.filter({ hasText: 'Loading standing rules…' }).waitFor();
    assert.equal(await status.locator('.deck-spinner').count(), 1);
    await shot('state-rules');
    for (const [name, card] of Object.entries(cards)) {
      snapshot = session({ current: card.conversationId, activity: name === 'trip' ? ['preparing', 'applying'] : ['preparing'],
        conversations: [card] });
      await page.getByRole('heading', { name: card.subject }).waitFor();
      await page.getByRole('tab', { name: 'Now 1', exact: true }).waitFor();
      await status.filter({ hasText: name === 'trip' ? 'Ready for your decision. Applying an earlier decision…' : 'Ready for your decision.' }).waitFor();
      await page.getByText('4 of 12 · 7 auto-archived', { exact: true }).waitFor();
      const apply = page.locator('.deck button.deck-primary').filter({ hasText: name === 'trip'
        ? /^Apply 3 items and archive$/ : name === 'venue' ? /^Archive 2 emails$/ : /^Apply 1 item and archive$/ });
      await apply.waitFor();
      assert.ok(await page.getByRole('button', { name: 'Skip', exact: true }).isVisible());
      await shot('card-' + name, true, apply);
      if (name === 'trip') {
        const row = page.locator('.deck-check').filter({ hasText: 'Add GTD action' });
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 844 });
          await checkActionText(page, row, '2026-12-09');
          await page.screenshot({ path: join(artifacts, `action-text-${width}.png`) });
        }
        await page.setViewportSize({ width: 1280, height: 960 });
      }
      if (name === 'forward') {
        const row = page.locator('.deck-check').filter({ hasText: 'Add GTD action' });
        await row.getByText(/tell Sam$/).waitFor();
        assert.equal(await row.getByRole('list', { name: 'People' }).count(), 0, 'unknown people stay plain text');
        await row.getByText('(or Allotment spring season if created)').waitFor();
      }
      if (name === 'newsletter') {
        const advice = page.getByRole('region', { name: 'Agent advice' });
        assert.equal(await advice.locator('p').count(), 2);
        assert.equal(await advice.locator('br').count(), 1);
      }
      if (name === 'venue') {
        const advice = page.getByRole('region', { name: 'Agent advice' });
        const original = page.getByRole('region', { name: 'Current email' });
        const received = original.locator('.deck-email-header time');
        assert.equal(await received.getAttribute('datetime'), '2026-12-05T06:30:00Z');
        assert.match(await received.innerText(), /^Dec 4, 2026 · 11:30 p\.m\. Vancouver time$/);
        await original.getByRole('heading', { name: 'Email excerpt' }).waitFor();
        assert.equal(await advice.locator('.deck-excerpt').count(), 0);
        assert.equal(await advice.locator('p').first().innerText(), 'Reply by 5 pm on Monday, Dec 7 to keep the venue hold.');
        assert.equal(await advice.locator('strong').innerText(), '5 pm on Monday, Dec 7');
        assert.equal(await advice.getByRole('listitem').count(), 2);
        assert.equal(await advice.getByRole('link', { name: 'venue booking note' }).getAttribute('href'), 'https://example.com/venue');
        assert.equal(await advice.getByRole('link').count(), 1);
        await advice.getByText('Confirm the deposit with the treasurer.', { exact: true }).waitFor();
        assert.equal(await advice.locator('img').count(), 0);
        const others = original.locator('summary').filter({ hasText: 'Other reviewed emails (1)' });
        await others.press('Enter');
        assert.equal(await others.evaluate(node => node.matches(':focus-visible')), true);
        const earlier = original.getByRole('listitem').filter({ hasText: 'Venue hire enquiry' });
        await earlier.getByText('Dec 3, 2026', { exact: true }).waitFor();
        assert.equal(await earlier.locator('time').getAttribute('datetime'), '2026-12-03T14:45:00Z');
        for (const [width, colorScheme] of [[1280, 'light'], [390, 'light'], [390, 'dark'], [320, 'dark']]) {
          await page.setViewportSize({ width, height: 900 });
          await page.emulateMedia({ colorScheme });
          await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, colorScheme === 'dark');
          await advice.waitFor();
          if (!await earlier.isVisible()) await others.press('Enter');
          await earlier.waitFor();
          const appearance = await advice.evaluate(node => {
            const style = getComputedStyle(node);
            const context = document.createElement('canvas').getContext('2d');
            const channels = color => {
              context.fillStyle = color;
              context.fillRect(0, 0, 1, 1);
              return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
            };
            const luminance = color => {
              const rgb = channels(color).map(value => value / 255)
                .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
              return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
            };
            const background = luminance(style.backgroundColor);
            const foreground = luminance(style.color);
            const accent = channels(style.borderInlineStartColor);
            return { contrast: (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05),
              tinted: background !== luminance(getComputedStyle(node.closest('.deck-card')).backgroundColor),
              colored: Math.max(...accent) - Math.min(...accent) >= 15,
              fits: node.closest('.deck').scrollWidth <= node.closest('.deck').clientWidth };
          });
          assert.ok(appearance.contrast >= 4.5, `Advice contrast at ${width}px in ${colorScheme}: ${appearance.contrast}`);
          assert.ok(appearance.tinted && appearance.colored && appearance.fits);
          await page.screenshot({ path: join(artifacts, `card-venue-${colorScheme}-${width}.png`) });
        }
        await page.emulateMedia({ colorScheme: 'light' });
        await page.setViewportSize({ width: 1280, height: 960 });
      }
      if (name === 'trip') {
        await shot('card-trip', false, apply);
        const contact = page.getByRole('checkbox', { name: 'Add sender to Fastmail Contacts' });
        assert.ok(await contact.isDisabled());
        await page.getByText('The sender is already a Fastmail contact.').waitFor();
        const event = page.getByRole('checkbox', { name: 'Change event to 11:00' });
        await event.press('Space');
        await page.getByRole('button', { name: 'Apply 2 items and archive', exact: true }).waitFor();
        for (const id of ['Link conversation to project', 'Add GTD action']) await page.getByRole('checkbox', { name: id }).press('Space');
        await page.getByRole('button', { name: 'Archive', exact: true }).waitFor();
      }
      await page.locator('.deck-excerpt').filter({ hasText: card.card.excerpt.split('\n')[0] }).waitFor();
      assert.equal(await page.getByText(/no readable text/).count(), 0);
    }
    const draft = row('Tdraft', 'Draft awaits send', { lane: 'applying', status: 'needs_you',
      attention: { reason: 'Saved in Fastmail Drafts.', nextStep: 'Review and send the reply in Fastmail Drafts.',
        thread: { state: 'open', threadId: 'thr_draft', role: 'review' } },
      threadId: 'thr_draft', mail: mail('Draft awaits send'), markDoneKey: '1'.repeat(64) });
    const interrupted = row('Tcontact', 'Interrupted contact write', { lane: 'applying', status: 'needs_you',
      attention: { reason: 'The contact save could not be confirmed.', nextStep: 'Check Fastmail Contacts before trying again.',
        thread: { state: 'open', threadId: 'thr_earlier', role: 'earlier_review' } } });
    const pending = row('Tpending', 'Venue follow-up', { lane: 'applying', status: 'needs_you', work: 'follow_up' });
    const blocked = row('Tblocked', 'Unverified venue email', { lane: 'preparing', status: 'blocked',
      attention: { reason: 'Could not verify the original Fastmail messages.', nextStep: 'Check the original in Fastmail and handle it manually.',
        thread: { state: 'start' } },
      mail: mail('Unverified venue email'), markDoneKey: '3'.repeat(64) });
    const done = row('Tdone', 'Research finished', { lane: 'done', status: 'done', archiveResultKey: '2'.repeat(64),
      result: { status: 'done', sentence: 'Archived the email.', items: [
        { id: customRows[0].id, label: 'Check the venue’s availability', status: 'done', sentence: 'The venue has a November slot.' },
      ] } });
    const moved = row('Tmoved', 'Moved email', { lane: null, status: 'moved', chatArchive: 'archived' });
    const automatic = row('Tautomatic', 'Automatically archived', { lane: null, status: 'done',
      result: { status: 'done', sentence: 'Archived by a standing rule.', items: [], automatic: 'Unsolicited pitches' } });
    const archived = row('Tarchived', 'Archived result', { lane: null, status: 'done', resultArchived: true });
    const screening = { ...cards.forward, lane: 'preparing', status: 'screening', card: undefined, revision: undefined };
    const queue = [
      row('Tqueued', 'Club newsletter', { lane: 'up_next', status: 'found' }),
      row('Tlater', 'Later newsletter', { lane: 'up_next', status: 'found' }),
      screening,
      { ...cards.trip, lane: 'preparing' },
    ];
    snapshot = session({ current: cards.invite.conversationId, activity: ['screening', 'applying'], attentionCount: 3,
      counts: { total: 9, finished: 5, automatic: 1, moved: 1, complete: true },
      conversations: [...queue, cards.invite, pending, draft, interrupted, blocked, done, moved, automatic, archived] });
    const tabs = page.getByRole('tablist', { name: 'Review board' });
    const panel = page.getByRole('tabpanel');
    const tab = name => tabs.getByRole('tab', { name, exact: true });
    const selectedTab = name => tabs.getByRole('tab', { name, exact: true, selected: true }).and(page.locator(':focus'));
    const applyingName = 'Applying 3, Needs you 2';
    const preparingName = 'Preparing 3, Needs you 1, preparation in progress';
    await tab('Now 1').focus();
    await page.keyboard.press('Home');
    await selectedTab('Up next 2').waitFor();
    await panel.getByText('Later newsletter', { exact: true }).waitFor();
    assert.deepEqual(await panel.getByRole('listitem').allTextContents(), ['Club newsletter', 'Later newsletter']);
    await shot('board-up-next');
    await tab('Up next 2').focus();
    await page.keyboard.press('ArrowRight');
    await selectedTab(preparingName).waitFor();
    await panel.getByText('Fwd: Allotment rota', { exact: true }).waitFor();
    await panel.getByText('Screening', { exact: true }).waitFor();
    await panel.getByText('Ready and waiting').waitFor();
    const blockedRow = panel.getByRole('listitem').filter({ hasText: blocked.subject });
    await blockedRow.getByText('Needs you', { exact: true }).waitFor();
    await blockedRow.getByText('Preparation stopped', { exact: true }).waitFor();
    await blockedRow.getByText(blocked.attention.reason).waitFor();
    await blockedRow.getByText(blocked.attention.nextStep).waitFor();
    await blockedRow.getByRole('link', { name: 'Open original in Fastmail' }).waitFor();
    // Every flagged row offers its thread beside the reason, without a disclosure.
    assert.ok(await blockedRow.getByRole('button', { name: 'Start thread', exact: true }).isVisible());
    assert.equal(await blockedRow.locator('details').count(), 0);
    await blockedRow.getByRole('button', { name: 'Mark done', exact: true }).waitFor();
    assert.doesNotMatch(await blockedRow.innerText(), /Approved|Applying|Outcome details|Archived/);
    await tab(preparingName).locator('.deck-spinner').waitFor();
    snapshot = { ...snapshot, activity: ['preparing', 'applying'], conversations: snapshot.conversations.map(row =>
      row === screening ? { ...row, status: 'preparing' } : row) };
    await panel.getByText('Preparing checklist', { exact: true }).waitFor();
    await tab(preparingName).locator('.deck-spinner').waitFor();
    await shot('board-preparing');
    await tab(preparingName).focus();
    await page.keyboard.press('ArrowRight');
    await selectedTab('Now 1').waitFor();
    await panel.getByRole('heading', { name: cards.invite.subject }).waitFor();
    assert.ok(await panel.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).isEnabled());
    await page.keyboard.press('ArrowRight');
    await selectedTab(applyingName).waitFor();
    assert.equal(await panel.getByText('Needs you', { exact: true }).count(), 2);
    await panel.getByText(draft.attention.nextStep).waitFor();
    await panel.getByText(interrupted.attention.nextStep).waitFor();
    for (const flagged of [draft, interrupted]) {
      const entry = panel.getByRole('listitem').filter({ hasText: flagged.subject });
      assert.ok(await entry.getByRole('button', { name: 'Open thread', exact: true }).isVisible());
      assert.equal(await entry.getByRole('link', { name: 'Open conversation in BB' }).count(), 0, 'one thread control per flagged row');
    }
    assert.equal(await panel.getByRole('button', { name: /thread$/ }).count(), 2, 'rows without a flag keep their plain links');
    assert.equal(await panel.getByText(blocked.subject, { exact: true }).count(), 0);
    await panel.getByText('Follow-up in progress').waitFor();
    assert.equal(await panel.getByText('Moved email').count(), 0);
    assert.equal(await panel.getByText('Generic unsolicited service pitch').count(), 0);
    await page.getByText('5 of 9 · 7 auto-archived · 1 moved', { exact: true }).waitFor();
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.locator('.deck').evaluate(node => node.scrollWidth <= node.clientWidth), true);
      for (const [name, count] of [['Up next 2', '2'], [preparingName, '3'], ['Now 1', '1'], [applyingName, '3'], ['Done 1', '1']]) {
        assert.equal(await tab(name).locator('.deck-count:not(.deck-count-attention)').innerText(), count);
      }
      assert.equal(await tab(preparingName).locator('.deck-count-attention').innerText(), '1');
      assert.equal(await tab(applyingName).locator('.deck-count-attention').innerText(), '2');
      const spinner = tab(preparingName).locator('.deck-spinner');
      assert.ok(await spinner.isVisible());
      assert.equal(await spinner.evaluate(node => getComputedStyle(node).animationName), 'deck-spin');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await spinner.evaluate(node => getComputedStyle(node).animationName), 'none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.screenshot({ path: join(artifacts, 'board-applying-' + width + '.png') });
    }
    await tab(applyingName).focus();
    await page.keyboard.press('End');
    await selectedTab('Done 1').waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await panel.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Tab');
    const archive = panel.getByRole('button', { name: 'Archive result for Research finished' });
    assert.equal(await archive.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none'), true);
    assert.equal(await panel.getByText('The venue has a November slot.').isVisible(), false);
    await panel.getByText('Outcome details', { exact: true }).press('Enter');
    await panel.getByText('The venue has a November slot.').waitFor();
    await shot('board-done');

    snapshot = session({ activity: ['applying'], attentionCount: 1, conversations: [queue[3], blocked, pending] });
    const idlePreparingName = 'Preparing 2, Needs you 1';
    await tab(idlePreparingName).click();
    await panel.getByText('Ready and waiting').waitFor();
    await tab('Applying 1').click();
    await panel.getByText('Follow-up in progress').waitFor();
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const count = tab('Applying 1').locator('.deck-count');
      await count.getByText('1', { exact: true }).waitFor();
      assert.equal(await tab(idlePreparingName).locator('.deck-spinner').count(), 0);
      assert.deepEqual(await count.allTextContents(), ['1']);
      assert.equal(await tab('Applying 1').locator('.deck-count-attention').count(), 0);
      await page.screenshot({ path: join(artifacts, 'board-ready-and-applying-' + width + '.png') });
    }
    const failedRefresh = { ...cards.invite, refresh: { status: 'failed', message: 'The updated checklist could not be prepared.' },
      threadId: 'thr_invite', attention: { reason: 'The updated checklist could not be prepared.',
        nextStep: 'Open the BB conversation to check the current evidence.', thread: { state: 'open', threadId: 'thr_invite', role: 'review' } } };
    snapshot = session({ current: failedRefresh.conversationId, attentionCount: 1, conversations: [failedRefresh] });
    await tab('Now 1, Needs you 1').click();
    await panel.getByText('Needs you', { exact: true }).waitFor();
    await panel.getByRole('alert').filter({ hasText: failedRefresh.refresh.message }).waitFor();
    assert.ok(await panel.getByRole('button', { name: 'Open thread', exact: true }).isVisible());
    await shot('board-now-needs-you');
    assert.ok(await panel.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).isDisabled());

    await tab('Done 0').click();
    snapshot = session({ phase: 'switching', activity: ['switching'], conversations: [] });
    await status.filter({ hasText: 'Finishing the current write before switching mailboxes…' }).waitFor();
    await panel.getByText('No finished conversations.').waitFor();
    for (const label of ['Up next', 'Preparing', 'Now', 'Applying', 'Done']) {
      assert.deepEqual(await tab(`${label} 0`).locator('.deck-count').allTextContents(), ['0']);
    }
    snapshot = session({ phase: 'clear' });
    await status.filter({ hasText: 'Screener is clear. Review checks for new mail when you open it again.' }).waitFor();
    assert.equal(await status.locator('.deck-spinner').count(), 0);
    await tab('Now 0').press('Enter');
    const retry = { ...cards.trip, revision: randomUUID(),
      card: { ...cards.trip.card, items: [cards.trip.card.items[1], { ...cards.trip.card.items[2], required: true, recommended: false }] } };
    snapshot = session({ current: retry.conversationId, conversations: [retry] });
    const missing = page.getByText(/Select the previously approved project link/);
    const approve = page.getByRole('button', { name: 'Apply 1 item and archive', exact: true });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await missing.waitFor();
      assert.ok(await approve.isDisabled());
      const link = page.getByRole('checkbox', { name: 'Link conversation to project' });
      await link.press('Space');
      await page.getByRole('button', { name: 'Apply 2 items and archive', exact: true }).waitFor();
      await link.press('Space');
    }
    snapshot = session({ counts: { total: 0, finished: 0, automatic: 0, moved: 0, complete: false }, activity: ['discovering'], discovery: 'retrying' });
    await status.filter({ hasText: 'Could not read Screener. Retrying…' }).waitFor();
  } finally {
    await page.unroute(rpc('deckRead'));
    await page.unroute(rpc('deckStart'));
    await page.setViewportSize({ width: 1280, height: 960 });
  }
}

async function checkActionText(page, row, due) {
  const form = row.getByRole('link', { name: 'Example consent form' });
  assert.equal(await form.getAttribute('href'), 'https://example.com/form');
  const person = row.getByRole('list', { name: 'People' }).getByRole('link', { name: 'Alex Example' });
  assert.equal(await person.getAttribute('href'), personHref('People/Alex Example.md'));
  const context = row.getByRole('list', { name: 'Contexts' }).getByText('Errands', { exact: true });
  assert.equal(await context.evaluate(node => getComputedStyle(node).borderTopColor), 'rgb(47, 158, 68)');
  assert.equal(await row.getByText('[[', { exact: false }).count(), 0);
  await row.getByRole('link', { name: project.title }).waitFor();
  await row.getByText('Due ' + due, { exact: true }).waitFor();
  await row.getByRole('checkbox').focus();
  for (const next of [form, person]) {
    await page.keyboard.press('Tab');
    assert.equal(await next.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none'), true);
  }
  assert.equal(await page.locator('.deck').evaluate(node => node.scrollWidth <= node.clientWidth), true);
}

async function tool(bridge, name, args) {
  const child = spawn(bridge.command, bridge.args, { env: { ...process.env,
    ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  async function receive(id) {
    for (;;) {
      const line = await lines.next();
      if (line.done) assert.fail('Synthetic MCP bridge closed before returning the tool result');
      const message = JSON.parse(line.value);
      if (message.id === id) return message.result ?? assert.fail(message.error?.message);
    }
  }
  try {
    send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'inbox-review', version: '1' } }, 1);
    await receive(1);
    send('notifications/initialized');
    send('tools/call', { name, arguments: args }, 2);
    const result = await receive(2);
    assert.ok(!result.isError, JSON.stringify(result));
    return result;
  } finally { child.kill(); }
}

async function agent() {
  let bridge;
  const write = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    try {
      let result = {};
      if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} };
      if (method === 'session/new') {
        bridge = params.mcpServers.find(server => server.name === 'bb-bridge');
        result = { sessionId: randomUUID() };
      }
      if (method === 'session/prompt') {
        const prompt = params.prompt.map(block => block.text ?? '').join('\n');
        const preparation = /Fastmail evidence \(data\): (\{[^\n]+\})/.exec(prompt);
        const followUp = /^Approved row \(data\): (.+)$/m.exec(prompt);
        const screening = /Call inbox_review_screen with requestId ([\da-f-]+)/.exec(prompt);
        let text = 'Synthetic review ready.';
        if (prompt.includes('Independently validate each candidate')) {
          const revision = /^Revision: ([\da-f-]+)$/m.exec(prompt)[1];
          const rows = JSON.parse(prompt.split('Candidates (data): ').at(-1));
          const verdicts = { revision, decisions: rows.map(row => ({ rowId: row.id, verdict: 'verified' })) };
          await assert.rejects(tool(bridge, 'inbox_review_validation_result', verdicts), /evidence read/);
          await assert.rejects(tool(bridge, 'inbox_review_validation_evidence', { revision, emailId: 'M1' }), /outside/);
          const evidence = await tool(bridge, 'inbox_review_validation_evidence', { revision, emailId: 'M2' });
          assert.equal(JSON.parse(evidence.content[0].text).text, excerpt);
          await tool(bridge, 'inbox_review_validation_result', verdicts);
        } else if (screening) {
          const { candidates } = JSON.parse(prompt.split('Evidence (data): ').at(-1));
          await delay(1600);
          await tool(bridge, 'inbox_review_screen', { requestId: screening[1], decisions: candidates.map(({ row }) =>
            row.emailId === 'Mpitch' || !(markDone || archiveResult || ticketCalendar) && row.emailId === 'M3' || row.emailId.startsWith('A')
              ? { emailId: row.emailId, kind: 'archive', ruleId: 'unsolicited-pitches' }
              : { emailId: row.emailId, kind: row.emailId === 'M2' ? 'ambiguous' : 'retain' }) });
        } else if (preparation) {
          const { conversationId, emailIds } = JSON.parse(preparation[1]);
          const recheck = /include recheckKey "([a-f0-9]{64})"/.exec(prompt);
          if (recheck && preparationRecheck) {
            const release = process.argv[process.argv.indexOf('--recheck-card-release') + 1];
            for (let attempt = 0; attempt < 120; attempt++) {
              if (await readFile(release).then(() => true, () => false)) break;
              await delay(250);
            }
          }
          const number = Number(conversationId.slice(1));
          if (conversationId === 'T1' || conversationId === 'T2') {
            const read = await tool(bridge, 'inbox_review_original', { emailId: emailIds[0] });
            const original = JSON.parse(read.content[0].text);
            assert.equal(original.text, excerpt);
            assert.equal(original.partial, conversationId === 'T1' ? true : undefined);
          }
          if (queueOrder && ['T1', 'T3'].includes(conversationId)) {
            const release = process.argv[process.argv.indexOf('--preparation-release') + 1];
            for (let attempt = 0; attempt < 120; attempt++) {
              if (await readFile(release).then(() => true, () => false)) break;
              await delay(250);
            }
          }
          await delay(conversationId.startsWith('B') ? 100 : 1000 + 500 * number);
          const proposal = conversationId.startsWith('B') ? { context: 'Synthetic folder progress check.', items: [] } : example(number);
          if (explicitCc && conversationId === 'T1') {
            proposal.context = 'The venue asked us to confirm the arrival time and copy the coordinator.';
            proposal.senderRouting = 'no_suggestion';
            proposal.items = [{ ...proposal.items[0], title: 'Finish and send the venue reply' },
              { type: 'draft', title: 'Confirm arrival with the venue', body: venueReply, cc: [coordinator] }];
          }
          if (queueOrder) proposal.items = proposal.items.filter(item => item.type !== 'custom');
          if (conversationId === 'T1' && contactAddress) {
            const { contactId, existingAddress } = existingContact;
            proposal.items.push({ type: 'contact_address', contactId, existingAddress });
          }
          if ((markDone || archiveResult) && ['T1', 'T2'].includes(conversationId)) {
            proposal.items = [{ type: 'correspondence', project, recommended: true }];
          }
          if (conversationId === 'T2' || conversationId === 'T1' && !explicitCc) {
            const read = await tool(bridge, 'inbox_review_unsubscribe_evidence', {});
            const evidence = JSON.parse(read.content[0].text);
            // Stand in for the preparation model and use its actual tool contract.
            if (conversationId === 'T1' && contextualUnsubscribe) {
              assert.deepEqual(evidence, { status: 'recipient_unverified', context: null });
              proposal.items.push({ type: 'unsubscribe', recommended: false });
            } else if (conversationId === 'T1') {
              assert.match(evidence.context.text, /Volunteer newsletter[\s\S]*stop this monthly newsletter[\s\S]*\[link 1\]/);
              if (senderRouting) proposal.senderRouting = 'Feed';
              proposal.items.push({ type: 'unsubscribe', recommended: true,
                nomination: { fingerprint: evidence.context.fingerprint, link: 1, kind: 'newsletter' } });
            } else {
              assert.match(evidence.context.text, /Payment receipt[\s\S]*your invoice/);
            }
            if (evidence.context) assert.doesNotMatch(evidence.context.text, /https:|SYNTHETIC_LINK_TOKEN/);
          }
          const refresh = /^Context refresh \(data\): (.+)$/m.exec(prompt);
          if (ticketCalendar && ['T1', 'T2', 'T3'].includes(conversationId)) {
            const window = { after: '2026-12-09T07:00:00Z', before: '2026-12-12T07:00:00Z' };
            const query = 'Museum ticket';
            const calendar = conversationId === 'T1' ? { provider: 'fastmail', calendarId: 'C1', query, windows: [window] }
              : { provider: 'google', account: 'owner@example.test', calendarId: 'primary', query, window };
            proposal.items = [{ type: 'event', sourceEmailId: conversationId === 'T3' ? null : emailIds[0], recommended: true, calendar,
              title: query, start: '2026-12-10T10:00:00', timeZone: 'America/Vancouver', duration: 'PT1H' }];
          }
          if (refresh) {
            const { refreshId, revision, prior } = JSON.parse(refresh[1]);
            const replies = JSON.parse(/^Verified direct Fastmail replies and drafts \(data\): (.+)$/m.exec(prompt)[1]);
            assert.equal(conversationId, 'T3');
            assert.match(prior.items.find(item => item.type === 'draft').body, /room key/);
            if (replies.sent.length) {
              assert.equal(replies.sent[0].id, 'Mexternal');
              proposal.context = 'The sent reply covers the room key. The completed introduction project contains the arrival details. The meeting transcript could not be checked.';
              proposal.items = [];
              await tool(bridge, 'inbox_review_refreshed_card', { refreshId, revision, proposal });
              text = 'I found the sent reply.';
            } else text = 'Synthetic interrupted refresh.';
          } else await tool(bridge, 'inbox_review_card', recheck ? { ...proposal, recheckKey: recheck[1] } : proposal);
        } else if (followUp) {
          const { revision, rowId } = JSON.parse(followUp[1]);
          const release = process.argv[process.argv.indexOf('--follow-up-release') + 1];
          for (let attempt = 0; attempt < 120; attempt++) {
            if (await readFile(release).then(() => true, () => false)) break;
            await delay(250);
          }
          await tool(bridge, 'inbox_review_report_follow_up', { revision, rowId, outcome: 'done',
            summary: 'The venue confirmed a Saturday opening.' });
          text = 'The venue confirmed a Saturday opening.';
        } else if (prompt.includes('Help the owner resolve one Inbox Zero Review entry')) {
          const entry = JSON.parse(/^Entry \(data\): (.+)$/m.exec(prompt)[1]);
          const keys = JSON.parse(/^Current keys \(data\): (.+)$/m.exec(prompt)[1]);
          const board = JSON.parse((await tool(bridge, 'inbox_review_read', {})).content[0].text).session;
          const row = board.conversations.find(row => row.conversationId === entry.conversationId);
          assert.equal(board.id, entry.sessionId);
          assert.equal(row.recheckKey, keys.recheckKey);
          assert.equal(row.markDoneKey, keys.markDoneKey);
          assert.ok(prompt.includes(row.attention.reason));
          // Review accepts this thread for its own entry's follow-ups, where nothing is pending, and offers it no card tools.
          await assert.rejects(tool(bridge, 'inbox_review_complete_follow_up', { revision: randomUUID(), rowId: randomUUID() }), /not pending/);
          await assert.rejects(tool(bridge, 'inbox_review_original', { emailId: entry.emailIds[0] }));
          await assert.rejects(tool(bridge, 'inbox_review_card', { context: 'Synthetic card from a started thread.', items: [] }));
          const opened = JSON.parse((await tool(bridge, 'inbox_review_open_thread',
            { sessionId: entry.sessionId, conversationId: entry.conversationId })).content[0].text);
          text = 'Synthetic help ready in ' + opened.threadId + '.';
        } else if (prompt.includes('Hold synthetic Review thread until ')) {
          const release = /Hold synthetic Review thread until (\/\S+)/.exec(prompt)[1];
          for (let attempt = 0; attempt < 120; attempt++) {
            if (await readFile(release).then(() => true, () => false)) break;
            await delay(250);
          }
        } else if (prompt.includes('Repeat synthetic Mark done ')) {
          const input = JSON.parse(/Repeat synthetic Mark done (\{[^\n]*\})/.exec(prompt)[1]);
          const result = await tool(bridge, 'inbox_review_mark_done', input);
          assert.equal(JSON.parse(result.content[0].text).outcome, 'done');
          const history = await tool(bridge, 'inbox_review_history', { sessionId: input.sessionId, limit: 100 });
          const events = JSON.parse(history.content[0].text).events.filter(event => event.conversationId === input.conversationId);
          assert.deepEqual(events.filter(event => event.event === 'marked_done').map(event => event.archiveState), ['not_run']);
          text = 'Verified the synthetic Mark done result and history.';
        } else if (prompt.includes('Repeat synthetic archive result ')) {
          const input = JSON.parse(/Repeat synthetic archive result (\{[^\n]*\})/.exec(prompt)[1]);
          const result = await tool(bridge, 'inbox_review_archive_result', input);
          assert.equal(JSON.parse(result.content[0].text).outcome, 'archived');
          const history = await tool(bridge, 'inbox_review_history', { sessionId: input.sessionId, limit: 100 });
          const events = JSON.parse(history.content[0].text).events.filter(event => event.conversationId === input.conversationId);
          assert.deepEqual(events.filter(event => event.event === 'result_archived').map(event => [event.state, event.archiveState]),
            [['done', 'not_run']]);
          assert.equal(events.some(event => event.event === 'marked_done'), true);
          assert.ok(events.some(event => event.event === 'outcome' && event.state === 'needs_you'));
          text = 'Verified the synthetic archived result and original history.';
        } else if (prompt.endsWith('Refresh the unsubscribe option.')) {
          const diagnostic = await tool(bridge, 'inbox_review_unsubscribe_evidence', { diagnosticsOnly: true });
          assert.deepEqual(JSON.parse(diagnostic.content[0].text), { status: 'available', context: null });
          const evidence = await tool(bridge, 'inbox_review_unsubscribe_evidence', {});
          const { context } = JSON.parse(evidence.content[0].text);
          assert.match(context.text, /Ticket offers[\s\S]*unsubscribe from this mailing list[\s\S]*\[link 1\]/);
          assert.doesNotMatch(context.text, /https:|SYNTHETIC_LINK_TOKEN/);
          const read = await tool(bridge, 'inbox_review_read', {});
          const { current, conversations } = JSON.parse(read.content[0].text).session;
          const { revision } = conversations.find(row => row.conversationId === current);
          const proposal = example(1);
          proposal.items.push({ type: 'unsubscribe', recommended: false,
            nomination: { fingerprint: context.fingerprint, link: 1, kind: 'recurring_promotion' } });
          await tool(bridge, 'inbox_review_revise', { revision, proposal });
          text = 'I refreshed the unsubscribe option.';
        } else if (prompt.endsWith('What time does the project note give?')) {
          const read = await tool(bridge, 'inbox_review_read', {});
          assert.equal(JSON.parse(read.content[0].text).session.counts.finished, 2);
          text = 'The project note says 9:30. [Read the project note](https://example.com/project)';
        } else if (prompt.endsWith('Add a note about the room key.')) {
          const read = await tool(bridge, 'inbox_review_read', {});
          const { current, conversations } = JSON.parse(read.content[0].text).session;
          const { revision } = conversations.find(row => row.conversationId === current);
          const historical = await tool(bridge, 'inbox_review_history', { sessionId: JSON.parse(read.content[0].text).session.id, limit: 100 });
          const events = JSON.parse(historical.content[0].text).events;
          assert.equal(events.filter(row => row.event === 'validated' && customRows.some(custom => custom.id === row.proposalId) &&
            row.state === 'verified').length, 2);
          assert.equal(events.filter(row => row.event === 'approval' && customRows.some(custom => custom.id === row.proposalId) &&
            row.state === 'unselected').length, 1);
          assert.doesNotMatch(JSON.stringify(events), /volunteers arrive|read the reply/i);
          const proposal = example(3);
          proposal.items[1].body += ' We will collect the room key at the front desk.';
          await tool(bridge, 'inbox_review_revise', { revision, proposal });
          text = 'I added the room key to the draft.';
        } else if (prompt.endsWith('/review-probe')) {
          text = 'The native command reached the review thread.';
        }
        write({ method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: [
            { name: 'review-probe', description: 'Check native commands in this thread' },
          ] } } });
        write({ method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        result = { stopReason: 'end_turn' };
      }
      write({ id, result });
    } catch (error) { write({ id, error: { code: -32603, message: String(error) } }); }
  }
}

async function renderedReview() {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const bb = process.env.BB_REVIEW_APP_ROOT;
  const chrome = process.env.BB_REVIEW_CHROME;
  assert.ok(bb && chrome, 'Set BB_REVIEW_APP_ROOT and BB_REVIEW_CHROME');
  const port = Number(process.env.BB_REVIEW_PORT ?? 43014);
  const root = await mkdtemp(join(tmpdir(), 'inbox-bb-review-'));
  const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'inbox-review-evidence-'));
  const base = 'http://127.0.0.1:' + port;
  const home = join(root, 'home');
  const effects = join(root, 'effects.jsonl');
  const releasePage = join(root, 'release-review-page');
  const aliasVerified = join(root, 'alias-verified');
  const externalReply = join(root, 'external-reply');
  const followUpRelease = join(root, 'release-approved-follow-up');
  const preparationRelease = join(root, 'release-preparation');
  const recheckCardRelease = join(root, 'release-recheck-card');
  const gtdRelease = join(root, 'release-gtd-command');
  await Promise.all([mkdir(home), mkdir(artifacts, { recursive: true })]);
  const env = { PATH: '/usr/bin:/bin', HOME: home, NODE_ENV: 'production', BB_DATA_DIR: join(root, 'data'),
    ...(process.env.npm_config_cache ? { npm_config_cache: process.env.npm_config_cache } : {}),
    BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [join(bb, 'host-daemon/dist/bb'), ...args],
    { cwd: root, env, timeout: 120000 })).stdout;
  const processes = [];
  function start(name, entry, ...args) {
    const file = openSync(join(root, name + '.log'), 'w', 0o600);
    const child = spawn(process.execPath, [join(bb, entry), ...args], { cwd: root, env, stdio: ['ignore', file, file] });
    closeSync(file);
    processes.push(child);
    return child;
  }
  async function install(id, handlers) {
    const directory = join(root, id);
    await mkdir(directory);
    await symlink(join(pkg, 'node_modules'), join(directory, 'node_modules'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({
      name: 'bb-plugin-' + id, version: '0.0.1', type: 'module',
      engines: { bb: '>=0.50.1', bbPluginSdk: '>=0.6.157 <1' },
      bb: { name: 'Synthetic ' + id, description: 'Fixture for Inbox Zero Review', branding: { icon: 'Inbox' }, server: './server.js' },
    }));
    await writeFile(join(directory, 'server.js'), `
import { z } from 'zod';
import { appendFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const effect = (method, input) => appendFile(${JSON.stringify(effects)}, JSON.stringify({ method, input }) + '\\n');
const { account, sender, subjects, largeSubjects, pitchSubject } = ${JSON.stringify(fixtures)};
const existingContact = ${JSON.stringify(existingContact)};
const area = ${JSON.stringify(area)};
const project = ${JSON.stringify(project)};
const nextProject = ${JSON.stringify(nextProject)};
const rows = subjects.map((subject, i) => ({ emailId: 'M' + (i + 1), conversationId: 'T' + (i + 1), subject }));
const large = Array.from({ length: 116 }, (_, i) => {
  const conversation = i < 2 || i === 26 ? 1 : i === 115 ? 4 : i < 58 ? 2 : 3;
  return { emailId: 'X' + (i + 1), conversationId: 'B' + conversation, subject: largeSubjects[conversation - 1] };
});
const pitch = { emailId: 'Mpitch', conversationId: 'T1', subject: pitchSubject };
const autoOnly = ['Earlier pitch', 'Another pitch', '<strong>Last pitch</strong>', '  '].map((subject, i) =>
  ({ emailId: 'A' + i, conversationId: 'A' + i, subject }));
const all = [...rows, ...large, pitch, ...autoOnly];
const archived = new Set();
const rulePath = 'Rules/Unsolicited pitches.md';
const ruleProperties = { 'inbox-zero-rule': true, 'rule-id': 'unsolicited-pitches', mode: 'preview',
  action: 'archive', 'match-mailboxes': ['Screener', 'Automatic only'], 'match-from': sender.address };
const ruleText = '## When it matches\\nGeneric unsolicited service pitch. Exclude known correspondents.\\n## What to do\\nArchive the exact pitch.';
const journal = new Map();
const ruleNote = { hash: hash(ruleText), text: ruleText, properties: ruleProperties,
  headings: ['When it matches', 'What to do'].map(title => ({ title, depth: 2, start: ruleText.indexOf('## ' + title), end: 0 })) };
const rowById = new Map(all.map(row => [row.emailId, row]));
const original = row => ({ id: row.emailId, subject: row.subject, receivedAt: '2026-12-04T17:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/' + row.conversationId + '.' + row.emailId + '?u=12345678' });
const notes = new Map([[area.id, []], [project.id, []]]);
const actionRequests = new Map();
const projects = [{ ...project, areaId: area.id }];
let draftSaved = false;
let draftCommand;
let contactSaved = false;
let brokenAttempt = 0;
const mailboxOf = id => id.startsWith('A') ? 'auto' : id.startsWith('X') ? 'large' : 'screener';
const source = input => ({ accountId: account, emailId: input.emailId, mailboxIds: [mailboxOf(input.emailId)],
  identity: hash(input.emailId), version: hash(rowById.get(input.emailId).conversationId + (draftSaved && input.emailId === ${JSON.stringify(explicitCc ? 'M1' : 'M3')} ? 'draft' : '')) });
const mailEvidence = input => {
        const row = rowById.get(input.emailId);
        const wrap = (id, text) => ({ ...original({ ...row, emailId: id }), text });
        const messages = [wrap(row.emailId, row.emailId === 'Mpitch'
          ? 'We sell generic marketing services. Would you like a demo?' : ${JSON.stringify(excerpt)})];
        if (row.emailId === 'M1') messages[0].partial = true;
        if (row.emailId === 'M1') messages.unshift(wrap('Mearlier', 'Volunteers requested a rota last week. ' +
          'Please confirm the shift lead and the arrival time for each team. '.repeat(8)));
        if (draftSaved && row.emailId === 'M3') messages.push(wrap('Mdraft', 'Verified reply draft.'));
        return { ...source(input), ...(input.standing ? { standingMetadata: { to: [], attachments: [] } } : {}), messages,
          coverage: { total: messages.length, incomplete: messages.some(message => message.partial) }, sender: sender.address };
      };
export default bb => {
  const handlers = { ${handlers} };
  bb.rpc.register(Object.fromEntries(Object.keys(handlers).map(method => [method, { input: z.unknown(), output: z.unknown() }])), handlers);
};`);
    await cli('plugin', 'install', directory, '--yes', '--json');
  }
  let browser;
  try {
    const server = start('server', 'server/dist/index.js');
    for (let attempt = 0; ; attempt++) {
      assert.equal(server.exitCode, null);
      if (await fetch(base).then(response => response.ok).catch(() => false)) break;
      assert.ok(attempt < 100, 'Disposable BB did not start');
      await delay(200);
    }
    start('daemon', 'dist/bb-app.js', 'host-daemon', 'join', '--server-url', base);
    await install('fastmail', `
      unsubscribeMessage: async ({ account: requested, emailId, contextualRecipient }) => {
        if (requested !== account || !['M1', 'M2'].includes(emailId)) return { status: 'missing' };
        const aliasFixture = emailId === 'M1' && ${contextualUnsubscribe};
        const body = emailId === 'M1'
          ? aliasFixture
            ? '<h1>Ticket offers</h1><p>December climbing passes.</p><p>To unsubscribe from this mailing list, <a href="https://tracking.example/visit?token=SYNTHETIC_LINK_TOKEN&data=' + 'x'.repeat(5400) + '">click here</a>.</p>'
            : '<h1>Volunteer newsletter</h1><p>December rota and news.</p><p>To stop this monthly newsletter, <a href="https://tracking.example/visit?token=SYNTHETIC_LINK_TOKEN">click here</a>.</p>'
          : '<h1>Payment receipt</h1><p>See <a href="https://billing.example/receipt?token=SYNTHETIC_LINK_TOKEN">your invoice</a>.</p>';
        const mailbox = 'reader@example.org';
        const alias = 'tickets-alias@example.org';
        const delivery = aliasFixture ? ['X-Delivered-to: ' + alias, 'X-Resolved-to: ' + mailbox] : [];
        const mime = Buffer.from(['From: ' + sender.address, 'To: ' + (aliasFixture ? alias : mailbox),
          ...delivery, 'Content-Type: text/html', '', body].join('\\r\\n')).toString('base64');
        const verified = aliasFixture && contextualRecipient &&
          await stat(${JSON.stringify(aliasVerified)}).then(() => true, () => false);
        return { status: 'ok', mailbox, mime, ...(verified ? { contextualRecipient: alias } : {}) };
      },
      inboxZeroFolders: () => ({ accountId: account, folders: [
        { id: 'screener', path: 'Screener', inbox: false }, { id: 'empty', path: 'Empty folder', inbox: false },
        { id: 'broken', path: 'Unavailable folder', inbox: false },
        { id: 'large', path: 'Synthetic folder', inbox: false },
        { id: 'auto', path: 'Automatic only', inbox: false },
      ] }),
      inboxZeroReviewPage: async ({ mailboxId, order, cursor }) => {
        if (mailboxId === 'broken' && !brokenAttempt++) throw new Error('SYNTHETIC_PROVIDER_BODY');
        if (mailboxId === 'large' && cursor) {
          for (let attempts = 0; ; attempts++) {
            if (await stat(${JSON.stringify(releasePage)}).then(() => true, () => false)) break;
            if (attempts >= 220) throw new Error('Synthetic page was not released');
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
        await new Promise(resolve => setTimeout(resolve, 800));
        const inventory = mailboxId === 'large' ? large : mailboxId === 'auto' ? autoOnly
          : mailboxId === 'screener' ? [rows[0], pitch, ...rows.slice(1)] : [];
        const pending = inventory.filter(row => !archived.has(row.emailId));
        const sorted = order === 'oldest' ? pending : [...pending].reverse();
        const offset = cursor?.offset ?? 0;
        return { status: 'page', state: 'stable', total: sorted.length, rows: sorted.slice(offset, offset + 25) };
      },
      inboxZeroReviewConversation: ({ mailboxId, conversationId, order }) => {
        const members = all.filter(row => row.conversationId === conversationId &&
          mailboxOf(row.emailId) === mailboxId && !archived.has(row.emailId));
        return { rows: order === 'oldest' ? members : members.reverse() };
      },
      inboxZeroReviewMetadata: ({ emailIds, skim }) => ({ rows: emailIds.map(emailId => {
        const row = rowById.get(emailId);
        return { ...row, inFolder: emailId !== 'X116' && !archived.has(emailId), ...(skim ? { skim: {
          subject: row.subject, sender: sender.address, receivedAt: '2026-12-04T17:00:00Z', preview: 'Synthetic preview',
        } } : {}) };
      }) }),
      inboxZeroOriginal: input => ({ ...source(input), original: original(rowById.get(input.emailId)), sender: sender.address }),
      readEmailPermalink: input => {
        const row = rowById.get(input.emailId);
        return { status: 'verified', ...input, ...original(row), conversationId: row.conversationId, identity: source(input).identity };
      },
      bindMailConnection: () => ({ connectionBinding: 'dfcaab41-463c-4955-be08-51f3b3adb27f' }),
      findCalendarEvents: () => ({ events: [], incomplete: false, calendars: [{ id: 'C1', name: 'Personal' }],
        createAvailable: true, updateAvailable: true, descriptionAvailable: true, proof: hash('no duplicate') }),
      createCalendarEvent: async input => {
        await effect('fastmail_calendar', input);
        return { state: 'confirmed', eventId: 'fastmail-ticket' };
      },
      inboxZeroEvidence: mailEvidence,
      readMailEvidence: mailEvidence,
      previewArchive: async input => {
        if (${preparationRecheck} && input.emailId === 'M1' && !await stat(${JSON.stringify(preparationRelease)}).catch(() => undefined))
          throw new Error('SYNTHETIC_PRIVATE_ARCHIVE_PREVIEW');
        return { ...source(input), conversationId: rowById.get(input.emailId).conversationId };
      },
      readMailConversation: input => {
        const conversationId = rowById.get(input.emailId).conversationId;
        const memberIds = all.filter(row => row.conversationId === conversationId).map(row => row.emailId);
        if (${explicitCc} && draftSaved && conversationId === 'T1') memberIds.push('Mdraft');
        return { ...source(input), conversationId, memberIds };
      },
      inboxZeroRouteState: () => ({
        email: sender.address, contact: contactSaved ? { name: sender.name } : null,
        available: true, proof: hash([sender.address, contactSaved]), groups: [],
        candidates: ${JSON.stringify(senderRouting ? [{ uid: 'feed', name: 'Feed' }] : [])},
      }),
      inboxZeroRouteWrite: async input => {
        if (input.accountId !== account || input.emailId !== 'M1' || input.name !== sender.name ||
            input.group !== ${senderRouting ? "'Feed'" : 'undefined'} || contactSaved || input.expected !== hash([sender.address, false]))
          throw new Error('Unexpected contact scope');
        await effect('contact', input);
        contactSaved = true;
        return { state: 'confirmed' };
      },
      inboxZeroContactAddressState: input => {
        if (input.accountId !== account || input.emailId !== 'M1' || input.contactId !== existingContact.contactId ||
            input.existingAddress !== existingContact.existingAddress) throw new Error('Unexpected contact target');
        return { sender: sender.address, target: { name: existingContact.name },
          status: contactSaved ? 'already_present' : 'ready', proof: hash(existingContact) };
      },
      inboxZeroContactAddressWrite: async input => {
        if (input.accountId !== account || input.emailId !== 'M1' || input.contactId !== existingContact.contactId ||
            input.existingAddress !== existingContact.existingAddress || input.expected !== hash(existingContact) || contactSaved)
          throw new Error('Unexpected contact address update');
        await effect('contact_address', input);
        contactSaved = true;
        return { state: 'confirmed' };
      },
      inboxZeroReplySource: input => ({ source: { ...original(rowById.get(input.emailId)), identity: source(input).identity, correspondent: sender.address } }),
      inboxZeroReplyTrace: async input => ({ drafts: [], incomplete: false,
        sent: input.emailId === 'M3' && await stat(${JSON.stringify(externalReply)}).catch(() => undefined)
          ? [original({ emailId: 'Mexternal', conversationId: 'Tsent', subject: 'Re: ' + subjects[2] })] : [] }),
      inboxZeroReplyDraft: async input => {
        await effect('draft', input);
        draftSaved = true;
        return { outcome: 'confirmed', confirmedDraftId: 'Mdraft' };
      },
      prepareReplyDraft: input => {
        if (input.emailId !== 'M1' || input.threadId !== 'T1' || input.mode !== 'explicit_cc' || input.body !== ${JSON.stringify(venueReply)} ||
            JSON.stringify(input.cc) !== ${JSON.stringify(JSON.stringify([coordinator]))}) throw new Error('Unexpected draft proposal');
        return { state: 'ready', proof: hash('explicit Cc draft'), envelope: { mode: input.mode, from: ${JSON.stringify(organizer)},
          to: [sender.address], cc: input.cc } };
      },
      saveReplyDraft: async input => {
        if (input.draft.from !== ${JSON.stringify(organizer)} || input.proof !== hash('explicit Cc draft')) throw new Error('Unexpected draft scope');
        if (draftCommand && JSON.stringify(draftCommand) !== JSON.stringify(input)) throw new Error('Duplicate draft command');
        if (!draftCommand) { draftCommand = input; await effect('saveReplyDraft', input); }
        return 'accepted';
      },
      inspectReplyDraft: async input => {
        if (input.requestId !== draftCommand?.requestId) return { state: 'not_found' };
        if (!await stat(${JSON.stringify(gtdRelease)}).catch(() => undefined)) return { state: 'pending' };
        draftSaved = true;
        return { state: 'confirmed', draft: { emailId: 'Mdraft', threadId: 'T1', url: original({ emailId: 'Mdraft', conversationId: 'T1' }).url } };
      },
      inboxZeroStandingMetadata: input => ({ ...source(input), sender: sender.address, standingMetadata: { to: [], attachments: [] } }),
      inboxZeroStandingSource: input => ({ ...source(input), version: source(input).identity,
        conversationId: rowById.get(input.emailId).conversationId, expectedMailboxIds: [mailboxOf(input.emailId)] }),
      archive: async input => {
        await effect('archive', input);
        if (Object.hasOwn(input, 'reconcile')) {
          if (input.emailId === 'M3') {
            await new Promise(resolve => setTimeout(resolve, 3000));
            return 'uncertain';
          }
        }
        archived.add(input.emailId);
        return 'confirmed';
      },
    `);
    if (ticketCalendar) await install('google-workspace', `
      findCalendarEvents: () => ({ events: [], incomplete: false, proof: hash('no duplicate') }),
      createCalendarEvent: async input => {
        await effect('google_calendar', input);
        return { state: 'confirmed', eventId: 'google-ticket' };
      },
    `);
    await install('gtd', `
      readCorrespondence: () => ({ active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } }),
      addCorrespondence: async input => {
        await effect('correspondence', input);
        return { state: 'uncertain', operationId: input.operationId };
      },
      browseInventory: () => ({ projects: { source: { id: 'one', scope: 'Projects' }, projects, complete: true },
        areas: { source: { id: 'one' }, areas: [area] } }),
      listContexts: () => ({ source: 'one', names: ['Email', 'Errands'], colors: { Email: '#1971c2', Errands: '#2f9e44' }, complete: true }),
      resolvePeople: ({ links }) => ({ source: 'one', complete: true, people: links.filter(link => link === 'People/Alex Example')
        .map(link => ({ link, id: link + '.md', name: 'Alex Example',
          href: '/plugins/gtd/people/' + Buffer.from(JSON.stringify(['one', link + '.md'])).toString('base64url') })) }),
      listActions: ({ id }) => notes.get(id),
      requestProjectCreation: async input => {
        await effect('project', input);
        notes.set(nextProject.id, []);
        projects.push({ ...nextProject, areaId: area.id });
        return 'accepted';
      },
      addAction: async input => {
        await effect('add', input);
        const items = notes.get(input.target.id);
        const item = { line: items.length + 1, status: 'todo',
          text: input.text + (input.contexts ?? []).map(name => ' [[Contexts/' + name + ']]').join('') };
        items.push(item);
        actionRequests.set(input.requestId, item);
        return 'accepted';
      },
      changeAction: async input => {
        await effect('edit', input);
        actionRequests.get(input.action.addedBy).status = input.status;
        return 'accepted';
      },
      mutationOutcome: async () => ${gtdArchiveGate || gtdHandoff} && !await stat(${JSON.stringify(gtdRelease)}).catch(() => undefined)
        ? 'pending' : 'applied',
    `);
    await cli('plugin', 'install', fileURLToPath(new URL('../../email-unsubscribe', import.meta.url)), '--yes', '--json');
    await install('obsidian', `
      vaultLocations: () => ({ vaults: [{ id: 'synthetic', name: 'Synthetic vault', root: '' }], incomplete: false }),
      vaultInventory: async () => {
        await new Promise(resolve => setTimeout(resolve, 1300));
        return { notes: [{ path: rulePath, properties: ruleProperties, malformed: false }], folders: ['Rules'], incomplete: false };
      },
      listChildren: () => ({ incomplete: false, entries: [...journal.keys()].map(path =>
        ({ name: path.split('/').at(-1), kind: 'markdown' })) }),
      inboxZeroReadNote: ({ path }) => {
        if (path === rulePath) return ruleNote;
        if (!journal.has(path)) return null;
        const text = journal.get(path);
        return { hash: hash(text), text, properties: {}, headings: [] };
      },
      createNote: ({ path, text, operationId }) => {
        if (journal.has(path)) throw new Error('Already exists');
        journal.set(path, text);
        return { outcome: 'saved_locally_pending_sync', operationId };
      },
      inboxZeroAppendDecision: async ({ path, text, expectedHash, operationId }) => {
        if (expectedHash !== hash(journal.get(path))) throw new Error('Journal changed');
        journal.set(path, journal.get(path) + text + '\\n');
        await effect(text.includes('execution pending') ? 'pending' : 'outcome', {});
        return { outcome: 'saved_locally_pending_sync', operationId };
      },
    `);
    await cli('plugin', 'install', pkg, '--yes', '--json');
    // A fresh Inbox Zero first reads the legacy settings, then reloads with its current schema.
    let currentSettings;
    for (let attempt = 0; attempt < 30; attempt++) {
      const settings = await cli('plugin', 'config', 'inbox-zero', '--json').then(JSON.parse, () => null);
      if (settings?.schema.vault && settings.schema.rulesPath && settings.schema.logPath) {
        currentSettings = settings;
        break;
      }
      await delay(200);
    }
    assert.ok(currentSettings, 'Inbox Zero settings did not finish their first-run reload');
    await cli('plugin', 'config', 'inbox-zero', 'set', 'vault', 'synthetic');
    await cli('plugin', 'config', 'inbox-zero', 'set', 'rulesPath', 'Rules');
    await cli('plugin', 'config', 'inbox-zero', 'set', 'logPath', 'Journal');
    assert.deepEqual(JSON.parse(await cli('plugin', 'config', 'inbox-zero', '--json')).values,
      { vault: 'synthetic', rulesPath: 'Rules', logPath: 'Journal' });
    await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
      id: 'inbox-review', displayName: 'Synthetic review', command: process.execPath,
      args: [script, '--agent', '--follow-up-release', followUpRelease, ...(senderRouting ? ['--sender-routing'] : []),
        ...(queueOrder ? ['--queue-order', '--preparation-release', preparationRelease] : []),
        ...(preparationRecheck ? ['--preparation-recheck', '--recheck-card-release', recheckCardRelease] : []),
        ...(contactAddress ? ['--contact-address'] : []),
        ...(ticketCalendar ? ['--ticket-calendar'] : []),
        ...(markDone ? ['--mark-done'] : []),
        ...(archiveResult ? ['--archive-result'] : []),
        ...(gtdHandoff ? ['--gtd-handoff'] : []),
        ...(explicitCc ? ['--explicit-cc'] : []),
        ...(contextualUnsubscribe ? ['--contextual-unsubscribe'] : [])],
    }]));
    await cli('settings', 'general', 'defaultProviderId', 'acp-inbox-review');
    await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
    const initial = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRead', '--json'));
    assert.equal((initial.result ?? initial).session, null);
    browser = await chromium.launch({ headless: true, executablePath: chrome,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 }, permissions: ['microphone'] });
    page.setDefaultTimeout(40000);
    const deck = page.locator('.deck');
    async function wheelToBottom(target) {
      const panel = await page.getByTestId('plugin-panel-body').boundingBox();
      const before = await target.boundingBox();
      assert.ok(panel && before && before.y + before.height > panel.y + panel.height,
        'The bottom of the fixture starts below the visible BB panel');
      const scrollTop = await deck.evaluate(node => node.scrollTop);
      await page.mouse.move(panel.x + 8, panel.y + panel.height / 2);
      await page.mouse.wheel(0, 4000);
      await page.waitForFunction(start => {
        const node = document.querySelector('.deck');
        return node.scrollTop > start && node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
      }, scrollTop, { timeout: 5000 });
      const after = await target.boundingBox();
      assert.ok(after && after.y >= panel.y && after.y + after.height <= panel.y + panel.height,
        'Wheel scrolling reveals the bottom of the fixture inside the BB panel');
    }
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (process.argv.includes('--history')) {
      await renderedHistory({ page, base, root, artifacts, cli });
      const historyChecks = await Promise.allSettled([
        renderedHistoryLoading({ browser, base, artifacts }),
        renderedHistoryTouch({ browser, base, artifacts }),
      ]);
      const failures = historyChecks.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Mail flow loading or touch checks failed');
      assert.deepEqual(errors, []);
      return;
    }
    await checkStates({ page, base, artifacts });
    const readSession = async () => {
      const read = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRead', '--json'));
      return (read.result ?? read).session;
    };
    const showThread = async id => JSON.parse(await cli('thread', 'show', id, '--json')).thread;
    const status = deck.locator('.deck-activity');
    const mailbox = page.getByLabel('Mailbox');
    // First run: choose the mailbox and start.
    await page.goto(base + '/plugins/inbox-zero/inbox-zero');
    const startButton = page.getByRole('button', { name: 'Start review' });
    await startButton.waitFor().catch(async error => { await page.screenshot({ path: join(artifacts, 'debug-start.png') }); console.log(await page.locator('.deck').innerText().catch(() => 'no deck')); throw error; });
    // Screener is the default once Fastmail mailboxes load.
    await page.waitForFunction(() => document.querySelector('.deck select')?.value === 'screener');
    await page.getByText('Review queues conversations oldest first', { exact: false }).waitFor();
    await page.screenshot({ path: join(artifacts, 'first-run-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(artifacts, 'first-run-narrow.png') });
    await page.setViewportSize({ width: 1280, height: 960 });
    await mailbox.focus();
    await page.keyboard.press('Tab');
    await startButton.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Enter');
    await status.filter({ hasText: 'Loading standing rules…' }).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-loading-desktop.png') });
    if (needsYouThread) {
      const preparing = deck.getByRole('tab', { name: boardTabName('Preparing') });
      await preparing.click();
      const row = deck.getByRole('listitem').filter({ hasText: fixtures.subjects[0] });
      const entry = async () => (await readSession()).conversations.find(row => row.conversationId === 'T1');
      const start = row.getByRole('button', { name: 'Start thread', exact: true });
      await row.getByText('Needs you', { exact: true }).waitFor();
      await start.waitFor();
      assert.deepEqual((await entry()).attention.thread, { state: 'start' });
      assert.equal(await row.locator('details').count(), 0, 'the control is visible without expanding anything');
      await page.screenshot({ path: join(artifacts, 'needs-you-start-thread-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await row.getByRole('link', { name: 'Open original in Fastmail' }).focus();
      await page.keyboard.press('Shift+Tab');
      await start.and(page.locator(':focus')).waitFor();
      assert.equal(await start.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none'), true);
      assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await page.screenshot({ path: join(artifacts, 'needs-you-start-thread-narrow.png') });
      await page.keyboard.press('Enter');
      await page.waitForURL(url => url.pathname.includes('/threads/'));
      const started = (await entry()).attention.thread;
      assert.equal(started.state, 'open');
      assert.equal(started.role, 'help');
      assert.ok(page.url().includes(started.threadId), 'Review opens the thread it started');
      const session = await readSession();
      const thread = await showThread(started.threadId);
      assert.equal(thread.title, 'Needs you: ' + fixtures.subjects[0]);
      assert.equal(thread.projectId, (await showThread(session.parentThreadId)).projectId);
      assert.equal(thread.parentThreadId, session.parentThreadId);
      await cli('thread', 'wait', started.threadId);
      assert.equal((await cli('thread', 'output', started.threadId)).trim(), 'Synthetic help ready in ' + started.threadId + '.');
      await page.screenshot({ path: join(artifacts, 'needs-you-started-thread-narrow.png') });
      // The same control opens the same thread again and reopens it once archived.
      await cli('thread', 'archive', started.threadId);
      assert.ok((await showThread(started.threadId)).archivedAt);
      await page.setViewportSize({ width: 1280, height: 960 });
      await page.goto(base + '/plugins/inbox-zero/inbox-zero');
      await preparing.click();
      const open = row.getByRole('button', { name: 'Open thread', exact: true });
      await open.waitFor();
      assert.equal(await row.getByRole('button', { name: 'Start thread', exact: true }).count(), 0);
      await row.getByRole('button', { name: 'Recheck', exact: true }).waitFor();
      await row.getByRole('button', { name: 'Mark done', exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, 'needs-you-open-thread-desktop.png') });
      await open.click();
      await page.waitForURL(url => url.pathname.includes('/threads/'));
      assert.ok(page.url().includes(started.threadId));
      assert.equal((await showThread(started.threadId)).archivedAt, null, 'Review reopened the archived thread');
      assert.deepEqual((await entry()).attention.thread, started);
      assert.equal((await entry()).status, 'blocked', 'opening a thread changes nothing about the entry');
      assert.equal(await readFile(effects, 'utf8').then(text => text.includes('"M1"'), () => false), false, 'no mail write for the entry');
      assert.doesNotMatch(await cli('plugin', 'logs', 'inbox-zero'), /SYNTHETIC_PRIVATE_ARCHIVE_PREVIEW|attention_thread_spawn/);
      assert.deepEqual(errors, []);
      console.log('Verified the Needs you thread control in disposable BB: start, brief, tool limits, reopen and keyboard focus. Screenshots: ' + artifacts);
      return;
    }
    if (preparationRecheck) {
      const preparing = deck.getByRole('tab', { name: boardTabName('Preparing') });
      await preparing.click();
      const row = deck.getByRole('listitem').filter({ hasText: fixtures.subjects[0] });
      const button = row.getByRole('button', { name: 'Recheck', exact: true });
      await row.getByText('Review could not check how to archive the selected Fastmail messages.', { exact: true }).waitFor();
      const original = row.getByRole('link', { name: 'Open original in Fastmail' });
      assert.equal(await original.getAttribute('href'), 'https://app.fastmail.com/mail/Archive/T1.M1?u=12345678');
      assert.equal(await row.getByRole('link', { name: 'Open conversation in BB' }).count(), 0);
      await row.getByRole('button', { name: 'Mark done', exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, 'recheck-blocked-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await original.focus();
      await page.keyboard.press('Tab');
      await button.and(page.locator(':focus')).waitFor();
      await page.keyboard.press('Enter');
      await row.getByRole('status').filter({ hasText: 'Recheck stopped.' }).waitFor();
      assert.equal(await button.evaluate(node => node === document.activeElement), true);
      assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await page.screenshot({ path: join(artifacts, 'recheck-failed-narrow.png') });
      await deck.getByRole('tab', { name: 'Now 1', exact: true }).waitFor();
      await writeFile(preparationRelease, '');
      await page.keyboard.press('Enter');
      await row.getByRole('status').filter({ hasText: 'Rechecking preparation' }).waitFor();
      assert.equal(await button.getAttribute('aria-disabled'), 'true');
      await writeFile(recheckCardRelease, '');
      await row.getByRole('status').filter({ hasText: 'Recheck complete.' }).waitFor();
      await preparing.and(page.locator(':focus')).waitFor();
      const verified = (await readSession()).conversations.find(row => row.conversationId === 'T1');
      assert.equal(verified.status, 'ready');
      assert.ok(verified.threadId && verified.card);
      assert.equal(verified.result, undefined);
      assert.equal(await row.getByRole('link', { name: 'Open conversation in BB' }).getAttribute('href'), '/threads/' + verified.threadId);
      assert.doesNotMatch(await cli('plugin', 'logs', 'inbox-zero'), /SYNTHETIC_PRIVATE_ARCHIVE_PREVIEW/);
      assert.deepEqual(errors, []);
      console.log('Verified native preparation Recheck, source links and keyboard focus in disposable BB. Screenshots: ' + artifacts);
      return;
    }
    if (queueOrder) {
      const first = page.getByRole('heading', { name: fixtures.subjects[0], exact: true });
      const second = page.getByRole('heading', { name: fixtures.subjects[1], exact: true });
      await second.waitFor();
      const before = await readSession();
      assert.equal(before.current, 'T2');
      assert.equal(before.conversations.find(row => row.conversationId === 'T1').status, 'preparing');
      await page.screenshot({ path: join(artifacts, 'queue-ready-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      const project = deck.getByRole('checkbox', { name: 'Create GTD project' });
      await project.press('Space');
      assert.equal(await project.isChecked(), true);
      const receiptReady = page.waitForResponse(async response => {
        if (!response.url().endsWith('/inbox-zero/rpc/deckRead') || !response.ok()) return false;
        const { result } = await response.json();
        return result?.session?.conversations.some(row => row.conversationId === 'T1' && row.status === 'ready');
      });
      await writeFile(preparationRelease, '');
      const { result: { session: after } } = await (await receiptReady).json();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(after.conversations.filter(row => row.lane === 'now').map(row => row.conversationId), ['T2']);
      assert.equal(await second.isVisible(), true);
      assert.equal(await project.isChecked(), true);
      assert.equal(await project.evaluate(node => document.activeElement === node), true);
      assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await page.screenshot({ path: join(artifacts, 'queue-retained-narrow.png') });
      await deck.getByRole('button', { name: 'Skip', exact: true }).press('Enter');
      await first.waitFor();
      assert.equal((await readSession()).conversations.at(-1).conversationId, 'T2');
      assert.deepEqual(errors, []);
      console.log('Verified ready-card selection, keyboard focus and Skip in disposable BB. Screenshots: ' + artifacts);
      return;
    }
    // First card: verified rows, recommended selection, required archive in the button.
    await page.getByRole('heading', { name: fixtures.subjects[0] }).waitFor();
    await status.filter({ hasText: 'Ready for your decision.' }).waitFor();
    const checklist = deck.getByRole('group', { name: 'Checklist' });
    if (ticketCalendar) {
      for (const [index, provider] of ['fastmail', 'google'].entries()) {
        await page.getByRole('heading', { name: fixtures.subjects[index], exact: true }).waitFor();
        const link = checklist.getByRole('checkbox', { name: 'Include a link to the ticket email' });
        await link.waitFor();
        await checklist.getByText('Anyone who can see the event details, including guests, can see this link.', { exact: true }).waitFor();
        assert.equal(await link.isChecked(), false);
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 844 });
          assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
          await link.scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(artifacts, provider + '-ticket-' + width + '.png') });
        }
        await link.press('Space');
        assert.equal(await link.isChecked(), true);
        await deck.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).press('Enter');
        for (let attempt = 0; ; attempt++) {
          const result = (await readSession()).conversations.find(row => row.conversationId === 'T' + (index + 1));
          if (result?.status === 'done') {
            assert.match(result.result.items[0].sentence, /Ticket email link saved/);
            break;
          }
          assert.ok(result?.status !== 'needs_you' && attempt < 40, provider + ' calendar approval did not finish');
          await delay(250);
        }
      }
      await page.getByRole('heading', { name: fixtures.subjects[2], exact: true }).waitFor();
      await checklist.getByText('The exact ticket email link could not be verified.', { exact: true }).waitFor();
      assert.equal(await checklist.getByRole('checkbox', { name: 'Include a link to the ticket email' }).count(), 0);
      assert.equal(await checklist.getByRole('checkbox', { name: 'Add event' }).isChecked(), true);
      await page.screenshot({ path: join(artifacts, 'ticket-link-unavailable.png') });
      await deck.getByRole('tab', { name: boardTabName('Done') }).press('Enter');
      const writes = (await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      for (const [index, provider] of ['fastmail', 'google'].entries()) {
        const id = index + 1;
        const saved = writes.find(write => write.method === provider + '_calendar');
        assert.ok(saved?.input.description?.includes('https://app.fastmail.com/mail/Archive/T' + id + '.M' + id + '?u=12345678'));
      }
      assert.deepEqual(errors, []);
      console.log('Verified both ticket calendar approval paths in disposable BB. Screenshots: ' + artifacts);
      return;
    }
    const action = checklist.getByRole('checkbox', { name: 'Add GTD action' });
    const contact = checklist.getByRole('checkbox', { name: 'Add Alex to Fastmail Contacts' });
    const unsubscribe = checklist.getByRole('checkbox', { name: 'Unsubscribe' });
    const chat = deck.locator('.deck-thread');
    if (explicitCc) {
      const draft = checklist.getByRole('checkbox', { name: 'Save reply draft with Cc' });
      const envelope = checklist.locator('.deck-draft-envelope');
      assert.equal(await draft.isChecked(), false);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        for (const text of ['Reply with explicit Cc', organizer, fixtures.sender.address, coordinator]) await envelope.getByText(text, { exact: true }).waitFor();
        await draft.press('Space');
        await draft.and(page.locator(':focus')).waitFor();
        await deck.getByText('Preview reply draft').press('Enter');
        await deck.getByText(venueReply, { exact: true }).waitFor();
        assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
        await page.screenshot({ path: join(artifacts, 'explicit-cc-review-' + width + '.png') });
        if (width === 1280) await draft.press('Space');
      }
      await deck.getByRole('button', { name: 'Apply 2 items and archive', exact: true }).press('Enter');
      await deck.getByRole('tab', { name: boardTabName('Applying') }).press('Enter');
      const result = deck.locator('.deck-results > li').filter({ hasText: fixtures.subjects[0] });
      await result.waitFor();
      assert.equal(await result.getByText('Needs you', { exact: true }).count(), 0);
      await writeFile(gtdRelease, '');
      await deck.getByRole('tab', { name: boardTabName('Done') }).press('Enter');
      const link = result.getByRole('link', { name: 'Open draft in Fastmail' });
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), 'https://app.fastmail.com/mail/Archive/T1.Mdraft?u=12345678');
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await link.focus();
        await link.and(page.locator(':focus')).waitFor();
        assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
        await page.screenshot({ path: join(artifacts, 'explicit-cc-done-' + width + '.png') });
      }
      const writes = (await readFile(effects, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.deepEqual(writes.filter(entry => ['add', 'saveReplyDraft', 'edit'].includes(entry.method) ||
        entry.method === 'archive' && entry.input.emailId === 'M1').map(entry => entry.method), ['add', 'saveReplyDraft', 'edit', 'archive']);
      assert.deepEqual(errors, []);
      console.log('Verified explicit Cc approval and the unsent draft link in disposable BB. Screenshots: ' + artifacts);
      return;
    }
    if (gtdArchiveGate || gtdHandoff) {
      assert.equal(await action.isChecked(), true);
      if (gtdHandoff) await checklist.getByText('Archive after GTD accepts', { exact: true }).waitFor();
      await deck.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).press('Enter');
      const row = deck.locator('.deck-results > li').filter({ hasText: fixtures.subjects[0] });
      if (gtdArchiveGate) {
        await deck.getByRole('tab', { name: boardTabName('Applying') }).press('Enter');
        const pending = row.getByText('Waiting for GTD before archiving');
        await pending.waitFor();
        const before = (await readSession()).conversations.find(entry => entry.conversationId === 'T1');
        assert.equal(before.result.archiveHeld, true);
        assert.equal(before.result.archiveState, undefined);
        const written = (await readFile(effects, 'utf8')).trim().split('\n').map(JSON.parse);
        assert.ok(!written.some(entry => entry.method === 'archive' && entry.input.emailId === 'M1'));
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 844 });
          await deck.getByRole('tab', { name: boardTabName('Applying') }).press('Enter');
          await pending.waitFor();
          assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
          await page.screenshot({ path: join(artifacts, 'gtd-archive-gate-' + width + '.png') });
        }
        await writeFile(gtdRelease, '');
      }
      const done = deck.getByRole('tab', { name: boardTabName('Done') });
      for (let attempt = 0; attempt < 40; attempt++) {
        const current = (await readSession()).conversations.find(entry => entry.conversationId === 'T1');
        if (current?.result?.archiveState === 'confirmed') break;
        await delay(250);
      }
      await done.press('Enter');
      await row.getByText(/archived the email/i).waitFor();
      const written = (await readFile(effects, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(written.filter(entry => entry.method === 'add').length, 1);
      assert.equal(written.filter(entry => entry.method === 'archive' && entry.input.emailId === 'M1').length, 1);
      assert.deepEqual(errors, []);
      console.log('Verified GTD ' + (gtdHandoff ? 'handoff approval' : 'save-before-archive approval') + ' in disposable BB.');
      return;
    }
    if (archiveResult || markDone) {
      const applying = deck.getByRole('tab', { name: boardTabName('Applying') });
      const done = deck.getByRole('tab', { name: boardTabName('Done') });
      for (const [index, width] of [1280, 390].entries()) {
        const conversationId = 'T' + (index + 1);
        const subject = fixtures.subjects[index];
        await page.setViewportSize({ width, height: 844 });
        await checklist.getByRole('checkbox', { name: 'Link conversation to project' }).waitFor();
        await deck.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).press('Enter');
        await applying.click();
        const row = deck.locator('.deck-results > li').filter({ hasText: subject });
        const mark = row.getByRole('button', { name: 'Mark done', exact: true });
        await mark.waitFor();
        const needs = (await readSession()).conversations.find(row => row.conversationId === conversationId);
        const thread = await showThread(needs.threadId);
        assert.equal(needs.result.archiveState, 'not_run');
        const release = join(root, 'release-archive-result-thread');
        if (index === 1) {
          await cli('thread', 'tell', thread.id, 'Hold synthetic Review thread until ' + release);
          await cli('thread', 'wait', thread.id, '--status', 'active', '--timeout', '30s');
        }
        await mark.press('Enter');
        await row.waitFor({ state: 'detached' });
        await applying.and(page.locator(':focus')).waitFor();
        await done.press('Enter');
        await row.getByText('Marked done by you.').waitFor();
        const session = await readSession();
        const before = session.conversations.find(row => row.conversationId === conversationId);
        assert.equal((await showThread(thread.id)).archivedAt, null);
        assert.deepEqual(before.result, { ...needs.result, status: 'done', markedDoneAt: before.result.markedDoneAt });
        const writes = await readFile(effects, 'utf8');
        if (archiveResult) {
          const button = row.getByRole('button', { name: 'Archive result for ' + subject, exact: true });
          await done.focus();
          for (let i = 0; i < 8 && !await button.evaluate(node => node === document.activeElement); i++)
            await page.keyboard.press('Tab');
          assert.equal(await button.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none'), true);
          assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
          await page.screenshot({ path: join(artifacts, 'board-archive-before-' + width + '.png') });
          await page.keyboard.press('Space');
          if (index === 1) {
            await deck.getByRole('alert').filter({ hasText: 'BB conversation is busy' }).waitFor();
            assert.deepEqual((await readSession()).conversations.find(row => row.conversationId === conversationId), before);
            await page.screenshot({ path: join(artifacts, 'board-archive-busy-narrow.png') });
            await cli('plugin', 'reload', 'inbox-zero');
            await page.reload();
            await button.waitFor();
            await writeFile(release, '');
            await cli('thread', 'wait', thread.id);
            await button.press('Enter');
          }
          await row.waitFor({ state: 'detached' });
          await done.and(page.locator(':focus')).waitFor();
          assert.ok((await showThread(thread.id)).archivedAt);
          const after = await readSession();
          const archived = after.conversations.find(row => row.conversationId === conversationId);
          const { archiveResultKey, ...original } = before;
          assert.deepEqual(archived, { ...original, lane: null, resultArchived: true, chatArchive: 'archived' });
          await cli('plugin', 'reload', 'inbox-zero');
          await page.reload();
          await done.and(deck.getByRole('tab', { selected: true })).waitFor();
          assert.equal(await row.count(), 0);
          const repeat = { sessionId: session.id, conversationId, resultKey: archiveResultKey };
          const probe = JSON.parse(await cli('thread', 'spawn', '--project', thread.projectId, '--provider', 'acp-inbox-review',
            '--prompt', 'Repeat synthetic archive result ' + JSON.stringify(repeat), '--json'));
          await cli('thread', 'wait', probe.id);
          assert.match(await cli('thread', 'output', probe.id), /Verified the synthetic archived result and original history/);
        } else {
          if (index === 1) await writeFile(release, '');
          const repeat = { sessionId: session.id, conversationId, resultKey: needs.markDoneKey };
          const probe = JSON.parse(await cli('thread', 'spawn', '--project', thread.projectId, '--provider', 'acp-inbox-review',
            '--prompt', 'Repeat synthetic Mark done ' + JSON.stringify(repeat), '--json'));
          await cli('thread', 'wait', probe.id);
          assert.match(await cli('thread', 'output', probe.id), /Verified the synthetic Mark done result and history/);
        }
        assert.equal(await readFile(effects, 'utf8'), writes);
        if (index === 0) await deck.getByRole('tab', { name: boardTabName('Now') }).click();
      }
      assert.deepEqual(errors, []);
      console.log('Verified Mark done and Done archive recovery in disposable BB. Screenshots: ' + artifacts);
      return;
    }
    if (contactAddress) {
      const address = checklist.getByRole('checkbox', { name: 'Add address to existing contact' });
      assert.equal(await contact.count(), 0);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await checklist.getByText(fixtures.sender.address + ' → ' + existingContact.name + ' (' + existingContact.existingAddress + ')',
          { exact: true }).waitFor();
        assert.equal(await address.isChecked(), false);
        assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
        await address.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(artifacts, 'contact-address-' + width + '.png') });
      }
      await action.press('Space');
      await address.press('Space');
      assert.equal(await address.isChecked(), true);
      await deck.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).press('Enter');
      await deck.getByRole('tab', { name: boardTabName('Done') }).press('Enter');
      await deck.getByText('Outcome details', { exact: true }).press('Enter');
      await page.getByText('Added and verified in Fastmail Contacts.', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, 'contact-address-result.png') });
      const applied = (await readSession()).conversations.find(row => row.conversationId === 'T1');
      assert.equal(applied?.status, 'done');
      const writes = (await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(writes.filter(write => write.input.emailId === 'M1').map(write => write.method), ['contact_address', 'archive']);
      assert.deepEqual(errors, []);
      console.log('Verified the exact contact, keyboard approval and result in disposable BB. Screenshots: ' + artifacts);
      return;
    }
    if (contextualUnsubscribe) {
      const first = (await readSession()).conversations.find(row => row.conversationId === 'T1');
      assert.equal(await unsubscribe.isDisabled(), true);
      assert.equal(first.card.items.find(row => row.type === 'unsubscribe').available, false);
      await writeFile(aliasVerified, '');
      await cli('plugin', 'reload', 'email-unsubscribe', '--json');
      const beforeRevision = (await readSession()).conversations.find(row => row.conversationId === 'T1');
      assert.equal(beforeRevision.revision, first.revision);
      await chat.locator('summary').press('Enter');
      const composer = chat.locator('[contenteditable=true]');
      await composer.fill('Refresh the unsubscribe option.');
      await composer.press('Enter');
      await checklist.getByText('Mailing list of this email · Website approval required').waitFor();
      const revised = (await readSession()).conversations.find(row => row.conversationId === 'T1');
      assert.notEqual(revised.revision, first.revision);
      assert.equal(revised.card.items.find(row => row.type === 'unsubscribe').available, true);
      await chat.locator('summary').press('Enter');
    }
    if (senderRouting) {
      const feed = checklist.getByRole('checkbox', { name: 'Route sender to Feed' });
      await feed.waitFor();
      assert.equal(await contact.count(), 0);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 960 });
        assert.equal(await feed.isChecked(), false);
        assert.equal(await unsubscribe.isChecked(), false);
        await checklist.getByText(/Creates a Fastmail contact/).waitFor();
        assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      }
      await action.press('Space');
      await feed.press('Space');
      assert.equal(await unsubscribe.isChecked(), false);
      await deck.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).press('Enter');
      await page.getByRole('heading', { name: fixtures.subjects[1] }).waitFor();
      let applied;
      for (let attempt = 0; attempt < 30; attempt++) {
        applied = (await readSession()).conversations.find(row => row.conversationId === 'T1');
        if (applied?.status === 'done') break;
        await delay(200);
      }
      assert.equal(applied?.status, 'done');
      const writes = (await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(writes.filter(write => write.input.emailId === 'M1').map(write => [write.method, write.input.group]),
        [['contact', 'Feed'], ['archive', undefined]]);
      assert.deepEqual(errors, []);
      console.log('Verified unchecked Feed and Unsubscribe, keyboard approval and Feed-only routing in disposable BB.');
      return;
    }
    assert.ok(await action.isChecked());
    assert.equal(await contact.isChecked(), false);
    assert.equal(await unsubscribe.isChecked(), false);
    await checklist.getByText('Mailing list of this email · Website approval required').waitFor();
    await unsubscribe.press('Space');
    assert.equal(await unsubscribe.isChecked(), true);
    await unsubscribe.press('Space');
    assert.equal(await unsubscribe.isChecked(), false);
    assert.match(await contact.getAttribute('aria-describedby'), /details$/);
    await deck.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).waitFor();
    await page.getByText('0 of 3 · 1 auto-archived', { exact: true }).waitFor();
    await deck.getByText('A reply arrived. Read the reply', { exact: true }).waitFor();
    await deck.locator('.deck-excerpt').getByText('Can you confirm the details for our visit?').waitFor();
    assert.equal(await deck.getByText(/no readable text|Partial email excerpt/).count(), 0);
    await checkActionText(page, checklist.locator('.deck-check').filter({ has: page.getByRole('checkbox', { name: 'Add GTD action' }) }), '2026-12-12');
    assert.equal(await chat.evaluate(node => node.open), false, 'chat starts collapsed');
    await page.screenshot({ path: join(artifacts, 'review-card-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await checkActionText(page, checklist.locator('.deck-check').filter({ has: page.getByRole('checkbox', { name: 'Add GTD action' }) }), '2026-12-12');
    await page.screenshot({ path: join(artifacts, 'review-card-narrow.png') });
    assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    await deck.getByRole('button', { name: 'Skip', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(artifacts, 'review-checklist-narrow.png') });
    await page.setViewportSize({ width: 1280, height: 960 });
    if (contextualUnsubscribe) {
      let receipt;
      for (let attempt = 0; attempt < 30; attempt++) {
        receipt = (await readSession()).conversations.find(row => row.conversationId === 'T2');
        if (receipt?.status === 'ready') break;
        await delay(200);
      }
      assert.equal(receipt?.status, 'ready');
      assert.equal(receipt.card.items.some(row => row.type === 'unsubscribe'), false);
      assert.deepEqual(errors, []);
      console.log('Verified ready-card revision after reload, unchecked contextual unsubscribe and transactional exclusion in disposable BB.');
      return;
    }
    await contact.press('Space');
    await deck.getByRole('button', { name: 'Apply 2 items and archive', exact: true }).waitFor();
    await action.press('Space');
    await deck.getByRole('button', { name: 'Apply 1 item and archive', exact: true }).waitFor();
    await action.press('Space');
    // Archiving the parent (and so its email threads) does not stop the review.
    let before;
    for (let attempt = 0; attempt < 80; attempt++) {
      before = await readSession();
      if (before.conversations.filter(row => row.status === 'ready').length === 3) break;
      await delay(250);
    }
    const prepared = before.conversations.filter(row => row.status === 'ready');
    assert.equal(prepared.length, 3);
    await Promise.all(prepared.map(row => cli('thread', 'wait', row.threadId)));
    const parentId = before.parentThreadId;
    const first = before.conversations.find(row => row.conversationId === before.current);
    await cli('thread', 'archive', parentId);
    await delay(2500);
    const afterArchive = await readSession();
    assert.equal(afterArchive.phase, 'active');
    assert.equal(afterArchive.current, before.current);
    assert.equal(afterArchive.conversations.find(row => row.conversationId === before.current).revision, first.revision);
    assert.ok(await deck.getByRole('button', { name: 'Apply 2 items and archive', exact: true }).isEnabled());
    await deck.getByRole('button', { name: 'Apply 2 items and archive', exact: true }).press('Enter');
    await page.getByRole('heading', { name: fixtures.subjects[1] }).waitFor();
    await page.getByText(/^1 of 3 · 1 auto-archived$/).waitFor();
    // Both independently validated custom controls appear on a real host.
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 960 });
      const hold = checklist.getByRole('checkbox', { name: customRows[0].operation.effect, exact: true });
      const other = checklist.getByRole('checkbox', { name: customRows[1].operation.effect, exact: true });
      assert.equal(await hold.isChecked(), false);
      assert.equal(await other.isChecked(), false);
      await hold.press('Space');
      assert.equal(await other.isChecked(), false);
      await deck.getByRole('button', { name: 'Apply selected items', exact: true }).waitFor();
      await deck.getByText('Review holds the archive until follow-up is complete.', { exact: false }).waitFor();
      assert.equal(await deck.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      await page.screenshot({ path: join(artifacts, 'custom-checklist-' + width + '.png') });
      await hold.press('Space');
      await other.press('Space');
      assert.equal(await hold.isChecked(), false);
      await other.press('Space');
    }
    // Second card: optional project creation.
    await checklist.getByRole('checkbox', { name: 'Create GTD project' }).press('Space');
    await checklist.getByRole('checkbox', { name: customRows[0].operation.effect, exact: true }).press('Space');
    await deck.getByRole('button', { name: 'Apply selected items' }).press('Enter');
    await page.getByRole('heading', { name: fixtures.subjects[2] }).waitFor();
    await deck.getByRole('tab', { name: /^Applying \d+$/ }).press('Enter');
    await deck.getByText('Follow-up in progress').waitFor();
    assert.equal((await readSession()).attentionCount, 0);
    await writeFile(followUpRelease, '');
    await deck.getByRole('tab', { name: boardTabName('Done') }).press('Enter');
    const research = deck.getByRole('listitem').filter({ hasText: fixtures.subjects[1] });
    await research.getByText('Outcome details', { exact: true }).press('Enter');
    await research.getByText('The venue confirmed a Saturday opening.', { exact: true }).waitFor();
    await deck.getByRole('tab', { name: boardTabName('Now') }).press('Enter');
    // Third card: questions and changes in the email's thread, approval in the checklist.
    await chat.locator('summary').press('Enter');
    const third = (await readSession()).conversations.find(row => row.conversationId === 'T3');
    if ((await showThread(third.threadId)).archivedAt) await chat.getByRole('button', { name: 'Unarchive', exact: true }).click();
    const composer = chat.locator('[contenteditable=true]');
    await composer.waitFor();
    await composer.fill('What time does the project note give?');
    await composer.press('Enter');
    await chat.getByRole('link', { name: 'Read the project note', exact: true }).waitFor();
    await composer.fill('Add a note about the room key.');
    await composer.press('Enter');
    await deck.getByText('The checklist was updated in the conversation.').waitFor();
    await deck.getByText('Preview reply draft').press('Enter');
    await deck.getByText(/We will collect the room key/).waitFor();
    if (contextRefresh) {
      const current = async () => (await readSession()).conversations.find(row => row.conversationId === 'T3');
      const before = await current();
      const writesBefore = await readFile(effects, 'utf8');
      const refresh = deck.getByRole('button', { name: 'Refresh context', exact: true });
      const apply = deck.getByRole('button', { name: 'Apply 2 items and archive', exact: true });
      await refresh.press('Enter');
      await status.filter({ hasText: 'Refreshing context…' }).waitFor();
      assert.ok(await apply.isDisabled());
      await deck.getByRole('alert').filter({ hasText: 'The updated checklist could not be prepared.' }).waitFor();
      assert.ok(await apply.isDisabled());
      assert.equal((await current()).revision, before.revision);
      await page.screenshot({ path: join(artifacts, 'context-refresh-error-desktop.png') });
      await writeFile(externalReply, '');
      await page.setViewportSize({ width: 390, height: 844 });
      await refresh.press('Enter');
      await status.filter({ hasText: 'Refreshing context…' }).waitFor();
      await page.screenshot({ path: join(artifacts, 'context-refresh-running-narrow.png') });
      await deck.getByText('Context refreshed. Review the updated checklist.').waitFor();
      await deck.getByRole('link', { name: 'Sent reply: Re: ' + fixtures.subjects[2] }).waitFor();
      await deck.getByText(/completed introduction project/).waitFor();
      assert.equal(await deck.getByText('Preview reply draft').count(), 0);
      const after = await current();
      assert.notEqual(after.revision, before.revision);
      assert.equal(after.threadId, before.threadId);
      assert.equal(after.card.items.some(row => row.type === 'draft'), false);
      assert.equal(await readFile(effects, 'utf8'), writesBefore);
      assert.deepEqual(errors, []);
      await page.screenshot({ path: join(artifacts, 'context-refresh-ready-narrow.png') });
      console.log('Rendered synthetic context refresh passed. Screenshots: ' + artifacts);
      return;
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(artifacts, 'review-chat-narrow.png') });
    // Stay narrow: a layout change remounts the panel, and a remount after the mailbox is clear starts a new pass.
    await deck.getByRole('button', { name: 'Apply 2 items and archive', exact: true }).press('Enter');
    await status.filter({ hasText: 'Screener is clear.' }).waitFor();
    const finished = await readSession();
    assert.equal(finished.conversations.filter(row => row.lane === 'done').length, 2);
    assert.equal(finished.attentionCount, 1);
    assert.equal(finished.cleanup.uncertain, 1);
    assert.ok((await showThread(parentId)).archivedAt, 'The review stayed usable with its already prepared parent archived');
    await page.getByRole('tab', { name: boardTabName('Done') }).press('Enter');
    const donePanel = page.getByRole('tabpanel', { name: boardTabName('Done') });
    await donePanel.getByText(/added the sender to Fastmail Contacts/).waitFor();
    await page.getByRole('tab', { name: boardTabName('Applying') }).press('Enter');
    const applyingPanel = page.getByRole('tabpanel', { name: boardTabName('Applying') });
    await applyingPanel.getByText('Review and send the reply in Fastmail Drafts.', { exact: true }).waitFor();
    assert.equal(await applyingPanel.getByText(fixtures.pitchSubject).count(), 0);
    assert.equal(await applyingPanel.locator('.deck-error').count(), 0);
    await page.screenshot({ path: join(artifacts, 'review-applying-narrow.png') });
    await page.setViewportSize({ width: 1280, height: 960 });
    const all = (await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    // Standing cleanup can settle while cards prepare, so its effects interleave with checklist effects.
    const standing = write => ['pending', 'outcome'].includes(write.method) || Object.hasOwn(write.input, 'reconcile');
    assert.deepEqual(all.filter(standing).map(write => [write.method, write.input.emailId]), [
      ['pending', undefined], ['archive', 'Mpitch'], ['outcome', undefined],
      ['pending', undefined], ['archive', 'M3'], ['outcome', undefined],
    ]);
    const writes = all.filter(write => !standing(write));
    assert.deepEqual(writes.map(write => write.method), ['add', 'contact', 'archive', 'project', 'add', 'archive', 'add', 'draft', 'edit', 'archive']);
    assert.equal(writes[0].input.text, consentAction + ' 📅 2026-12-12');
    assert.deepEqual(writes[0].input.contexts, ['Errands']);
    assert.equal(writes[1].input.name, 'Alex');
    assert.equal(writes[4].input.target.id, nextProject.id);
    assert.equal(writes[8].input.status, 'in_progress');
    // Opening Review again checks the clear mailbox for new mail.
    await page.goto(base + '/plugins/inbox-zero/inbox-zero');
    await page.getByRole('tab', { name: boardTabName('Now') }).press('Enter');
    await status.filter({ hasText: 'Screener is clear.' }).waitFor();
    const reopened = await readSession();
    assert.equal(reopened.id, finished.id);
    assert.equal(reopened.conversations.filter(row => row.lane === 'done').length, 2, 'a new pass keeps finished results');
    // Changing the mailbox starts a new review.
    await page.setViewportSize({ width: 390, height: 844 });
    await mailbox.selectOption('auto');
    await page.getByText('Switching ends the Screener review after any change in progress finishes.').waitFor();
    await page.getByRole('button', { name: 'Switch to Automatic only' }).press('Enter');
    await status.filter({ hasText: 'Automatic only is clear.' }).waitFor();
    await page.getByText('Nothing left to review · 4 auto-archived', { exact: true }).waitFor();
    await page.getByRole('tab', { name: boardTabName('Done') }).press('Enter');
    await donePanel.getByText('No finished conversations.').waitFor();
    assert.equal(await donePanel.getByText('Earlier pitch').count(), 0);
    await page.screenshot({ path: join(artifacts, 'review-automatic-count-narrow.png') });
    await page.getByRole('tab', { name: boardTabName('Now') }).press('Enter');
    await page.setViewportSize({ width: 1280, height: 960 });
    // The resize remounts the panel, which checks the clear mailbox for new mail first.
    await status.filter({ hasText: 'Automatic only is clear.' }).waitFor();
    await mailbox.and(page.locator(':enabled')).waitFor();
    await page.waitForTimeout(1500);
    await mailbox.selectOption('broken');
    await page.getByRole('button', { name: 'Switch to Unavailable folder' }).press('Enter');
    await status.filter({ hasText: 'Could not read Unavailable folder. Retrying…' }).waitFor();
    await status.filter({ hasText: 'Unavailable folder is clear.' }).waitFor();
    await mailbox.selectOption('large');
    await page.getByRole('button', { name: 'Switch to Synthetic folder' }).press('Enter');
    const largeCards = ['B1', 'B2', 'B3'].map((id, index) => ({ id, subject: fixtures.largeSubjects[index] }));
    const [cedar, stadium, ceramics] = largeCards;
    const heading = card => page.getByRole('heading', { name: card.subject, exact: true });
    await heading(cedar).or(heading(stadium)).waitFor();
    const firstLargeCard = (await readSession()).current;
    assert.ok([cedar.id, stadium.id].includes(firstLargeCard));
    await page.getByText(/^0 of \d+ found so far$/).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-card-before-later-page-desktop.png') });
    await writeFile(releasePage, '');
    await page.getByText(/^\d of 4/).waitFor();
    await deck.getByRole('tab', { name: boardTabName('Preparing') }).press('Enter');
    for (const card of largeCards.filter(card => card.id !== firstLargeCard)) {
      await deck.getByRole('listitem').filter({ hasText: card.subject }).getByText('Ready and waiting', { exact: true }).waitFor();
    }
    await deck.getByRole('tab', { name: boardTabName('Now') }).press('Enter');
    for (const card of firstLargeCard === cedar.id ? [cedar, stadium] : [stadium, cedar]) {
      await heading(card).waitFor();
      const action = card === cedar ? 'Skip' : 'Archive 55 emails';
      await deck.getByRole('button', { name: action, exact: true }).press('Enter');
    }
    await heading(ceramics).waitFor();
    await page.getByText(/^[12] of 4/).waitFor();
    const logs = await cli('plugin', 'logs', 'inbox-zero');
    assert.match(logs, /inboxZeroReviewPage unavailable/);
    assert.doesNotMatch(logs, /SYNTHETIC_PROVIDER_BODY|alex@library.example/);
    assert.deepEqual(errors, []);
    console.log('Rendered synthetic Inbox Zero review passed. Screenshots: ' + artifacts);
  } catch (error) {
    if (process.env.BB_REVIEW_DEBUG) {
      const pages = browser?.contexts().flatMap(context => context.pages()) ?? [];
      for (const open of pages) console.log('PANEL', await open.locator('.deck').innerText().catch(() => 'none'));
      const raw = await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRead', '--json').catch(() => null);
      const result = raw && JSON.parse(raw);
      const session = (result?.result ?? result)?.session;
      for (const row of session?.conversations ?? []) {
        console.log('BOARD', row.conversationId, row.lane, row.attention, row.work);
        if (row.threadId && row.work === 'follow_up') {
          console.log('FOLLOW-UP THREAD', await cli('thread', 'show', row.threadId, '--json').then(value => JSON.parse(value).thread.status));
          console.log('FOLLOW-UP OUTPUT', await cli('thread', 'output', row.threadId).catch(e => String(e)));
        }
      }
      console.log('LOGS', await cli('plugin', 'logs', 'inbox-zero').catch(e => String(e)));
    }
    throw error;
  } finally {
    await browser?.close();
    await Promise.all(processes.reverse().map(child => new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill();
    })));
    if (process.env.BB_REVIEW_KEEP_STATE) console.log('Disposable BB state: ' + root);
    else await rm(root, { recursive: true, force: true });
  }
}

if (process.argv.includes('--agent')) await agent();
else await renderedReview();
