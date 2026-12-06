import assert from 'node:assert/strict';
import test from 'node:test';
import { inboxZeroCalendar } from '../inbox-zero-calendar.ts';

const target = { account: 'owner@example.test', calendarId: 'primary' };
const search = { ...target, query: 'Museum ticket', window: { after: '2026-12-09T07:00:00Z', before: '2026-12-12T07:00:00Z' } };
const ticket = '<a href="https://app.fastmail.com/mail/Archive/T1.Mticket?u=12345678">Open ticket email in Fastmail</a>';
const details = { title: search.query, start: '2026-12-10T10:00:00', timeZone: 'America/Vancouver', duration: 'PT1H' };
const signal = new AbortController().signal;

function fixture({ dropDescription = false } = {}) {
  const events = new Map();
  const writes = [];
  const reads = [];
  const calendar = inboxZeroCalendar({
    list: async () => [{ subject: 'synthetic', email: target.account }],
    accessSubject: async () => 'SYNTHETIC_TOKEN',
  }, async (url, init) => {
    const eventId = url.pathname.split('/events/')[1];
    if (init.method === 'GET') {
      reads.push(eventId);
      if (url.pathname.endsWith('/primary')) return Response.json({ timeZone: details.timeZone });
      return Response.json(eventId ? events.get(eventId) : { items: [...events.values()] });
    }
    const body = JSON.parse(init.body);
    writes.push({ method: init.method, eventId, body, updates: url.searchParams.get('sendUpdates') });
    if (init.method === 'POST') {
      const asLocal = time => ({ ...time, dateTime: time.dateTime + '-07:00' });
      events.set('ticket', { id: 'ticket', etag: '"1"', ...body, start: asLocal(body.start), end: asLocal(body.end),
        ...(dropDescription ? { description: undefined } : {}) });
      return Response.json({ id: 'ticket' });
    }
    const current = events.get(eventId);
    if (init.headers['if-match'] !== current.etag) return new Response('', { status: 412 });
    Object.assign(current, body, { etag: '"2"' });
    return Response.json(current);
  });
  return { calendar, events, reads, writes };
}

test('Google creation checks the saved description by exact event ID', async () => {
  for (const dropDescription of [false, true]) {
    const { calendar, reads, writes } = fixture({ dropDescription });
    const { proof: expected } = await calendar.readEvents(search, signal);
    assert.deepEqual(await calendar.writeEvent({ ...search, ...details, expected, description: ticket }, signal, true),
      { state: dropDescription ? 'uncertain' : 'confirmed', eventId: 'ticket' });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.description, ticket);
    assert.equal(reads.at(-1), 'ticket');
  }
});

test('Google updates only the approved description and preserves other fields on an event with guests', async () => {
  const { calendar, events, writes } = fixture();
  const old = { id: 'ticket', etag: '"1"', summary: details.title, description: '<b>Bring ID</b>', location: 'West gate',
    conferenceData: { conferenceId: 'synthetic' }, reminders: { useDefault: false },
    organizer: { self: true }, attendees: [{ email: 'guest@example.test' }],
    start: { dateTime: '2026-12-10T10:00:00-07:00', timeZone: details.timeZone },
    end: { dateTime: '2026-12-10T11:00:00-07:00', timeZone: details.timeZone } };
  events.set('ticket', structuredClone(old));
  const exact = { ...target, eventId: 'ticket' };
  const { events: [reviewed], proof: expected } = await calendar.readEvents(exact, signal, true);
  const description = reviewed.description + '<br><br>' + ticket;
  assert.deepEqual(await calendar.writeEvent({ ...exact, ...details, expected, description }, signal, true),
    { state: 'confirmed', eventId: 'ticket' });
  assert.deepEqual(writes, [{ method: 'PATCH', eventId: 'ticket', body: { description }, updates: 'all' }]);
  assert.deepEqual(events.get('ticket'), { ...old, description, etag: '"2"' });
  assert.deepEqual(await calendar.writeEvent({ ...exact, ...details, expected, description }, signal, true), { state: 'changed' });
  assert.equal(writes.length, 1);
});
