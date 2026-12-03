import assert from 'node:assert/strict';
import test from 'node:test';
import { applyInboxZeroEvent, applyInboxZeroRouting, commandProof, inboxZeroEventState, inboxZeroRouting } from '../inbox-zero-commands.ts';

const sender = 'events@example.org';
const secondAddress = 'alternate@example.org';
const guest = { email: 'guest@example.org' };
const accountOwner = { email: 'organizer@example.org', roles: { owner: true } };
const payload = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

test('Fastmail event approval checks the exact state and verifies all requested invitee addresses', async () => {
  let writes = 0;
  let rows = [];
  let hideParticipants = true;
  const before = '2026-12-12T07:00:00Z', after = '2026-12-09T07:00:00Z';
  const readQuery = { query: 'Harbour count', windows: [{ after, before }] };
  const call = async (method, input) => {
    if (method === 'list_calendars') return payload([{ id: 'C1', name: 'Work' }]);
    if (method === 'search_events') return payload(rows);
    assert.equal(method, 'create_event');
    assert.deepEqual(input.participants, [guest]);
    writes++;
    rows = [{ id: 'E1', title: input.title, start: input.start, duration: input.duration, timeZone: input.timeZone,
      calendarIds: { [input.calendarId]: true }, ...(hideParticipants ? {} : { participants: [accountOwner, guest] }) }];
    return payload({ id: 'E1' });
  };
  const read = () => inboxZeroEventState(call, readQuery, new Set(['create_event']));
  const input = { expected: commandProof(await read()), calendarId: 'C1', title: readQuery.query, start: '2026-12-10T10:00:00',
    duration: 'PT1H', timeZone: 'America/Vancouver', participants: [guest] };
  assert.equal((await applyInboxZeroEvent(call, read, { ...input, expected: '0'.repeat(64) })).state, 'changed');
  assert.equal(writes, 0);
  assert.deepEqual(await applyInboxZeroEvent(call, read, input), { state: 'uncertain', eventId: 'E1' });
  assert.equal(writes, 1);
  rows = [];
  hideParticipants = false;
  assert.deepEqual(await applyInboxZeroEvent(call, read, input), { state: 'confirmed', eventId: 'E1' });
  assert.equal(writes, 2);
});

test('contact creation and Feed routing verify whole-contact effects and preserve other groups', async () => {
  const candidates = [{ uid: 'feed', name: 'Feed' }, { uid: 'paperwork', name: 'Paperwork' }, { uid: 'friends', name: 'Friends' }];
  let created = false, added = false, changedDuringCreate = false;
  const call = async (method, input) => {
    if (method === 'search_contacts') return payload({ hasMore: false, results: created ? [
      { id: 'MCP1', name: 'Harbour', emails: changedDuringCreate ? [sender, secondAddress] : [sender] },
    ] : [] });
    assert.equal(method, 'create_contact');
    assert.deepEqual(input.emails, [sender]);
    created = true;
    return payload({ id: 'MCP1' });
  };
  const book = {
    async findExactContacts() { return created ? [{ uid: 'DAV1', name: 'Harbour', emails: changedDuringCreate ? [sender, secondAddress] : [sender],
      groupUids: added ? ['feed'] : [], compatibleGroupUids: ['feed', 'paperwork', 'friends'] }] : []; },
    async execute(input) {
      if (input.action === 'list') return { groups: candidates, truncated: false };
      assert.equal(input.group, 'feed');
      assert.equal(input.contactUid, 'DAV1');
      assert.equal(input.apply, true);
      assert.deepEqual(input.expectedContact.emails, [sender]);
      assert.deepEqual(input.expectedGroups, []);
      added = true;
      return { verified: true };
    },
  };
  const read = () => inboxZeroRouting(call, book, sender, true);
  const before = await read();
  assert.equal(before.contact, null);
  assert.deepEqual(before.candidates.map(group => group.name).sort(), ['Feed', 'Paperwork']);
  assert.deepEqual(await applyInboxZeroRouting(call, book, read, { group: 'Feed', name: 'Harbour', expected: before.proof }), { state: 'confirmed' });
  assert.deepEqual((await read()).groups.map(group => group.uid), ['feed']);
  created = false;
  added = false;
  changedDuringCreate = true;
  assert.deepEqual(await applyInboxZeroRouting(call, book, read, { group: 'Feed', name: 'Harbour', expected: before.proof }), { state: 'uncertain' });
  assert.equal(created, true);
  assert.equal(added, false);
});
