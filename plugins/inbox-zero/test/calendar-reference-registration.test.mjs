import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { registerCalendarReference } from '../reference-calendar-registration.ts';
import { accountId, bulletin, folder, fixture } from '../features/support/fixture.mjs';

test('agent confirms the exact existing event and reference before any write', async () => {
  const fx = fixture({ durable: true });
  fx.options.findings = [{ summary: 'Correct the existing event', sourceIds: [bulletin.id] }];
  const review = fx.restart();
  await review.start({ accountId, mailboxId: folder, order: 'oldest' });
  await review.untilIdle();
  const target = { vaultId: 'fixture', path: 'Life/Reference/Concert.md', heading: 'Concert' };
  const event = { eventId: 'existing', calendarId: 'school', calendarName: 'School', title: 'Concert',
    start: '2026-12-10T18:00:00', timeZone: 'America/Vancouver', duration: 'PT1H', attendeeCount: 1 };
  let text = 'Keep the existing reference.';
  const hash = () => createHash('sha256').update(text).digest('hex');
  let allowed = false, saved, tool;
  const handlers = {};
  registerCalendarReference({
    sdk: { plugins: { async callRpc({ pluginId, method, input }) {
      if (method === 'inboxZeroCalendarRead') {
        assert.equal(pluginId, 'fastmail');
        assert.deepEqual([input.accountId, input.emailId, input.eventId, input.calendarId],
          [accountId, bulletin.id, event.eventId, event.calendarId]);
        return { invitationUrl: bulletin.url, event, incomplete: false };
      }
      assert.equal(pluginId, 'obsidian');
      if (method === 'readNoteSection') {
        assert.deepEqual(input, target);
        return { hash: hash(), text };
      }
      if (method === 'writeNoteSection') {
        assert.equal(allowed, true); assert.equal(saved, undefined);
        assert.equal(input.expectedHash, hash());
        assert.deepEqual([input.vaultId, input.path], [target.vaultId, target.path]);
        saved = input.operationId; text = input.text;
        return { operationId: saved, outcome: 'saved_locally_pending_sync' };
      }
      assert.equal(method, 'noteEvidence');
      assert.deepEqual(input, { vaultId: target.vaultId, path: target.path, operationId: saved });
      return { hash: hash(), receipt: 'saved_locally_pending_sync' };
    } } },
    rpc: { register(_, operations) { Object.assign(handlers, operations); } },
    agents: { registerTool(value) { tool = value; } },
    ui: { async requestInput({ rendererId, payload }) {
      assert.equal(rendererId, 'confirm-calendar-reference');
      assert.equal(payload.kind, 'approve');
      assert.deepEqual(payload.preview.event, event);
      assert.equal(payload.preview.invitation.url, bulletin.url);
      assert.equal(payload.preview.proposedStart, '2026-12-10T19:00:00');
      assert.equal(payload.preview.note.text, 'Concert now starts at seven.');
      return allowed ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
    } },
  }, fx.store, review, fx.ports, AbortSignal.timeout(5000));
  try {
    const { id, revision } = review.view().decisions[0];
    const change = { id, revision, emailId: bulletin.id, eventId: event.eventId, calendarId: event.calendarId,
      query: 'Concert', window: { after: '2026-12-10T07:00:00Z', before: '2026-12-12T07:00:00Z' },
      proposedStart: '2026-12-10T19:00', note: { ...target, vaultId: 'fixture/Life', path: 'Reference/Concert.md', text: 'Concert now starts at seven.' } };
    const approve = async () => JSON.parse(await tool.execute({ operation: 'approve', change },
      { threadId: 'thr_fixture', signal: AbortSignal.timeout(5000) }));
    assert.throws(() => handlers.calendarReferenceList(null, { experimental_caller: { kind: 'plugin' } }), /Open the Inbox Zero/);
    assert.deepEqual(await approve(), { status: 'cancelled' });
    assert.equal(saved, undefined);
    allowed = true;
    const pending = await approve();
    assert.equal(pending.referenceStatus, 'verified');
    assert.equal(pending.calendarStatus, 'waiting');
    assert.equal(pending.operationId, saved);
    const listed = handlers.calendarReferenceList(null, { experimental_caller: { kind: 'client' } });
    assert.equal(listed.entries[0].operationId, saved);
    assert.deepEqual(fx.archives, []);
  } finally { await review.close(); fx.close(); }
});

