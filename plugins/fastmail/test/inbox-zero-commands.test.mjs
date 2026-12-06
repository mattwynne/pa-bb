import assert from 'node:assert/strict';
import test from 'node:test';
import { applyInboxZeroContactAddress, applyInboxZeroEvent, applyInboxZeroInvite, applyInboxZeroRouting, commandProof,
  inboxZeroContactAddress, inboxZeroEventState, inboxZeroInviteState, inboxZeroRouting } from '../inbox-zero-commands.ts';

const sender = 'events@example.org';
const secondAddress = 'alternate@example.org';
const guest = { email: 'guest@example.org' };
const accountOwner = { email: 'organizer@example.org', roles: { owner: true } };
const payload = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

const addressTarget = { accountId: 'u12345678', emailId: 'M1', contactId: 'C1', existingAddress: 'alex.old@example.com' };
const newAddress = 'alex.new@example.com';
function contactAddressFixture() {
  const contact = { id: 'C1', kind: 'individual', name: 'Alex Rivera', emails: [{ email: addressTarget.existingAddress }],
    notes: 'Preserve this note', phones: ['+1 555 0100'] };
  const contacts = [contact];
  const writes = [];
  const diagnostics = [];
  let behavior;
  const call = async (method, input) => {
    if (method === 'search_contacts') {
      assert.deepEqual(input, { query: input.query, limit: 50 });
      assert.ok([addressTarget.existingAddress, newAddress].includes(input.query));
      return payload({ results: contacts.filter(row => row.emails.some(address => address.email.toLowerCase() === input.query)),
        hasMore: behavior === 'incomplete' });
    }
    assert.equal(method, 'update_contact');
    writes.push(input);
    if (behavior === 'refused') return { ...payload('PRIVATE_SENTINEL'), isError: true };
    contact.emails.push({ email: input.addEmails[0] });
    if (behavior === 'lost_reply') throw new Error('PRIVATE_SENTINEL');
    if (behavior === 'removed_old_address') contact.emails.shift();
    return payload({ id: input.id });
  };
  const read = (canUpdate = true) => inboxZeroContactAddress(call, addressTarget, newAddress, canUpdate);
  return { contact, contacts, read, writes, diagnostics, use: value => { behavior = value; },
    apply: expected => applyInboxZeroContactAddress(call, read, { ...addressTarget, expected }, (...fields) => diagnostics.push(fields)) };
}

test('approved contact address sends one delta and verifies the exact record, even after a lost response', async () => {
  for (const behavior of [undefined, 'lost_reply']) {
    const fixture = contactAddressFixture();
    const before = structuredClone(fixture.contact);
    const state = await fixture.read();
    assert.equal(state.status, 'ready');
    assert.deepEqual(state.target, { name: 'Alex Rivera' });
    assert.equal(state.sender, newAddress);
    assert.equal((await fixture.read(false)).status, 'unavailable');
    fixture.use(behavior);
    assert.deepEqual(await fixture.apply(state.proof), { state: 'confirmed' });
    assert.deepEqual(fixture.writes, [{ id: 'C1', addEmails: [newAddress] }]);
    assert.deepEqual(fixture.contact, { ...before, emails: [...before.emails, { email: newAddress }] });
    assert.equal((await fixture.read()).status, 'already_present');
    assert.deepEqual(await fixture.apply(state.proof), { state: 'already_present' });
    assert.equal(fixture.writes.length, 1);
    assert.deepEqual(fixture.diagnostics, behavior ? [['inbox_zero_contact_address_write', 'unavailable']] : []);
  }
});

test('contact address approval refuses ambiguous, changed, missing or incomplete contact evidence', async () => {
  for (const change of ['duplicate', 'vanished', 'replaced', 'renamed', 'incomplete', 'address_in_use']) {
    const fixture = contactAddressFixture();
    const { proof } = await fixture.read();
    if (change === 'duplicate') fixture.contacts.push({ ...fixture.contact, id: 'C2' });
    if (change === 'vanished') fixture.contacts.pop();
    if (change === 'replaced') fixture.contact.id = 'C2';
    if (change === 'renamed') fixture.contact.name = 'Different Contact';
    if (change === 'incomplete') fixture.use('incomplete');
    if (change === 'address_in_use') fixture.contacts.push({ ...fixture.contact, id: 'C2', emails: [{ email: newAddress }] });
    assert.deepEqual(await fixture.apply(proof), { state: change === 'incomplete' ? 'failed' : 'changed' }, change);
    assert.deepEqual(fixture.writes, [], change);
  }
});

