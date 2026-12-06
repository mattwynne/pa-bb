import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const id = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/);
const searchText = z.string().trim().min(1).max(240).regex(/^[^\x00-\x1f\x7f]+$/);
const anchor = z.strictObject({
  accountId: z.string().regex(/^u[0-9a-f]{8}$/), emailId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
});
export const calendarWindow = z.strictObject({ after: z.iso.datetime(), before: z.iso.datetime() })
  .refine(({ after, before }) => {
    const span = Date.parse(before) - Date.parse(after);
    return span > 0 && span <= 31 * 86400000;
  });
const event = z.strictObject({
  eventId: id, calendarId: id, calendarName: z.string().min(1).max(240), title: searchText,
  start: z.iso.datetime({ local: true }), timeZone: z.string().min(1).max(128),
  duration: z.iso.duration(), attendeeCount: z.number().int().nonnegative().nullable(),
  participants: z.array(z.object({ email: z.email(), name: id.optional() })).max(31).nullable().optional(),
});
export const calendarDescription = z.string().max(16_384);
export const calendarEvent = event.extend({ description: calendarDescription.optional() });
const route = z.string().regex(/^https:\/\/app\.fastmail\.com\/mail\/Archive\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?u=[a-f0-9]{8}$/);
const outcome = z.strictObject({ invitationUrl: route, events: z.array(event).max(25), incomplete: z.boolean() });
export const inboxZeroCalendarContract = {
  inboxZeroCalendarFind: { input: anchor.extend({ query: searchText, window: calendarWindow }), output: outcome },
  inboxZeroCalendarRead: { input: anchor.extend({ eventId: id, calendarId: id, query: searchText,
    windows: z.array(calendarWindow).min(1).max(2) }),
    output: z.strictObject({ invitationUrl: route, event: event.nullable(), incomplete: z.boolean() }),
  },
};
type Window = z.infer<typeof calendarWindow>;
type Event = z.infer<typeof calendarEvent>;
type Mcp = (name: 'list_calendars' | 'search_events', args: Record<string, unknown>) => Promise<unknown>;
const searchResult = z.array(z.object({
  id, title: searchText, calendarIds: z.record(id, z.boolean()), start: z.string(),
  timeZone: z.string().max(128).nullable().optional(), duration: z.string(),
  participants: z.array(z.unknown()).max(1000).optional(), isAllDay: z.boolean().optional(),
  description: calendarDescription.nullish().catch(undefined),
})).max(20);
export const calendarList = z.array(z.object({ id, name: z.string().trim().min(1).max(240) })).max(250);

export function calendarPayload(result: unknown) {
  const response = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).max(8) }).parse(result);
  if (response.isError) throw new Error('Fastmail calendar provider refused the read.');
  const candidates = [];
  if (response.structuredContent !== undefined) candidates.push(response.structuredContent);
  for (const part of response.content) {
    if (part.type !== 'text' || !part.text || part.text.length > 1024 * 1024) continue;
    try { candidates.push(JSON.parse(part.text)); } catch { /* Provider notices do not establish a result. */ }
  }
  // The provider advertises a structured items wrapper alongside text arrays.
  const values = candidates.map(item => item && typeof item === 'object' && 'items' in item ? item.items : item);
  if (!values.length || values.some(value => !isDeepStrictEqual(value, values[0])))
    throw new Error('Fastmail returned inconsistent calendar evidence.');
  return values[0];
}

export async function inboxZeroCalendarSearch(call: Mcp, query: string, windows: Window[],
  target?: { eventId?: string; calendarId: string }, includeParticipants = false, includeDescription = false) {
  const calendars = calendarList.parse(calendarPayload(await call('list_calendars', {})));
  const names = new Map(calendars.map(calendar => [calendar.id, calendar.name]));
  if (names.size !== calendars.length || (target && !names.has(target.calendarId)))
    throw new Error('The exact Fastmail calendar is unavailable.');
  const events = new Map<string, Event>();
  const ambiguous = new Set<string>();
  let incomplete = false;
  for (const range of windows) {
    const rows = searchResult.parse(calendarPayload(await call('search_events', { query, ...range, limit: 20 })));
    incomplete ||= rows.length === 20;
    for (const row of rows) {
      if (target?.eventId && row.id !== target.eventId) continue;
      for (const [calendarId, visible] of Object.entries(row.calendarIds)) {
        if (!visible || (target && target.calendarId !== calendarId)) continue;
        const key = JSON.stringify([calendarId, row.id]);
        const detailed = z.array(z.object({ email: z.email(), name: id.nullable().optional(),
          roles: z.record(z.string(), z.boolean()).optional() })).max(31).safeParse(row.participants);
        const recipients = detailed.success ? detailed.data.filter(person => person.roles?.owner !== true)
          .map(({ email, name }) => ({ email, ...(name ? { name } : {}) })) : null;
        const candidate = calendarEvent.safeParse({
          eventId: row.id, calendarId, calendarName: names.get(calendarId), title: row.title,
          start: row.start, timeZone: row.timeZone, duration: row.duration, attendeeCount: row.participants?.length ?? null,
          ...(includeParticipants ? { participants: recipients } : {}),
          ...(includeDescription && row.description != null ? { description: row.description } : {}),
        });
        if (row.isAllDay || !candidate.success) { incomplete = true; continue; }
        const previous = events.get(key);
        if (previous && !isDeepStrictEqual(previous, candidate.data)) { ambiguous.add(key); incomplete = true; }
        else events.set(key, candidate.data);
      }
    }
  }
  const selected = [...events].filter(([key]) => !ambiguous.has(key)).map(([, item]) => item);
  return { events: selected.slice(0, 25), incomplete: incomplete || selected.length > 25 };
}
