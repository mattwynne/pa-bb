import assert from 'node:assert/strict';
import test from 'node:test';
import { inboxZeroCalendarSearch } from '../inbox-zero-calendar.ts';

const windows = [{ after: '2026-12-10T07:00:00Z', before: '2026-12-12T07:00:00Z' }];
const event = { id: 'concert:id1', title: 'School concert', start: '2026-12-10T19:00:00', duration: 'PT1H',
  timeZone: 'America/Vancouver', calendarIds: { school: true, community: true }, participants: [{ email: 'generated@example.org' }] };
const response = rows => ({ content: [{ type: 'text', text: JSON.stringify(rows) }], structuredContent: { items: rows } });
const calendars = [{ id: 'school', name: 'School' }, { id: 'community', name: 'Community' }];

test('calendar review binds one event and calendar and projects no participant identities', async () => {
  const answer = await inboxZeroCalendarSearch(async (method, args) => {
    if (method === 'list_calendars') return response(calendars);
    assert.deepEqual(args, { query: 'School concert', limit: 20, ...windows[0] });
    return response([event, { ...event, id: 'same title other event' }]);
  }, 'School concert', windows, { eventId: event.id, calendarId: 'school' });
  assert.deepEqual(answer, { incomplete: false, events: [{
    eventId: event.id, calendarId: 'school', calendarName: 'School', title: event.title, start: event.start,
    timeZone: event.timeZone, duration: event.duration, attendeeCount: 1,
  }] });
  assert.doesNotMatch(JSON.stringify(answer), /generated@example/);
});

test('contradictory read-backs do not verify even when event and calendar IDs match', async () => {
  let visits = 0;
  const result = await inboxZeroCalendarSearch(async method => method === 'list_calendars' ? response(calendars) :
    response([{ ...event, start: visits++ ? '2026-12-10T20:00:00' : event.start }]), event.title,
    [...windows, { after: '2026-12-11T07:00:00Z', before: '2026-12-14T07:00:00Z' }], { eventId: event.id, calendarId: 'school' });
  assert.deepEqual(result, { events: [], incomplete: true });
});