test('unverified contact address writes are never retried and report bounded diagnostics', async () => {
  for (const behavior of ['refused', 'removed_old_address']) {
    const fixture = contactAddressFixture();
    const { proof } = await fixture.read();
    fixture.use(behavior);
    assert.deepEqual(await fixture.apply(proof), { state: 'uncertain' });
    assert.equal(fixture.writes.length, 1);
    assert.deepEqual(fixture.diagnostics, [
      ...(behavior === 'refused' ? [['inbox_zero_contact_address_write', 'tool_error']] : []),
      ['inbox_zero_contact_address_readback', 'unverified'],
    ]);
  }
});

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

test('Fastmail verifies a calendar description on the exact created event', async () => {
  for (const keepDescription of [true, false]) {
    const query = { query: 'Museum ticket', windows: [{ after: '2026-12-09T07:00:00Z', before: '2026-12-12T07:00:00Z' }] };
    const target = { calendarId: 'C1' };
    const capabilities = new Set(['create_event']);
    const description = 'Open ticket email in Fastmail\nhttps://app.fastmail.com/mail/Archive/T1.Mticket?u=12345678';
    const rows = [];
    let writes = 0;
    const call = async (method, input) => {
      if (method === 'list_calendars') return payload([{ id: 'C1', name: 'Personal' }]);
      if (method === 'search_events') return payload(rows);
      assert.equal(method, 'create_event');
      assert.equal(input.description, description);
      writes++;
      rows.push({ ...input, id: 'E1', calendarIds: { C1: true }, participants: [],
        description: keepDescription ? description : undefined });
      // An identical link on another event cannot satisfy the read-back.
      rows.push({ ...input, id: 'E2', calendarIds: { C1: true }, participants: [] });
      return payload({ id: 'E1' });
    };
    const read = () => inboxZeroEventState(call, query, capabilities, target);
    const result = await applyInboxZeroEvent(call, read, { ...target, expected: commandProof(await read()), description,
      title: query.query, start: '2026-12-10T10:00:00', duration: 'PT1H', timeZone: 'America/Vancouver', participants: [] },
    undefined, eventId => inboxZeroEventState(call, query, capabilities, { ...target, eventId }, true));
    assert.deepEqual(result, { state: keepDescription ? 'confirmed' : 'uncertain', eventId: 'E1' });
    assert.equal(writes, 1);
  }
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

test('an invitation is answered only as the exact invited Fastmail identity and read back without duplicates', async () => {
  const invited = 'me@example.org';
  let status = 'needs-action';
  let identities = [{ email: invited }, { email: '*@example.net' }];
  const replies = [];
  const windows = [{ after: '2026-12-01T00:00:00Z', before: '2026-12-20T00:00:00Z' }];
  const event = () => ({ id: 'E1', title: 'Planning', calendarIds: { C1: true }, start: '2026-12-10T10:00:00',
    timeZone: 'America/Vancouver', duration: 'PT1H', participants: [{ email: 'host@example.org', roles: { owner: true }, status: '' },
      { email: invited, status, roles: { attendee: true } }] });
  const call = async (method, input) => {
    if (method === 'list_identities') return payload(identities);
    if (method === 'search_events') return payload([event()]);
    assert.equal(method, 'rsvp_event');
    replies.push(input);
    if (!input.lost) status = input.status;
    return payload({ id: input.id });
  };
  const target = { query: 'Planning', windows, calendarId: 'C1', eventId: 'E1', invited };
  const read = () => inboxZeroInviteState(call, target, new Set(['rsvp_event']));
  const state = await read();
  assert.deepEqual(state.invited, { email: invited, status: 'needs-action' });
  assert.equal(state.event.organizer, 'host@example.org');
  assert.equal(state.identity, true);
  assert.equal((await applyInboxZeroInvite(call, read, { response: 'accepted', expected: '0'.repeat(64) })).state, 'changed');
  assert.deepEqual(replies, []);
  assert.deepEqual(await applyInboxZeroInvite(call, read, { response: 'accepted', expected: state.proof }), { state: 'confirmed', eventId: 'E1' });
  assert.deepEqual(replies, [{ id: 'E1', status: 'accepted' }]);
  assert.deepEqual(await applyInboxZeroInvite(call, read, { response: 'accepted', expected: (await read()).proof }), { state: 'confirmed', eventId: 'E1' });
  assert.equal(replies.length, 1, 'an existing response is not sent again');
  // A wildcard identity does not establish who was invited.
  identities = [{ email: '*@example.org' }];
  const wildcard = await read();
  assert.equal(wildcard.identity, false);
  assert.equal((await applyInboxZeroInvite(call, read, { response: 'declined', expected: wildcard.proof })).state, 'changed');
  assert.equal(replies.length, 1);
});
