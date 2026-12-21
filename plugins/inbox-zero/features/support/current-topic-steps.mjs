import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { changedNotice, keepsChanging, refusalCode } from '../../deck.ts';
import { approvalFor, readFailure, reviewNotices, unverifiedNote } from '../../review-state.ts';
import { people, registeredPlugin, sentinel, topicFixture } from '../../test/topic-fixture.mjs';

const venue = 'Tvenue';
const caterer = 'Tcaterer';
const emails = { venue: 'Mvenue', caterer: 'Mcaterer' };
const topics = { venue, caterer };
const mailboxes = { Screener: 'screener', Events: 'events', Archive: 'archive' };

After(async function () {
  await this.plugin?.dispose();
  await this.topic?.deck.dispose();
});

/** The client sees the RPC refusal's code and message. */
const clientError = error => Object.assign(new Error(error.message), { code: refusalCode(error) });
const venuePrompts = f => f.threads.get(f.threadOf(venue)).prompts;

Given('the venue email from Dana is Ready to review in Screener', async function () {
  this.topic = topicFixture();
  const f = this.topic;
  f.world.add({ id: emails.venue, thread: venue, subject: 'Spring workshop venue', from: people.dana });
  await f.start();
  await f.prepare(venue);
  this.approval = f.decision(venue);
});

// Changes in Fastmail ------------------------------------------------------
Given('the venue email has been marked read in Fastmail', function () { this.topic.world.markRead(emails.venue); });
Given(/^the (venue|caterer) email has been moved from (\w+) to (\w+)$/, function (topic, from, to) {
  this.topic.world.move(emails[topic], mailboxes[from], mailboxes[to]);
});
Given(/^a Fastmail rule has added the (\w+) label to the venue email$/, function (mailbox) {
  this.topic.world.label(emails.venue, mailboxes[mailbox]);
});
Given('Dana has replied to the venue email', function () {
  this.topic.world.add({ id: 'Mreply', thread: venue, subject: 'Re: Spring workshop venue', from: people.dana });
});
Given('a Fastmail rule has filed the reply in Events', function () { this.topic.world.move('Mreply', 'screener', 'events'); });
Given('the owner has replied to Dana from the owner\'s Fastmail account', function () {
  this.topic.world.add({ id: 'Mownreply', thread: venue, subject: 'Re: Spring workshop venue', from: people.owner,
    mailboxes: ['sent'], own: true });
});
When('Dana\'s next reply to the venue email arrives in Screener', function () {
  this.promptsBefore = venuePrompts(this.topic).length;
  this.topic.world.add({ id: 'Mreply4', thread: venue, subject: 'Re: Spring workshop venue', from: people.dana });
});
Given('Fastmail can\'t be reached', function () { this.topic.world.unreachable(); });
Given('Fastmail briefly can\'t be reached', function () { this.topic.world.unreachable('inboxZeroEvidence'); });

// Board state ------------------------------------------------------------
Given('the caterer email is next in Now', async function () {
  const f = this.topic;
  await f.receive({ id: emails.caterer, thread: caterer, subject: 'Spring workshop catering', from: people.caterer });
  assert.deepEqual(f.view().conversations.filter(row => row.lane === 'now').map(row => row.conversationId), [venue, caterer]);
});
Given('the venue Topic also covers the caterer\'s conversation', async function () {
  const f = this.topic;
  await f.receive({ id: emails.caterer, thread: caterer, subject: 'Spring workshop catering', from: people.caterer });
  await f.deck.regroupReview(f.threadOf(venue), f.view().id, venue,
    { action: 'add', conversationId: caterer, revision: f.row(venue).revision });
  await f.prepare(venue);
  assert.deepEqual(f.row(venue).covered.map(member => member.conversationId), [venue, caterer]);
});
Given('the owner has approved the venue Plan', async function () {
  const f = this.topic;
  await f.deck.approve(f.decision(venue));
  await f.until(() => venuePrompts(f).some(text => text.includes('Approved plan (data)')), 'the approved Plan sent to its thread');
  assert.equal(f.row(venue).status, 'applying');
});
Given('the venue Plan says {string}', async function (step) {
  const f = this.topic;
  f.threads.get(f.threadOf(venue)).todos = [{ content: step, status: 'pending' }];
  await f.until(() => f.row(venue).card?.plan.todos?.[0]?.content === step, 'the revised Plan');
});
Given('the venue Topic has been prepared again for changed emails {int} times', function (times) {
  const { store } = this.topic;
  const state = store.read();
  Object.assign(state.session.conversations.find(row => row.conversationId === venue), { requeues: times, changes: times });
  state.revision++;
  store.save(state);
});

