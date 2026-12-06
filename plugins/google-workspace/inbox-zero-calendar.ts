import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readGmailJson } from './email-archive.ts';

// Calendar operations with conditional writes and independent read-back.
const account = z.email().max(320);
const id = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_@.\-]+$/);
const calendarId = id.default('primary');
const local = z.iso.datetime({ local: true });
const response = z.enum(['accepted', 'tentative', 'declined']);
const proof = z.string().regex(/^[a-f0-9]{64}$/);
const title = z.string().trim().min(1).max(400).regex(/^[^\x00-\x1f\x7f]+$/);
const timeZone = z.string().min(1).max(128).regex(/^[A-Za-z0-9_+\-/]+$/);
const description = z.string().max(16_384);
const event = z.object({
  eventId: id, calendarId: z.string(), title: z.string(), start: local, timeZone: z.string(), duration: z.iso.duration(),
  organizer: z.string().nullable(), organizerSelf: z.boolean(), attendeeCount: z.number().int().nonnegative(), etag: z.string(),
});
const window = z.strictObject({ after: z.iso.datetime(), before: z.iso.datetime() })
  .refine(({ after, before }) => Date.parse(before) > Date.parse(after) && Date.parse(before) - Date.parse(after) <= 31 * 86400000);
const eventInput = z.strictObject({ account, calendarId, eventId: id.optional(), query: title.optional(), window: window.optional() })
  .refine(input => input.eventId || input.query && input.window, 'Use an exact event ID, or a query and window.');
const eventState = z.object({ events: z.array(event).max(25), incomplete: z.boolean(), proof });
const writeInput = z.strictObject({ account, calendarId, eventId: id.optional(), query: title.optional(), window: window.optional(),
  title, start: local, timeZone, duration: z.iso.duration(), expected: proof });
const inviteInput = z.strictObject({ account, calendarId, eventId: id });
const inviteState = z.object({
  event: event.nullable(), self: z.object({ email: z.string(), status: z.string() }).nullable(), proof,
});
const outcome = z.object({ state: z.enum(['changed', 'confirmed', 'failed', 'uncertain']), eventId: z.string().optional() });
const detailedState = eventState.extend({
  events: z.array(event.extend({ description: description.nullable().optional() })).max(25),
});
const exactEvent = inviteInput;
const createInput = writeInput.omit({ eventId: true }).required({ query: true, window: true })
  .extend({ description: description.optional() });
const updateInput = writeInput.omit({ query: true, window: true }).required({ eventId: true })
  .extend({ description: description.optional() });
export const calendarEventContract = {
  findCalendarEvents: { input: createInput.pick({ account: true, calendarId: true, query: true, window: true }), output: eventState },
  readCalendarEvent: { input: exactEvent, output: detailedState },
  createCalendarEvent: { input: createInput, output: outcome },
  updateCalendarEvent: { input: updateInput, output: outcome },
};
export const inboxZeroCalendarContract = {
  inboxZeroGoogleEventState: { input: eventInput, output: eventState },
  inboxZeroGoogleEventWrite: { input: writeInput, output: outcome },
  inboxZeroGoogleInviteState: { input: inviteInput, output: inviteState },
  inboxZeroGoogleInviteReply: { input: inviteInput.extend({ response, expected: proof }), output: outcome },
};

const when = z.object({ dateTime: z.string().optional(), date: z.string().optional(), timeZone: z.string().optional() });
const attendee = z.object({ email: z.string().optional(), self: z.boolean().optional(), organizer: z.boolean().optional(),
  responseStatus: z.string().optional() }).passthrough();
const raw = z.object({
  id: z.string(), etag: z.string(), status: z.string().optional(), summary: z.string().optional(),
  start: when, end: when, organizer: z.object({ email: z.string().optional(), self: z.boolean().optional() }).optional(),
  attendees: z.array(attendee).max(1000).optional(),
  description: z.unknown().optional(), attendeesOmitted: z.boolean().optional(),
});
type Raw = z.infer<typeof raw>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class CalendarError extends Error {
  readonly category: string;
  constructor(category: string) { super('Google Calendar request failed.'); this.category = category; }
}

