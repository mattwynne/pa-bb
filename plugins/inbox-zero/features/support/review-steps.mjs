import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { planFixture, venue, venueRow } from '../../test/plan-fixture.mjs';

After(async function () { await this.review?.deck.dispose(); });
async function prepare() {
  this.review = planFixture();
  await this.review.prepare();
}
Given('the venue email is being prepared', prepare);
Given('a ready plan for the venue email', async function () {
  await prepare.call(this);
  await this.review.ready();
  this.initialApproval = this.review.decision();
});
Then('there is no plan to approve', function () {
  assert.equal(this.review.view().current, null);
  assert.equal(this.review.email().card, undefined);
});
When('the email thread marks an empty plan ready', async function () { await this.review.ready([]); });
When('the owner approves on the board with archive enabled', async function () {
  await this.review.deck.approve(this.review.decision());
  await this.review.until(() => this.review.sends.some(text => text.includes('Approved plan (data)')));
});
When('the owner approves in the email thread', async function () {
  const f = this.review;
  f.host.busy = true;
  const result = await f.deck.approve(f.decision(), f.threadId);
  assert.ok(result.inThread);
  assert.deepEqual(result.approved.steps, venue);
});
When('the exact archive-only card is approved in its review thread', async function () {
  const f = this.review;
  f.host.busy = true;
  await f.deck.open(f.decision());
  assert.deepEqual(f.email().archiveScope.map(message => message.id), ['Mvenue']);
  const result = await f.deck.approve(f.decision(), f.threadId);
  assert.equal(result.inThread, true);
  assert.equal(result.approved.archive, true);
  assert.deepEqual(result.approved.steps, []);
  assert.deepEqual(result.approved.archiveIds, ['Mvenue']);
});
Then('the email stays in Applying until the thread has finished', async function () {
  await this.review.tick();
  assert.equal(this.review.email().status, 'applying');
  assert.deepEqual(this.review.writes, []);
});
When('the plan has finished', async function () {
  const f = this.review;
  f.steps(f.control.todos.map(todo => todo.content), 'completed');
  f.host.busy = false;
  await f.tick();
});
Then('the board records an archive', async function () {
  const f = this.review;
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'confirmed');
  assert.deepEqual(f.writes, ['Mvenue']);
});
When('the thread reorders the steps before approval', function () { this.review.steps([venue[2], venue[1], venue[0]]); });
Then('the old board approval is refused', async function () {
  await assert.rejects(this.review.deck.approve(this.initialApproval), /The plan changed, look again/);
  assert.deepEqual(this.review.writes, []);
});
When('the thread rewords the deposit step while working', function () {
  this.changed = [venue[0], 'Add the deposit call and reply reminder to the venue project.', venue[2]];
  this.review.steps(this.changed, 'in_progress');
});
Then('Applying shows both plans and does not need the owner', async function () {
  const f = this.review;
  await f.until(() => f.email().planChange);
  assert.deepEqual(f.email().planChange, { approved: venue, current: this.changed });
  assert.equal(f.email().attention, undefined);
});
When('a native approval is pending', function () { this.review.host.interaction = true; });
Then('Applying asks the owner to respond in the thread', async function () {
  const f = this.review;
  await f.until(() => f.email().attention);
  assert.match(f.email().attention.reason, /waiting for your response/);
  assert.equal(f.email().attention.thread.threadId, f.threadId);
});
When('the native approval has settled', async function () {
  const f = this.review;
  f.host.interaction = false;
  await f.until(() => !f.email().attention);
});
When('the thread goes idle asking about a new effect', async function () {
  const f = this.review;
  await f.deck.waitForOwner(f.threadId, f.view().id, f.conversationId, {
    reason: 'A guest invitation would add a new effect.', nextStep: 'Decide whether to invite guests.',
  });
  f.host.busy = false;
});
Then('Applying shows the decision needed from the owner', async function () {
  const f = this.review;
  await f.until(() => f.email().attention);
  assert.equal(f.email().attention.nextStep, 'Decide whether to invite guests.');
});
When('Checklist returns invalid data', function () { this.review.control.checklistIssue = [{ content: '', status: 'complete' }]; });
Then('the plan becomes unavailable and approval is refused', async function () {
  const f = this.review;
  await assert.rejects(f.deck.approve(this.initialApproval), /plan is unavailable/);
  assert.equal(f.email().card.plan.state, 'unavailable');
});
When('Dana replies in the conversation before the plan has finished', function () {
  this.review.control.newMail = { incomingSender: 'Dana Example' };
});
Then('Review prepares the conversation again in the same thread without archiving', async function () {
  const f = this.review;
  await f.until(() => f.email().status === 'preparing');
  assert.equal(f.email().notice, f.control.newMail ? 'New email from Dana Example.' : 'This conversation changed.');
  assert.equal(f.email().attention, undefined);
  assert.equal(f.email().threadId, f.threadId);
  assert.deepEqual(f.writes, []);
  await f.until(() => f.sends.some(text => text.includes('This conversation changed. Read the earlier Approval')));
});
When('the venue email leaves the folder before the plan has finished', function () { this.review.control.member = false; });
When('a new message in the same conversation arrives in the folder', function () {
  this.review.control.stray.push({ ...venueRow, emailId: 'Mnew' });
});
Then('the board records that the email had already moved', async function () {
  const f = this.review;
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'already_moved');
  assert.match(f.email().result.sentence, /already moved/i);
  assert.equal(f.email().attention, undefined);
  assert.deepEqual(f.writes, []);
});

Given('two related Fastmail conversations share one ready review', async function () {
  const { harness, scope } = await import('../../test/folder-fixture.mjs');
  this.grouped = harness(undefined, { inventoryRows: [
    { emailId: 'Mfirst', conversationId: 'Tfirst', subject: 'Workshop booking' },
    { emailId: 'Msecond', conversationId: 'Tsecond', subject: 'Workshop capacity update' },
  ] });
  const h = this.grouped;
  await h.deck.start(scope);
  await h.until(() => h.threads.has('Tfirst'));
  await h.group(h.view().conversations[0], ['Tsecond']);
  await h.prepare();
  assert.deepEqual([...h.threads.keys()], ['Tfirst']);
});
When('a new sender replies in the second conversation after approval', async function () {
  const h = this.grouped;
  await h.deck.approve(h.decision());
  h.controls.newMail.set('Tsecond', { status: 'new_mail', incomingSender: 'Dana Example' });
  h.inventory.set('Mreply', { emailId: 'Mreply', conversationId: 'Tsecond', subject: 'New capacity' });
  h.inFolder.add('Mreply');
});
Then('neither reviewed message is archived and both return to the same review thread', async function () {
  const h = this.grouped;
  await h.until(() => h.view().conversations[0].status === 'preparing');
  const [review] = h.view().conversations;
  assert.equal(review.notice, 'New email from Dana Example.');
  assert.equal(review.attention, undefined);
  assert.equal(review.threadId, 'Tfirst');
  assert.deepEqual(review.covered, [
    { conversationId: 'Tfirst', emailIds: ['Mfirst'] },
    { conversationId: 'Tsecond', emailIds: ['Msecond', 'Mreply'] },
  ]);
  assert.deepEqual(h.writes, []);
});
After(async function () { await this.grouped?.deck.dispose(); });
