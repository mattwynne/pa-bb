import { Given, When, Then, After } from '@cucumber/cucumber';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { accountId, folder, bulletin, correction, action, consentForm, concert, target, fixture } from './fixture.mjs';

async function begin(world, findings) {
  world.fixture = fixture();
  if (findings !== undefined) world.fixture.options.findings = findings;
  world.review = world.fixture.restart();
  await world.review.start({ accountId, mailboxId: folder, order: 'oldest' });
  await world.review.untilIdle();
}

Given('the bulletin and teacher correction have been scouted oldest first', async function () {
  await begin(this);
  const { mail } = this.review.view();
  assert.equal(this.fixture.investigations, 1);
  assert.deepEqual(mail.map(item => [item.emailId, item.scout]), [[bulletin.id, 'complete'], [correction.id, 'complete']]);
});
Given('a grouped review decision for the bulletin and correction', async function () {
  await begin(this, [{ ...consentForm, summary: 'Consent form and concert' }]);
});
Given('the bulletin was opened with automatic scouting unavailable', async function () {
  await begin(this, null);
  assert.equal(this.review.view().mail[0].scout, 'unavailable');
});
Given('the response to a successful capture will be lost', function () { this.fixture.options.captureResponseLost = true; });
Given('the response to a successful archive will be lost', function () { this.fixture.options.archiveResponseLost = true; });
Given('the next archive will be rejected before applying', function () { this.fixture.options.archiveRetry = true; });

When("I reopen the teacher's discussion twice", async function () {
  const opened = await this.review.openThread(correction.id);
  assert.ok(opened.threadId);
  assert.deepEqual(await this.review.openThread(correction.id), opened);
  assert.equal(this.fixture.threads.size, 1);
});
When('I split the consent form from the concert', async function () {
  const { id, revision } = this.review.view().decisions[0];
  await this.review.split({ id, revision, items: [consentForm, concert] });
});
When('I save the corrected consent-form action in the School Area', async function () {
  const { id, revision } = this.review.view().decisions.find(decision => decision.summary === consentForm.summary);
  await this.review.approve({ id, revision, target, action });
});
When('I dismiss the concert', async function () {
  const { id, revision } = this.review.view().decisions.find(decision => decision.summary === concert.summary);
  await this.review.dismiss({ id, revision });
});
When('the review service restarts', async function () {
  await this.review.close();
  this.fixture.options.restarted = true;
  this.review = this.fixture.restart();
  await this.review.recover();
});
When('I record and dismiss a manual concert finding', async function () {
  await this.review.record({ emailId: bulletin.id, findings: [concert] });
  const { id, revision } = this.review.view().decisions[0];
  await this.review.dismiss({ id, revision });
});
When('I add an open decision on the correction', async function () {
  await this.review.record({ emailId: correction.id, findings: [{ summary: 'A new question needs a decision', sourceIds: [correction.id] }] });
});
When('I check pending results', async function () { await this.review.recheck(); });
When('somebody files the correction in a different mailbox', function () { this.fixture.mail.set(correction.id, ['Elsewhere']); });
When('the provider reports a changed conversation', function () { this.fixture.options.version = 'b'.repeat(64); });

