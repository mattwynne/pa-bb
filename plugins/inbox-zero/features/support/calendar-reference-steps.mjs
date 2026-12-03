import { Given, When, Then, After } from '@cucumber/cucumber';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { referenceCalendarService } from '../../reference-calendar.ts';
import { fixture, accountId, folder, bulletin } from './fixture.mjs';

const origin = '2026-12-10T18:00:00';
const correct = '2026-12-10T19:00:00';
const different = '2026-12-10T20:30:00';
const invitation = { eventId: 'event-school', calendarId: 'school', calendarName: 'School',
  title: 'School concert', start: origin, timeZone: 'America/Vancouver', duration: 'PT1H', attendeeCount: 3 };
const target = { vaultId: 'fixture', path: 'Reference/School.md', heading: 'Concert' };
const sourceText = 'Concert begins at 6 p.m.';
const proposedText = 'Concert begins at 7 p.m.';
const signature = text => createHash('sha256').update(text).digest('hex');

Given('a reviewed school invitation and an existing school reference', async function () {
  const fx = this.calendarFixture = fixture({ durable: true });
  fx.options.findings = [{ summary: 'Concert time correction', sourceIds: [bulletin.id] }];
  let note = sourceText + '\n\nKeep the venue details.\n';
  let event = invitation;
  const receipts = new Map();
  let writes = 0;
  const ports = {
    ...fx.ports,
    async find({ accountId: observed, emailId }) {
      assert.equal(observed, accountId); assert.equal(emailId, bulletin.id);
      return { invitationUrl: bulletin.url, events: [event], incomplete: false };
    },
    async event({ accountId: observed, emailId, calendarId, eventId }) {
      assert.deepEqual([observed, emailId, calendarId, eventId], [accountId, bulletin.id, invitation.calendarId, invitation.eventId]);
      return { invitationUrl: bulletin.url, event, incomplete: false };
    },
    async readNote(input) { assert.deepEqual(input, target); return { text: note, hash: signature(note) }; },
    async noteReceipt(input, operationId) {
      assert.deepEqual(input, target); return { hash: signature(note), receipt: receipts.get(operationId) ?? null };
    },
    async writeNote({ expectedHash, operationId, text, ...input }) {
      assert.deepEqual(input, target);
      assert.equal(expectedHash, signature(note)); assert.equal(receipts.has(operationId), false);
      writes++;
      note = text;
      receipts.set(operationId, 'saved_locally_pending_sync');
      return { outcome: 'saved_locally_pending_sync', operationId };
    },
  };
  this.setEventTime = start => { event = { ...event, start }; };
  this.noteEvidence = () => ({ note, writes });
  this.restartCalendar = () => {
    this.calendarReview = fx.restart();
    this.calendar = referenceCalendarService(fx.store, this.calendarReview.withReviewLock,
      ports, this.calendarReview.resumeCalendarReferenceArchives);
  };
  this.restartCalendar();
  await this.calendarReview.start({ accountId, mailboxId: folder, order: 'oldest' });
  await this.calendarReview.untilIdle();
});

When('I approve its exact time correction and reference update together', async function () {
  const { id, revision } = this.calendarReview.view().decisions[0];
  const input = { id, revision, emailId: bulletin.id, eventId: invitation.eventId, calendarId: invitation.calendarId,
    query: invitation.title, window: { after: '2026-12-10T07:00:00Z', before: '2026-12-12T07:00:00Z' },
    proposedStart: correct, note: { ...target, oldText: sourceText, text: proposedText } };
  const results = await this.calendar.find(input);
  assert.equal(results.events.length, 1);
  const preview = await this.calendar.preview(input);
  assert.deepEqual([preview.invitation.url, preview.event.start, preview.proposedStart, preview.event.attendeeCount],
    [bulletin.url, origin, correct, 3]);
  this.approvedCalendar = await this.calendar.approve({ ...input, token: preview.token });
});

Then('the reference is saved once and the invitation remains in its folder', function () {
  assert.equal(this.approvedCalendar.referenceStatus, 'verified');
  assert.equal(this.approvedCalendar.calendarStatus, 'waiting');
  assert.deepEqual(this.noteEvidence(), {
    writes: 1, note: proposedText + ' [Email 1](' + bulletin.url + ')\n\nKeep the venue details.\n',
  });
  assert.deepEqual(this.calendarFixture.archives, []);
});

When('I finish the proposed change on the same Fastmail event and check after restart', async function () {
  this.setEventTime(correct);
  await this.calendarReview.close();
  this.restartCalendar();
  await this.calendarReview.recover();
  assert.deepEqual(this.calendarFixture.archives, []);
  this.approvedCalendar = await this.calendar.check(this.approvedCalendar.operationId);
});

Then('the calendar time is verified and the eligible invitation is archived', async function () {
  assert.deepEqual([this.approvedCalendar.referenceStatus, this.approvedCalendar.calendarStatus], ['verified', 'verified']);
  assert.deepEqual(this.calendarFixture.archives, [bulletin.id]);
  await this.calendar.check(this.approvedCalendar.operationId);
  assert.deepEqual(this.calendarFixture.archives, [bulletin.id]);
  assert.equal(this.noteEvidence().writes, 1);
});

When('Fastmail shows a different saved time on the same event', async function () {
  this.setEventTime(different);
  this.approvedCalendar = await this.calendar.check(this.approvedCalendar.operationId);
});

Then('I see the proposed and observed times with the verified reference', function () {
  assert.equal(this.approvedCalendar.referenceStatus, 'verified');
  assert.equal(this.approvedCalendar.calendarStatus, 'different');
  assert.equal(this.approvedCalendar.preview.proposedStart, correct);
  assert.equal(this.approvedCalendar.observed.start, different);
  assert.equal(this.noteEvidence().writes, 1);
});

Then('no invitation has been archived', function () {
  assert.deepEqual(this.calendarFixture.archives, []);
});

After(async function () {
  await this.calendarReview?.close();
  this.calendarFixture?.close();
});

When('I close the partial attempt and reopen Inbox Zero', async function () {
  const { operationId, recoveryProof } = this.approvedCalendar;
  assert.ok(recoveryProof);
  const closed = await this.calendar.close(operationId, recoveryProof);
  assert.equal(closed.closed, true);
  assert.equal(closed.referenceStatus, 'verified');
  await this.calendarReview.close();
  this.restartCalendar();
  await this.calendarReview.recover();
  assert.match(this.calendarReview.view().decisions[0].uncertainty, /kept out of automatic archive/);
});

When('I resolve the remaining decision with the original kept', async function () {
  const pending = this.calendar.closedEntry(this.approvedCalendar.operationId);
  assert.equal(pending.referenceStatus, 'verified');
  const settled = await this.calendar.resolveKept(pending.operationId);
  assert.equal(settled.referenceStatus, 'verified');
  assert.ok(settled.resolvedRevision);
});

Then('the verified note stays saved once and the kept invitation is outside automatic archive', async function () {
  await this.calendarReview.recheck();
  const decision = this.calendarReview.view().decisions[0];
  assert.equal(decision.state, 'settled');
  assert.equal(decision.keptAfterCalendar, true);
  assert.equal(this.noteEvidence().writes, 1);
  assert.deepEqual(this.calendarFixture.archives, []);
});