function localTime(instant: string, zone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(instant)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}
const durationMs = (value: string) => {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!match) throw new CalendarError('invalid_duration');
  const [, d = '0', h = '0', m = '0', s = '0'] = match;
  return ((Number(d) * 24 + Number(h)) * 60 + Number(m)) * 60000 + Number(s) * 1000;
};
function isoDuration(ms: number) {
  const minutes = Math.round(ms / 60000);
  const hours = Math.floor(minutes / 60);
  return 'PT' + (hours ? hours + 'H' : '') + (minutes % 60 || !hours ? (minutes % 60) + 'M' : '');
}
/** Convert a wall-clock time in a zone to an instant, correcting for the zone offset. */
function instant(start: string, zone: string) {
  let guess = Date.parse(start + 'Z');
  for (let i = 0; i < 3; i++) guess += Date.parse(start + 'Z') - Date.parse(localTime(new Date(guess).toISOString(), zone) + 'Z');
  return new Date(guess).toISOString();
}

function normalize(row: Raw, calendar: string, fallbackZone: string): z.infer<typeof event> | null {
  if (row.status === 'cancelled' || !row.start.dateTime || !row.end.dateTime) return null;
  const zone = row.start.timeZone ?? fallbackZone;
  return { eventId: row.id, calendarId: calendar, title: row.summary ?? '', start: localTime(row.start.dateTime, zone), timeZone: zone,
    duration: isoDuration(Date.parse(row.end.dateTime) - Date.parse(row.start.dateTime)),
    organizer: row.organizer?.email ?? null, organizerSelf: row.organizer?.self === true,
    attendeeCount: row.attendees?.length ?? 0, etag: row.etag };
}