Then('the saved action links the bulletin and correction', function () {
  assert.equal(this.fixture.captures.size, 1);
  const saved = [...this.fixture.captures.values()][0];
  assert.deepEqual([saved.action, saved.links], [action, [bulletin.url, correction.url]]);
});
Then('only the correction has been archived', function () {
  assert.deepEqual(this.fixture.archives, [correction.id]);
  assert.deepEqual(this.fixture.mail.get(correction.id), ['Schools']);
});
Then('both originals have been archived once', function () { assert.deepEqual(this.fixture.archives, [correction.id, bulletin.id]); });
Then('the GTD write was dispatched once', function () { assert.equal(this.fixture.captureDispatches, 1); });
Then('the correction archive is verified', function () {
  assert.equal(this.fixture.archiveDispatches, 1);
  assert.equal(this.review.view().mail.find(item => item.emailId === correction.id).archive, 'confirmed');
});
Then('no email has been archived', function () { assert.deepEqual(this.fixture.archives, []); });
Then('a standing cleanup rule yields to the review', async function () {
  assert.deepEqual(await this.review.standing({ emailId: bulletin.id, paths: [folder], operationId: randomUUID() }), { status: 'review_owned' });
});
Then('the external move is reported', function () {
  assert.equal(this.review.view().mail.find(item => item.emailId === correction.id).archive, 'skipped');
  assert.deepEqual(this.fixture.mail.get(correction.id), ['Elsewhere']);
});
Then('the consent-form decision is open', function () {
  const decision = this.review.view().decisions.find(decision => decision.summary === consentForm.summary);
  assert.equal(decision.state, 'open');
  assert.equal(decision.revision, 2);
});
Then('there was no GTD write', function () { assert.equal(this.fixture.captureDispatches, 0); });
After(async function () { await this.review?.close(); this.fixture?.close(); });

Given('two scouted issues from the same verified mailing list', async function () {
  await begin(this);
  const { subscriptionService } = await import('../../subscriptions.ts');
  this.unsubscribeWrites = [];
  this.alternativeReceipts = new Map();
  this.candidate = { listId: 'school.news.example', fingerprint: 'e'.repeat(64), method: 'one_click' };
  const ports = {
    ...this.fixture.ports,
    inspect: async ({ emailId }) => ({ candidate: this.candidate, reason: 'verified',
      ...(this.alternativeReceipts.has(emailId) ? { receipt: this.alternativeReceipts.get(emailId) } : {}) }),
    apply: async ({ emailId, fingerprint }) => {
      assert.equal(fingerprint, this.candidate.fingerprint);
      this.unsubscribeWrites.push(emailId);
      this.alternativeReceipts.set(emailId, { status: 'request_sent', reason: 'one_click_accepted' });
      throw new Error('SYNTHETIC_PRIVATE_RESPONSE_LOSS');
    },
  };
  this.startSubscriptions = () => subscriptionService(this.fixture.store, this.review.withReviewLock,
    ports, this.review.resumeSubscriptionArchive);
  this.subscriptions = this.startSubscriptions();
  await this.subscriptions.start({ accountId, mailboxId: folder, order: 'oldest' });
});
When('I request unsubscribe for the first issue and its provider response is lost', async function () {
  this.unsubscribeRef = { accountId, emailId: bulletin.id };
  await this.subscriptions.begin(this.unsubscribeRef);
  const round = await this.subscriptions.apply({ ...this.unsubscribeRef, fingerprint: this.candidate.fingerprint });
  assert.equal(round.email[0].status, 'unverified');
});
When('I check the request after a restart', async function () {
  await this.review.close();
  this.review = this.fixture.restart();
  this.subscriptions = this.startSubscriptions();
  this.inspected = await this.subscriptions.inspect(this.unsubscribeRef);
  assert.equal(this.inspected.status, 'request_sent');
});
Then('the first issue has one recorded attempt and the second still needs a decision', async function () {
  await assert.rejects(this.subscriptions.apply({ ...this.unsubscribeRef, fingerprint: this.candidate.fingerprint }), /changed/);
  assert.deepEqual(this.unsubscribeWrites, [bulletin.id]);
  assert.equal(this.subscriptions.view().email.find(entry => entry.emailId === correction.id).status, 'discovered');
  await this.review.recheck();
  assert.deepEqual(this.fixture.archives, []);
});
When('I close the first request after checking the original', async function () {
  await this.subscriptions.close({ ...this.unsubscribeRef, proof: this.inspected.recoveryProof });
});
Then('the first issue still has other unresolved review work', async function () {
  assert.deepEqual(this.fixture.archives, []);
  assert.equal(this.subscriptions.view().email[0].status, 'kept');
  assert.ok(this.review.view().decisions.every(item => item.state === 'open'));
});