// Owner and agent actions --------------------------------------------------
When('the owner opens the venue Topic', async function () {
  const f = this.topic;
  this.promptsBefore = venuePrompts(f).length;
  // The board's deckOpenTopic RPC calls the same deck operation.
  this.opened = await f.deck.open({ sessionId: f.view().id, conversationId: venue });
});
When('the owner reads the venue email', async function () {
  const f = this.topic;
  const input = { sessionId: f.view().id, conversationId: venue, revision: f.row(venue).revision, emailId: emails.venue };
  this.read = () => f.deck.email(input);
  try { this.detail = await this.read(); }
  catch (error) { this.failure = error; }
});
When('an authorized agent reads the venue Topic', async function () {
  this.plugin = await registeredPlugin(this.topic);
  this.agent = await this.plugin.tool('inbox_review_read', { sessionId: this.plugin.sessionId, conversationId: venue });
});
When('an authorized agent reads the venue email', async function () {
  const f = this.topic;
  this.plugin = await registeredPlugin(f);
  this.agent = await this.plugin.tool('inbox_review_email',
    { sessionId: this.plugin.sessionId, conversationId: venue, revision: f.row(venue).revision, emailId: emails.venue });
});

// Outcomes -------------------------------------------------------------------
Then('the venue Plan is shown without a notice', function () {
  const row = this.topic.row(venue);
  assert.equal(this.opened.outcome, 'current');
  assert.equal(row.status, 'ready');
  assert.equal(row.lane, 'now');
  assert.deepEqual(reviewNotices(row), []);
  assert.ok(approvalFor(row));
});
Then('the venue Plan is shown with a note that it couldn\'t be checked', function () {
  const f = this.topic;
  const row = f.row(venue);
  assert.equal(this.opened.outcome, 'unverified');
  assert.equal(row.card.plan.state, 'available');
  assert.deepEqual(reviewNotices(row), [unverifiedNote]);
  assert.equal(approvalFor(row), undefined, 'approval requires verified Fastmail evidence');
  // The diagnostic names the failed boundary without Fastmail's error or any account content.
  assert.ok(f.logs.some(line => /stage=prepare_open_check reason=unavailable outcome=uncertain/.test(line)), f.logs.join('\n'));
  assert.ok(!f.logs.some(line => line.includes(sentinel) || line.includes('example.test')));
});
Then(/^the (venue|caterer) Topic is Done$/, async function (topic) {
  const f = this.topic;
  await f.until(() => f.row(topics[topic])?.status === 'done', `the ${topic} Topic Done`);
  assert.equal(f.row(topics[topic]).result.archiveState, 'already_moved');
});
Then('the board records that the caterer email had already moved', function () {
  const row = this.topic.row(caterer);
  assert.match(row.result.sentence, /^Already moved out of Screener/);
  assert.equal(row.attention, undefined);
  assert.deepEqual(this.topic.world.writes, []);
});
Then('the caterer Topic is no longer waiting in Now', function () {
  const f = this.topic;
  // Done Plans leave Topics and Activity and are listed in Done.
  assert.equal(f.row(caterer).lane, null);
  assert.ok(f.deck.done({ sessionId: f.view().id }).entries.some(entry => entry.conversationId === caterer));
  assert.deepEqual(f.view().conversations.filter(row => row.lane === 'now').map(row => row.conversationId), [venue]);
});
Then('the venue Topic is still Applying', function () {
  assert.equal(this.opened.outcome, 'skipped');
  assert.equal(this.topic.row(venue).status, 'applying');
  assert.deepEqual(this.topic.world.writes, []);
});
Then('the venue email is not archived', function () {
  const { world } = this.topic;
  assert.deepEqual(world.writes, []);
  assert.deepEqual([...world.emails.get(emails.venue).mailboxes], ['events']);
});
Then('the venue review is not linked to the Events Area', function () {
  const f = this.topic;
  // The Plan's steps were never sent for the thread to carry out.
  assert.equal(venuePrompts(f).length, this.promptsBefore);
  assert.ok(!venuePrompts(f).some(text => text.includes('Approved plan (data)')));
  assert.equal(f.row(venue).progress?.done ?? 0, 0);
});
Then('the venue Topic is prepared again', async function () {
  const f = this.topic;
  if (this.opened) assert.equal(this.opened.outcome, 'requeued');
  else await f.until(() => f.row(venue).status === 'preparing', 'the venue Topic back in Preparing');
  const row = f.row(venue);
  assert.equal(row.status, 'preparing');
  assert.equal(row.lane, 'preparing');
  assert.match(row.notice, /^(This email changed\. BB is updating the plan\.|New email from Dana Example\.|New email arrived\. Inbox Zero is updating the plan\.)$/);
  assert.equal(approvalFor(row), undefined);
  await f.until(() => venuePrompts(f).length > this.promptsBefore, 'a new preparation request in the same thread');
  assert.equal(f.row(venue).threadId, f.threadOf(venue));
  assert.deepEqual(f.world.writes, []);
});
Then('the venue Topic needs the owner', async function () {
  const f = this.topic;
  await f.until(() => f.row(venue).attention, 'the venue Topic in Needs you');
  const row = f.row(venue);
  assert.equal(row.status, 'blocked');
  assert.ok(row.recheckKey, 'the owner can recheck preparation');
  assert.equal(approvalFor(row), undefined);
  assert.deepEqual(f.world.writes, []);
});
Then('the owner is told the venue email keeps changing', function () {
  const f = this.topic;
  const row = f.row(venue);
  assert.equal(row.attention.reason, keepsChanging);
  assert.match(reviewNotices(row)[0], /keeps changing/);
  assert.ok(f.logs.some(line => line.includes('stage=plan_requeue reason=limit')));
});
Then('the venue Topic stays open with the notice {string}', function (notice) {
  const row = this.topic.row(venue);
  assert.ok(row, 'the Topic stays on the board, so its open card keeps showing it');
  assert.equal(row.status, 'done');
  assert.equal(row.lane, null);
  assert.ok(reviewNotices(row)[0].startsWith(notice), reviewNotices(row)[0]);
});
Then('the venue Plan can no longer be approved', async function () {
  const f = this.topic;
  assert.equal(approvalFor(f.row(venue)), undefined);
  await assert.rejects(f.deck.approve(this.approval), /The plan changed/);
  assert.deepEqual(f.world.writes, []);
});
Then('the owner is told the email changed and the Plan is being updated', function () {
  assert.ok(this.failure, 'reading the changed email is refused');
  assert.equal(readFailure(clientError(this.failure)).message, changedNotice);
});
Then('the owner is not offered another attempt to read it', function () {
  assert.equal(readFailure(clientError(this.failure)).retry, false);
  assert.equal(this.topic.row(venue).status, 'preparing');
});
Then('the owner can try reading the venue email again', async function () {
  assert.equal(readFailure(clientError(this.failure)).retry, true);
  const detail = await this.read();
  assert.equal(detail.subject, 'Spring workshop venue');
  assert.equal(detail.sender, people.dana.email);
});
Then('the agent sees the venue Topic is Done', function () {
  const row = this.agent.value.session.conversations.find(item => item.conversationId === venue);
  assert.equal(row.status, 'done');
  assert.equal(row.result.archiveState, 'already_moved');
  assert.match(row.result.sentence, /^Already moved out of Screener/);
});
Then('the agent is told the email changed and the Plan is being updated', function () {
  assert.equal(this.agent.error, changedNotice);
});

