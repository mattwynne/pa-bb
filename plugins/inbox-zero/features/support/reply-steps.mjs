import { Given, When, Then, After } from '@cucumber/cucumber';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { replyService } from '../../reply.ts';
import { fixture, accountId, folder, bulletin, target } from './fixture.mjs';

const sender = 'teacher@example.org';
const rfc = 'incoming@example.org';
const sent = { id: 'Msentreply', rfcId: 'sent@example.org', receivedAt: '2026-12-08T19:00:00Z', subject: 'Concert time reply',
  copyKey: 'f'.repeat(64), url: 'https://app.fastmail.com/mail/Archive/Tschool.Msentreply?u=10203040' };
const unrelated = { id: 'Mothertopic', rfcId: 'other@example.org', receivedAt: '2026-12-08T19:08:00Z', subject: 'Another outgoing message',
  copyKey: 'e'.repeat(64), url: 'https://app.fastmail.com/mail/Archive/Tschool.Mothertopic?u=10203040' };
const answer = (id, subject, rfcId) => ({ id, subject, rfcId, copyKey: sha(rfcId), receivedAt: '2026-12-09T19:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/Tschool.' + id + '?u=10203040' });
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const promise = answer('Mpromise', 'I will text Wednesday', 'promise@example.org');
const yes = answer('Mconfirmed', 'Confirmed at seven', 'confirmed@example.org');
const copied = (mail, id) => ({ ...mail, id, url: mail.url.replace(mail.id, id) });

async function captureReply(sentBeforeCapture = false) {
  const fx = this.replyFixture = fixture({ durable: true });
  fx.options.findings = [{ summary: 'Reply about the concert', sourceIds: [bulletin.id] }];
  const receipts = new Map(), note = [];
  const outgoing = sentBeforeCapture ? [{ ...sent, parent: rfc, receivedAt: '2026-11-02T13:00:00Z' }] : [];
  const input = this.replyProvider = { outgoing, responses: [], drafts: [], draftCalls: 0 };
  const identity = 'c'.repeat(64);
  const effects = [];
  const ports = {
    diagnose() {},
    async source({ emailId }) {
      const item = emailId === bulletin.id ? { ...bulletin, rfcId: rfc } : input.responses.find(item => item.id === emailId);
      return { ...item, correspondent: sender, identity, mailboxIds: fx.mail.get(emailId) ?? ['Inbox'] };
    },
    async trace({ accountId: account, emailId, since }) {
      assert.deepEqual([account, emailId], [accountId, bulletin.id]);
      assert.equal(since, bulletin.receivedAt);
      const exact = input.outgoing.filter(item => item.parent === rfc && item.receivedAt >= since).map(({ parent, ...record }) => record);
      return { drafts: input.drafts, sent: exact, responses: exact.length ? input.responses : [], incomplete: false };
    },
    async draft({ accountId: account, emailId, body }) {
      assert.ok(input.draftOutcome, 'User sends this reply from their own client unless they approved a draft');
      assert.deepEqual([account, emailId, body], [accountId, bulletin.id, 'Could you confirm the concert time?']);
      input.draftCalls++;
      if (input.draftOutcome === 'uncertain') return { outcome: 'uncertain', confirmedDraftId: null };
      const draft = { ...sent, id: 'Mdraft', url: 'https://app.fastmail.com/mail/Archive/Tschool.Mdraft?u=10203040',
        receivedAt: '2026-12-08T18:30:00Z' };
      input.drafts = [draft];
      return { outcome: 'confirmed', confirmedDraftId: draft.id };
    },
    async readNote() { return { version: sha(note), actions: note.map((item, index) => ({ ...item, line: index + 1 })) }; },
    async noteReceipt(_, id) { return { hash: sha(note), receipt: receipts.get(id) ?? null }; },
    async contexts(source) { assert.equal(source, target.source); return ['Waiting For']; },
    async changeNote(_, id, change) {
      assert.equal(receipts.has(id), false);
      effects.push(change);
      if (change.operation === 'add') note.push({ text: change.text, status: 'todo' });
      else {
        assert.equal(change.version, sha(note));
        Object.assign(note[change.line - 1], { status: change.status, ...(change.text ? { text: change.text } : {}) });
      }
      receipts.set(id, 'saved_locally_pending_sync');
      return { outcome: 'saved_locally_pending_sync' };
    },
  };
  this.replyNote = { note, effects,
    waitingReview: () => note.filter(action => action.status !== 'done' && action.text.endsWith('[[Contexts/Waiting For]]')) };
  this.restartReply = () => {
    this.replyReview = fx.restart();
    this.replies = replyService(fx.store, this.replyReview.withReviewLock, ports, this.replyReview.resumeCalendarReferenceArchives);
  };
  this.restartReply();
  await this.replyReview.start({ accountId, mailboxId: folder, order: 'oldest' });
  await this.replyReview.untilIdle();
  const { id, revision } = this.replyReview.view().decisions[0];
  const requested = { id, revision, emailId: bulletin.id, target, label: 'Reply to the teacher',
    waitFor: 'Get the confirmed concert time' };
  const preview = await this.replies.preview(requested);
  const captured = await this.replies.approve({ ...requested, proof: preview.proof });
  this.replyId = captured.operationId;
  assert.equal(captured.actionStatus, 'todo');
  assert.deepEqual(fx.archives, [bulletin.id]);
}
Given('a captured reply whose incoming original was already archived', function () { return captureReply.call(this); });
Given('I capture an incoming email that I already replied to from my own client', function () { return captureReply.call(this, true); });