export function inboxZeroCalendar(auth: {
  list(): Promise<{ subject: string; email: string }[]>;
  accessSubject(subject: string): Promise<string>;
}, request: typeof fetch = fetch) {
  async function client(email: string, signal: AbortSignal) {
    const accounts = (await auth.list()).filter(row => row.email.toLowerCase() === email.toLowerCase());
    if (accounts.length !== 1) throw new CalendarError('account_missing');
    const token = await auth.accessSubject(accounts[0].subject);
    return async (method: string, path: string, query: Record<string, string> = {}, body?: unknown, etag?: string) => {
      const url = new URL('https://www.googleapis.com/calendar/v3/' + path);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const result = await request(url, { method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}), ...(etag ? { 'if-match': etag } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      if (result.status === 404 || result.status === 410) { void result.body?.cancel().catch(() => {}); return null; }
      if (result.status === 412) { void result.body?.cancel().catch(() => {}); throw new CalendarError('precondition_failed'); }
      if (!result.ok) { void result.body?.cancel().catch(() => {}); throw new CalendarError('http_' + result.status); }
      return readGmailJson(result, 1024 * 1024);
    };
  }
  const path = (calendar: string, eventId?: string) =>
    'calendars/' + encodeURIComponent(calendar) + '/events' + (eventId ? '/' + encodeURIComponent(eventId) : '');
  async function zoneOf(call: Awaited<ReturnType<typeof client>>, calendar: string) {
    const value = z.object({ timeZone: z.string() }).parse(await call('GET', 'calendars/' + encodeURIComponent(calendar)));
    return value.timeZone;
  }

  async function readEvents(input: z.infer<typeof eventInput>, signal: AbortSignal, detailed = false) {
    const call = await client(input.account, signal);
    const zone = await zoneOf(call, input.calendarId);
    let rows: Raw[] = [];
    let incomplete = false;
    if (input.eventId) {
      const found = await call('GET', path(input.calendarId, input.eventId));
      rows = found ? [raw.parse(found)] : [];
    } else {
      const listed = z.object({ items: z.array(raw).max(25), nextPageToken: z.string().optional() }).parse(await call('GET', path(input.calendarId),
        { q: input.query!, timeMin: input.window!.after, timeMax: input.window!.before, singleEvents: 'true', maxResults: '25' }));
      rows = listed.items;
      incomplete = Boolean(listed.nextPageToken);
    }
    const events = rows.flatMap(row => {
      const value = normalize(row, input.calendarId, zone);
      if (!value) incomplete ||= !input.eventId;
      if (!value) return [];
      if (!detailed) return [value];
      const text = description.nullable().safeParse(row.description ?? null);
      return [{ ...value, ...(text.success ? { description: text.data } : {}) }];
    });
    if (detailed && rows.some(row => row.attendeesOmitted)) incomplete = true;
    const data = { events, incomplete };
    return { ...data, proof: hash(data) };
  }

  async function writeEvent(input: z.infer<typeof writeInput> & { description?: string }, signal: AbortSignal, detailed = false,
    diagnose: (stage: string, category: string) => void = () => {}) {
    const before = await readEvents({ account: input.account, calendarId: input.calendarId, eventId: input.eventId,
      query: input.query, window: input.window }, signal, detailed && Boolean(input.eventId));
    if (before.proof !== input.expected || before.incomplete) return { state: 'changed' } as const;
    const call = await client(input.account, signal);
    const start = input.start.length === 16 ? input.start + ':00' : input.start.replace(/\.\d+$/, '');
    const end = new Date(Date.parse(instant(start, input.timeZone)) + durationMs(input.duration)).toISOString();
    const times = { start: { dateTime: start, timeZone: input.timeZone }, end: { dateTime: localTime(end, input.timeZone), timeZone: input.timeZone } };
    let eventId = input.eventId;
    const descriptionPatch = input.description === undefined ? {} : { description: input.description };
    if (eventId) {
      const current = before.events.find(row => row.eventId === eventId);
      // Only the organizer's own event (or one without guests) is rescheduled; guests are notified by Google.
      if (!current || current.title !== input.title || current.attendeeCount && !current.organizerSelf) return { state: 'changed' } as const;
      try {
        const patch = current.start === start && current.timeZone === input.timeZone && current.duration === input.duration &&
          input.description !== undefined ? descriptionPatch : { ...times, ...descriptionPatch };
        await call('PATCH', path(input.calendarId, eventId), { sendUpdates: current.attendeeCount ? 'all' : 'none' }, patch, current.etag);
      } catch (error) {
        if (error instanceof CalendarError && error.category === 'precondition_failed') return { state: 'changed' } as const;
        diagnose('calendar_event_write', 'unconfirmed');
        return { state: 'uncertain', eventId } as const;
      }
    } else {
      if (before.events.some(row => row.title === input.title && row.start === start)) return { state: 'changed' } as const;
      try {
        const created = z.object({ id }).parse(await call('POST', path(input.calendarId), { sendUpdates: 'none' },
          { summary: input.title, ...times, ...descriptionPatch }));
        eventId = created.id;
      } catch {
        diagnose('calendar_event_write', 'unconfirmed');
        return { state: 'uncertain' } as const;
      }
    }
    const after = await readEvents({ account: input.account, calendarId: input.calendarId, eventId }, signal,
      input.description !== undefined).catch(() => null);
    const row = after?.events.find(value => value.eventId === eventId);
    const confirmed = !after?.incomplete && row && row.title === input.title && row.start === start &&
      row.timeZone === input.timeZone && durationMs(row.duration) === durationMs(input.duration) &&
      (input.description === undefined || 'description' in row && row.description === input.description);
    if (!confirmed) diagnose('calendar_event_readback', 'unverified');
    return { state: confirmed ? 'confirmed' : 'uncertain', eventId } as const;
  }

  async function readInvite(input: z.infer<typeof inviteInput>, signal: AbortSignal) {
    const call = await client(input.account, signal);
    const found = await call('GET', path(input.calendarId, input.eventId));
    const row = found ? raw.parse(found) : null;
    const value = row ? normalize(row, input.calendarId, await zoneOf(call, input.calendarId)) : null;
    // Google marks the attendee for the connected account with self. It must be the invited account, not the organizer.
    const selves = row?.attendees?.filter(person => person.self) ?? [];
    const self = value && !value.organizerSelf && selves.length === 1 && selves[0].email?.toLowerCase() === input.account.toLowerCase()
      ? { email: selves[0].email, status: selves[0].responseStatus ?? 'needsAction' } : null;
    const data = { event: value, self };
    return { ...data, proof: hash(data), raw: row };
  }

  async function replyInvite(input: z.infer<typeof inviteInput> & { response: z.infer<typeof response>; expected: string }, signal: AbortSignal) {
    const before = await readInvite(input, signal);
    if (before.proof !== input.expected || !before.event || !before.self || !before.raw) return { state: 'changed' } as const;
    if (before.self.status === input.response) return { state: 'confirmed', eventId: input.eventId } as const;
    const call = await client(input.account, signal);
    const attendees = before.raw.attendees!.map(person => person.self ? { ...person, responseStatus: input.response } : person);
    try { await call('PATCH', path(input.calendarId, input.eventId), { sendUpdates: 'all' }, { attendees }, before.raw.etag); }
    catch (error) {
      if (error instanceof CalendarError && error.category === 'precondition_failed') return { state: 'changed' } as const;
      return { state: 'uncertain', eventId: input.eventId } as const;
    }
    const after = await readInvite(input, signal).catch(() => null);
    return { state: after?.self?.status === input.response ? 'confirmed' : 'uncertain', eventId: input.eventId } as const;
  }

  return {
    readEvents, writeEvent, replyInvite,
    async readInvite(input: z.infer<typeof inviteInput>, signal: AbortSignal) {
      const { raw: _, ...state } = await readInvite(input, signal);
      return state;
    },
  };
}