Given('a discovered venue Topic is Ready to review', async function () {
  this.topic = topicFixture();
  const f = this.topic;
  f.world.add({ id: emails.venue, thread: venue, subject: 'Spring workshop venue', from: people.dana });
  await f.start();
  await f.prepare(venue, { topic: {
    title: 'Spring workshop venue', question: 'Confirm the studio for 14 March?',
    evidenceIds: [emails.venue], reason: 'Dana has confirmed the studio is available.',
    screening: { handling: 'Review', routing: 'Keep the current routing', responsible: 'Owner', remaining: 'Confirm the studio.' },
  } });
  this.approval = f.decision(venue);
});

Then('the Plan keeps its exact archive scope and waits for a verified read', async function () {
  const f = this.topic;
  const row = f.row(venue);
  assert.ok(row.planId);
  assert.deepEqual(row.archiveScope.map(message => message.id), [emails.venue]);
  assert.equal(approvalFor(row), undefined);
  await assert.rejects(f.deck.approve(this.approval), /plan changed/);
  assert.deepEqual(f.world.writes, []);
});

When('GTD confirms the filing and the Events label appears without an attribution receipt', async function () {
  const f = this.topic;
  f.world.label(emails.venue, 'events');
  const thread = f.threads.get(f.threadOf(venue));
  thread.todos = [{ content: 'File the correspondence on the venue Project', status: 'completed' }];
  thread.busy = false;
  await f.until(() => f.row(venue).status !== 'applying', 'the changed source is taken back for review');
});

Then('the venue email keeps its Screener membership and Events label', function () {
  assert.deepEqual([...this.topic.world.emails.get(emails.venue).mailboxes].sort(), ['events', 'screener']);
});

Then('the venue Plan still has the original approved removal', function () {
  const { session } = this.topic.store.read();
  const [receipt] = Object.values(session.receipts);
  assert.deepEqual(receipt.approval.removals, [{ emailId: emails.venue, mailboxIds: ['screener'] }]);
  assert.deepEqual(this.topic.world.writes, []);
});