When('I reply from my own mail client and Fastmail lists duplicate copies and an unrelated outgoing email', function () {
  this.replyProvider.outgoing = [{ ...unrelated, parent: 'other-message@example.org' }, { ...copied(sent, 'Mzzcopy'), parent: rfc }, { ...sent, parent: rfc }];
});
When('Inbox Zero checks the same provider observations after restart', async function () {
  await this.replies.checkTracked();
  await this.replyReview.close();
  this.restartReply();
  await this.replyReview.recover();
  await this.replies.checkTracked();
  await this.replies.check(this.replyId);
});
Then('only the corresponding reply completes its action and creates one Waiting For item', function () {
  const entry = this.replies.list().entries[0];
  assert.equal(entry.sent.id, sent.id);
  assert.equal(entry.actionStatus, 'done');
  assert.equal(entry.waitingStatus, 'open');
  assert.equal(this.replyNote.note.length, 2);
  assert.equal(this.replyNote.note.filter(item => item.text.endsWith('[[Contexts/Waiting For]]')).length, 1);
  assert.equal(this.replyNote.effects.filter(effect => effect.operation === 'add').length, 2);
});
When('I review a promise to text the time on Wednesday', async function () {
  this.replyProvider.responses = [promise, copied(promise, 'Mzzpromise')];
  await this.replies.classify(this.replyId, promise.id, {
    kind: 'promise', due: '2026-12-09', summary: 'The teacher will text the time Wednesday',
  });
});
Then('Inbox Zero shows a neutral promise date and GTD Waiting For has the dated follow-up', function () {
  const entry = this.replies.list().entries[0];
  assert.equal(entry.waitingStatus, 'promise');
  assert.equal(Object.hasOwn(entry.promise, 'missed'), false);
  assert.equal(entry.messages.responses.length, 1);
  assert.equal(this.replyNote.note.length, 2);
  const waiting = this.replyNote.waitingReview();
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].status, 'todo');
  assert.match(waiting[0].text, /Promised by 2026-12-09.*Contexts\/Waiting For/);
});
When('I review the verified reply that confirms the actual time', async function () {
  this.replyProvider.responses = [promise, yes];
  await this.replies.classify(this.replyId, yes.id, {
    kind: 'confirmed_time', time: '2026-12-10T19:00', summary: 'The teacher confirmed 7 p.m.',
  });
  await this.replies.check(this.replyId);
});
Then('the same Waiting For item is complete and a separate calendar suggestion is visible', function () {
  const entry = this.replies.list().entries[0];
  assert.equal(entry.waitingStatus, 'fulfilled');
  assert.equal(this.replyNote.note.length, 2);
  assert.deepEqual(this.replyNote.waitingReview(), []);
  assert.ok(this.replyNote.note.every(action => action.status === 'done'));
  assert.equal(entry.confirmedTime.email.url, yes.url);
  const suggestion = this.replyFixture.store.read().decisions[entry.confirmedTime.decisionId];
  assert.deepEqual([suggestion.state, suggestion.sourceIds], ['open', [yes.id]]);
  assert.match(suggestion.uncertainty, /2026-12-10 19:00/);
});
After(async function () {
  await this.replyReview?.close();
  this.replyFixture?.close();
});

When('I approve a Fastmail reply draft', async function () {
  this.replyProvider.draftOutcome = 'confirmed';
  await this.replies.start(this.replyId, 'Could you confirm the concert time?');
});
Then('the linked action is In Progress and the verified draft is available', function () {
  const item = this.replies.list().entries[0];
  assert.equal(item.actionStatus, 'in_progress');
  assert.equal(item.draftStatus, 'ready');
  assert.equal(item.draft.id, 'Mdraft');
  assert.equal(item.sent, undefined);
});
Then('the draft is still ready without a second save after restart', async function () {
  await this.replyReview.close();
  this.restartReply();
  const item = await this.replies.check(this.replyId);
  assert.equal(item.draftStatus, 'ready');
  assert.equal(this.replyProvider.draftCalls, 1);
});
When('another outgoing message also replies directly to the source', async function () {
  this.replyProvider.outgoing = [{ ...unrelated, parent: rfc }, { ...sent, parent: rfc }];
  await this.replies.checkTracked();
});
Then('the two sent candidates are visible and neither completes the action', function () {
  const item = this.replies.list().entries[0];
  assert.equal(item.actionStatus, 'todo');
  assert.equal(item.messages.sent.length, 2);
  assert.equal(item.sent, undefined);
  assert.equal(this.replyNote.note.length, 1);
});
When('I select the corresponding verified sent reply', async function () {
  await this.replies.selectSent(this.replyId, sent.id, sent.copyKey);
});
When('the approved draft response is lost', async function () {
  this.replyProvider.draftOutcome = 'uncertain';
  await this.replies.start(this.replyId, 'Could you confirm the concert time?');
});
Then('checking the same draft after restart sends no additional draft request', async function () {
  await this.replyReview.close();
  this.restartReply();
  const item = await this.replies.check(this.replyId);
  assert.equal(item.draftStatus, 'uncertain');
  assert.equal(item.sent, undefined);
  assert.equal(this.replyProvider.draftCalls, 1);
});
When('Fastmail observes the verified send {string}', async function (visibility) {
  if (visibility === 'after the draft appears') {
    this.replyProvider.drafts = [copied(sent, 'Mdraft')];
    assert.equal((await this.replies.check(this.replyId)).draftStatus, 'ready');
  }
  this.replyProvider.drafts = [];
  this.replyProvider.outgoing = [{ ...sent, parent: rfc }];
  await this.replies.checkTracked();
  assert.equal(this.replyProvider.draftCalls, 1);
});