test('reference suggestions scope the inventory and use its exact returned note path', async () => {
  const { reviewAdapters } = await import('../review-adapters.ts');
  const path = 'Life/Reference/Concert.md';
  const hint = { title: 'Concert', heading: 'Date', text: 'New time' };
  for (const [selection, folder, root] of [
    ['one/Life', 'Reference', 'Life'], ['one/Life', 'Life/Reference', 'Life'], ['one', 'Life/Reference', ''],
  ]) {
    const bb = { log: { warn: assert.fail }, sdk: { plugins: { async callRpc({ method, input }) {
      if (method === 'inboxZeroCalendarFind') return { invitationUrl: bulletin.url, incomplete: false, events: [] };
      if (method === 'vaultInventory') {
        assert.deepEqual(input, { vaultId: 'one', root, folders: ['Life/Reference'], fields: [] });
        return { source: { vaultId: 'one' }, notes: [{ path, malformed: false }], incomplete: false };
      }
      assert.equal(method, 'readNoteSection');
      assert.deepEqual(input, { vaultId: 'one', path, heading: 'Date' });
      return { hash: 'a'.repeat(64), text: 'Existing reference' };
    } } } };
    const { ports } = reviewAdapters(bb, AbortSignal.timeout(5000), undefined,
      async () => ({ vaultId: selection, referenceFolder: folder }));
    const suggestion = await ports.suggestCalendar(accountId, { hints: { reference: hint,
      calendar: { title: 'Concert', proposedStart: '2026-12-10T19:00' } } }, bulletin);
    assert.deepEqual(suggestion.note, { vaultId: selection, path, heading: hint.heading, text: hint.text });
  }
});

for (const kind of ['calendar', 'reference']) {
  test(kind + ' can be approved and verified independently', async () => {
    const { referenceCalendarService } = await import('../reference-calendar.ts');
    const fx = fixture();
    fx.options.findings = [{ summary: 'Update the school record', sourceIds: [bulletin.id] }];
    const review = fx.restart();
    await review.start({ accountId, mailboxId: folder, order: 'oldest' });
    await review.untilIdle();
    const decision = review.view().decisions[0];
    const event = { eventId: 'concert', calendarId: 'school', calendarName: 'School', title: 'Concert',
      start: '2026-12-10T18:00:00', timeZone: 'America/Vancouver', duration: 'PT1H', attendeeCount: 0 };
    let start = event.start, text = 'Old time', operationId;
    const hash = () => createHash('sha256').update(text).digest('hex');
    const change = { id: decision.id, revision: decision.revision, emailId: bulletin.id, ...(kind === 'calendar' ? {
      eventId: event.eventId, calendarId: event.calendarId, query: 'Concert',
      window: { after: '2026-12-10T07:00:00Z', before: '2026-12-12T07:00:00Z' }, proposedStart: '2026-12-10T19:00',
    } : { note: { vaultId: 'synthetic', path: 'School.md', heading: 'Concert', oldText: 'Old time', text: 'New time' } }) };
    const service = referenceCalendarService(fx.store, review.withReviewLock, {
      ...fx.ports,
      async event() {
        assert.equal(kind, 'calendar');
        return { event: { ...event, start }, invitationUrl: bulletin.url, incomplete: false };
      },
      async readNote() { assert.equal(kind, 'reference'); return { hash: hash(), text }; },
      async writeNote(input) {
        assert.equal(kind, 'reference');
        assert.equal(input.expectedHash, hash());
        text = input.text;
        operationId = input.operationId;
        return { outcome: 'saved_locally_pending_sync', operationId };
      },
      async noteReceipt(_, id) {
        assert.equal(kind, 'reference');
        assert.equal(id, operationId);
        return { hash: hash(), receipt: 'saved_locally_pending_sync' };
      },
    }, review.resumeCalendarReferenceArchives);
    try {
      const preview = await service.preview(change);
      assert.equal(Boolean(preview.event), kind === 'calendar');
      assert.equal(Boolean(preview.note), kind === 'reference');
      assert.deepEqual(fx.archives, []);
      const result = await service.approve({ ...change, token: preview.token });
      if (kind === 'calendar') {
        assert.equal(result.referenceStatus, 'not_requested');
        assert.equal(result.calendarStatus, 'waiting');
        assert.deepEqual(fx.archives, []);
        start = '2026-12-10T19:00:00';
        assert.equal((await service.check(result.operationId)).calendarStatus, 'verified');
      } else {
        assert.equal(result.calendarStatus, 'not_requested');
        assert.equal(result.referenceStatus, 'verified');
        assert.ok(text.includes(bulletin.url));
      }
      assert.deepEqual(fx.archives, [bulletin.id]);
    } finally { await review.close(); }
  });
}
