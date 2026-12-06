import { createHash } from 'node:crypto';
import { z } from 'zod';
import { inboxZeroCalendarSearch, calendarPayload, calendarWindow, calendarList, calendarEvent, calendarDescription } from './inbox-zero-calendar.ts';
import type { GroupService } from './contact-groups.ts';

const id = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/);
const emailAddress = z.email().max(320);
const proof = z.string().regex(/^[a-f0-9]{64}$/);
const exact = z.strictObject({ accountId: z.string().regex(/^u[0-9a-f]{8}$/), emailId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/) });
const group = z.object({ uid: id, name: id });
const contact = z.object({ uid: id, name: id, emails: z.array(emailAddress).min(1).max(50) });
const routeState = z.object({ email: emailAddress, contact: contact.nullable(), groups: z.array(group).max(50),
  candidates: z.array(group).max(2), available: z.boolean(), proof });
const routeOperation = z.strictObject({ group: z.enum(['Paperwork', 'Feed']).optional(), name: id.optional(), expected: proof });
const contactTarget = exact.extend({ contactId: id, existingAddress: emailAddress });
const contactAddressState = z.object({ sender: emailAddress, target: z.object({ name: id }).nullable(),
  status: z.enum(['ready', 'already_present', 'target_unverified', 'address_in_use', 'unavailable']), proof });
const contactAddressOutcome = z.object({ state: z.enum(['changed', 'confirmed', 'already_present', 'failed', 'uncertain']) });
const participants = z.array(z.object({ email: emailAddress, name: id.optional() })).max(31);
const calendarInput = z.strictObject({ query: id, windows: z.array(calendarWindow).min(1).max(2) });
const event = z.object({
  eventId: id, calendarId: id, calendarName: id, title: id, start: z.iso.datetime({ local: true }),
  timeZone: id, duration: z.iso.duration(), attendeeCount: z.number().int().nonnegative().nullable(),
  participants: participants.nullable().optional(),
});
const eventWrite = z.strictObject({ calendarId: id, eventId: id.optional(), title: id,
  start: z.iso.datetime({ local: true }), timeZone: id, duration: z.iso.duration(), participants,
  expected: proof,
});
const calendarState = z.object({ events: z.array(event).max(25), incomplete: z.boolean(), calendars: calendarList,
  createAvailable: z.boolean(), updateAvailable: z.boolean() });
const outcome = z.object({ state: z.enum(['changed', 'confirmed', 'failed', 'uncertain']), eventId: id.optional() });
const calendarTarget = calendarInput.extend({ calendarId: id, connectionBinding: z.uuid() });
const exactEvent = calendarTarget.extend({ eventId: id });
export const calendarEventContract = {
  findCalendarEvents: { input: calendarTarget, output: calendarState.extend({ proof, descriptionAvailable: z.boolean() }) },
  readCalendarEvent: { input: exactEvent, output: z.object({ event: calendarEvent.nullable(), incomplete: z.boolean() }) },
  createCalendarEvent: { input: calendarTarget.extend({ ...eventWrite.omit({ eventId: true }).shape,
    description: calendarDescription.optional() }), output: outcome },
  updateCalendarEvent: { input: exactEvent.extend({ ...eventWrite.omit({ eventId: true }).shape, eventId: id }), output: outcome },
};
const response = z.enum(['accepted', 'tentative', 'declined']);
const inviteInput = calendarInput.extend({ calendarId: id, eventId: id, invited: emailAddress });
const inviteState = z.object({
  event: z.object({ eventId: id, calendarId: id, title: id, start: z.iso.datetime({ local: true }), timeZone: id,
    duration: z.iso.duration(), organizer: emailAddress.nullable() }).nullable(),
  invited: z.object({ email: emailAddress, status: z.string().max(40) }).nullable(),
  identity: z.boolean(), available: z.boolean(), incomplete: z.boolean(),
});

export const inboxZeroCommands = {
  inboxZeroRouteState: { input: exact, output: routeState },
  inboxZeroRouteWrite: { input: exact.extend(routeOperation.shape), output: outcome },
  inboxZeroContactAddressState: { input: contactTarget, output: contactAddressState },
  inboxZeroContactAddressWrite: { input: contactTarget.extend({ expected: proof }), output: contactAddressOutcome },
  inboxZeroEventState: { input: exact.extend(calendarInput.shape), output: calendarState.extend({ proof }) },
  inboxZeroEventWrite: { input: exact.extend(calendarInput.shape).extend(eventWrite.shape), output: outcome },
  inboxZeroInviteState: { input: exact.extend(inviteInput.shape), output: inviteState.extend({ proof }) },
  inboxZeroInviteReply: { input: exact.extend(inviteInput.shape).extend({ response, expected: proof }), output: outcome },
};
type Call = (operation: string, args: Record<string, unknown>) => Promise<unknown>;
type RoutingState = z.infer<typeof routeState>;
export const commandProof = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, row) =>
  row && typeof row === 'object' && !Array.isArray(row)
    ? Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))) : row)).digest('hex');
const compare = (value: string) => value.toLowerCase();
const searchResult = z.object({
  results: z.array(z.object({ id, name: z.string().optional(), kind: z.string().optional(),
    emails: z.array(z.union([emailAddress, z.object({ email: emailAddress })])).optional() })).max(50),
  hasMore: z.boolean(),
});
async function mcpContacts(call: Call, email: string) {
  const data = searchResult.parse(calendarPayload(await call('search_contacts', { query: email, limit: 50 })));
  if (data.hasMore) throw new Error('Contact search was incomplete.');
  return data.results.filter(row => row.emails?.some(address => compare(typeof address === 'string' ? address : address.email) === compare(email)));
}

export async function inboxZeroContactAddress(call: Call, input: z.infer<typeof contactTarget>, sender: string,
  canUpdate: boolean): Promise<z.infer<typeof contactAddressState>> {
  const matches = await mcpContacts(call, input.existingAddress);
  const match = matches.length === 1 && matches[0].id === input.contactId ? matches[0] : undefined;
  const name = id.safeParse(match?.name);
  const target = match && (match.kind === undefined || match.kind === 'individual') && name.success ? { name: name.data } : null;
  const addresses = (match?.emails ?? []).map(address => typeof address === 'string' ? address : address.email);
  const present = addresses.some(address => compare(address) === compare(sender));
  // Allow an address added since approval to count as satisfied, provided
  // the verified contact and its other addresses still match.
  const version = commandProof({ accountId: input.accountId, emailId: input.emailId, contactId: input.contactId,
    existingAddress: input.existingAddress, sender, target, addresses: addresses.filter(address => compare(address) !== compare(sender)).sort() });
  let status: z.infer<typeof contactAddressState>['status'];
  if (!target) status = 'target_unverified';
  else if (present) status = 'already_present';
  else if (!canUpdate) status = 'unavailable';
  else status = (await mcpContacts(call, sender)).length ? 'address_in_use' : 'ready';
  return { sender, target, status, proof: version };
}

export async function applyInboxZeroContactAddress(call: Call, read: () => ReturnType<typeof inboxZeroContactAddress>,
  input: { contactId: string; expected: string }, diagnose: (stage: string, category: string) => void): Promise<z.infer<typeof contactAddressOutcome>> {
  let before;
  try { before = await read(); }
  catch {
    diagnose('inbox_zero_contact_address_preflight', 'unavailable');
    return { state: 'failed' };
  }
  if (before.proof !== input.expected) return { state: 'changed' };
  if (before.status === 'already_present') return { state: 'already_present' };
  if (before.status !== 'ready') return { state: 'changed' };
  try {
    const result = z.object({ isError: z.boolean().optional() }).parse(
      await call('update_contact', { id: input.contactId, addEmails: [before.sender] }));
    if (result.isError) diagnose('inbox_zero_contact_address_write', 'tool_error');
  } catch {
    diagnose('inbox_zero_contact_address_write', 'unavailable');
  }
  // Even a failed call may have applied the delta. Only read back, never replay.
  try {
    const after = await read();
    if (after.proof === before.proof && after.status === 'already_present') return { state: 'confirmed' };
  } catch { /* The outcome stays uncertain if the exact contact cannot be read. */ }
  diagnose('inbox_zero_contact_address_readback', 'unverified');
  return { state: 'uncertain' };
}
export async function inboxZeroRouting(call: Call, carddav: GroupService, email: string, canCreate: boolean): Promise<RoutingState> {
  const list = z.object({ groups: z.array(group), truncated: z.literal(false) }).parse(await carddav.execute({ action: 'list' }));
  if (new Set(list.groups.map(row => row.uid)).size !== list.groups.length) throw new Error('Fastmail group identity is ambiguous.');
  const [mcp, dav] = await Promise.all([mcpContacts(call, email), carddav.findExactContacts(email)]);
  if (mcp.length > 1 || dav.length > 1 || mcp.length !== dav.length) throw new Error('Contact identity is ambiguous across Fastmail connections.');
  const existing = contact.nullable().parse(dav[0] ?? null);
  const candidates = list.groups.filter(candidate => ['Paperwork', 'Feed'].includes(candidate.name) &&
    list.groups.filter(group => compare(group.name) === compare(candidate.name)).length === 1 &&
    (!existing || dav[0].compatibleGroupUids.includes(candidate.uid)));
  if (existing) {
    const providerAddresses = mcp[0].emails!.map(address => compare(typeof address === 'string' ? address : address.email)).sort();
    if (JSON.stringify(providerAddresses) !== JSON.stringify(existing.emails.map(compare).sort()))
      throw new Error('The whole Fastmail contact could not be verified.');
  }
  const ordered = (left: { uid: string }, right: { uid: string }) => left.uid.localeCompare(right.uid);
  const groups = existing ? list.groups.filter(candidate => dav[0].groupUids.includes(candidate.uid)).sort(ordered) : [];
  candidates.sort(ordered);
  const data = { email, contact: existing, groups, candidates, available: canCreate };
  return { ...data, proof: commandProof(data) };
}

export async function applyInboxZeroRouting(call: Call, carddav: GroupService, state: () => Promise<RoutingState>,
  input: z.infer<typeof routeOperation>) {
  const before = await state();
  if (before.proof !== input.expected) return { state: 'changed' } as const;
  const selected = before.candidates.find(group => group.name === input.group);
  if (input.group && (!selected || before.groups.some(group => ['Feed', 'Paperwork'].includes(group.name)))) return { state: 'changed' } as const;
  if (before.contact ? !!input.name || !selected : !input.name || !before.available) return { state: 'changed' } as const;
  let current = before;
  if (!current.contact) {
    calendarPayload(await call('create_contact', { name: input.name, emails: [before.email] }));
    current = await state();
    if (!current.contact || current.contact.emails.length !== 1 || compare(current.contact.emails[0]) !== compare(before.email) || current.groups.length)
      return { state: 'uncertain' } as const;
  }
  if (!selected) return { state: 'confirmed' } as const;
  if (!current.candidates.some(group => group.uid === selected.uid) || !current.contact) return { state: 'uncertain' } as const;
  const result = await carddav.execute({ action: 'add', group: selected.uid, contactUid: current.contact.uid, email: current.email, apply: true,
    expectedContact: current.contact, expectedGroups: current.groups.map(group => group.uid) });
  if (result.verified !== true) return { state: 'uncertain' } as const;
  const after = await state();
  return { state: after.contact?.uid === current.contact.uid && JSON.stringify(after.contact.emails) === JSON.stringify(current.contact.emails) &&
    after.groups.some(group => group.uid === selected.uid) &&
    current.groups.every(group => after.groups.some(row => row.uid === group.uid)) ? 'confirmed' : 'uncertain' } as const;
}

export async function inboxZeroEventState(call: Call, input: z.infer<typeof calendarInput>, capabilities: Set<string>,
  target?: { calendarId: string; eventId?: string }, includeDescription = false) {
  const calendars = calendarList.parse(calendarPayload(await call('list_calendars', {})));
  const calendar = await inboxZeroCalendarSearch((operation, args) => operation === 'list_calendars'
    ? Promise.resolve({ content: [], structuredContent: { items: calendars } })
    : call(operation, args), input.query, input.windows, target, true, includeDescription);
  return { ...calendar, calendars, createAvailable: capabilities.has('create_event'), updateAvailable: capabilities.has('update_event') };
}
const localTime = (value: string) => value.length === 16 ? value + ':00' : value.replace(/\.0+$/, '');
const sameRecipients = (actual: EventRecipients, expected: z.infer<typeof participants>) => actual != null &&
  JSON.stringify(actual.map(row => row.email.toLowerCase()).sort()) === JSON.stringify(expected.map(row => row.email.toLowerCase()).sort());
type EventRecipients = z.infer<typeof event>['participants'];
export async function applyInboxZeroEvent(call: Call, state: () => Promise<z.infer<typeof calendarState>>,
  input: z.infer<typeof eventWrite> & { description?: string }, diagnose: (stage: string, reason: string) => void = () => {},
  readBack: (eventId: string) => Promise<Omit<z.infer<typeof calendarState>, 'events'> & { events: z.infer<typeof calendarEvent>[] }> = state) {
  const seen = await state();
  if (seen.incomplete || commandProof(seen) !== input.expected || !seen.calendars.some(calendar => calendar.id === input.calendarId))
    return { state: 'changed' } as const;
  const row = seen.events.find(event => event.eventId === input.eventId && event.calendarId === input.calendarId);
  if (input.eventId ? !seen.updateAvailable || !row || row.title !== input.title || row.timeZone !== input.timeZone ||
      row.duration !== input.duration || !sameRecipients(row.participants ?? (row.attendeeCount === 0 ? [] : null), input.participants)
    : !seen.createAvailable || seen.events.some(event => event.calendarId === input.calendarId && event.title === input.title &&
      localTime(event.start) === localTime(input.start) && event.timeZone === input.timeZone))
    return { state: 'changed' } as const;
  let returned;
  try {
    const value = await call(input.eventId ? 'update_event' : 'create_event', input.eventId
      ? { id: input.eventId, start: input.start }
      : { calendarId: input.calendarId, title: input.title, start: input.start, timeZone: input.timeZone,
        duration: input.duration, ...(input.participants.length ? { participants: input.participants } : {}),
        ...(input.description === undefined ? {} : { description: input.description }) });
    returned = z.object({ id }).parse(calendarPayload(value));
  } catch {
    diagnose('calendar_event_write', 'unconfirmed');
    return { state: 'uncertain', ...(input.eventId ? { eventId: input.eventId } : {}) } as const;
  }
  if (input.eventId && input.eventId !== returned.id) return { state: 'uncertain' } as const;
  const after = await readBack(returned.id).catch(() => {
    diagnose('calendar_event_readback', 'unavailable');
    return null;
  });
  if (!after) return { state: 'uncertain', eventId: returned.id } as const;
  const verified = !after.incomplete && after.events.some(event => event.eventId === returned.id && event.calendarId === input.calendarId &&
    event.title === input.title && localTime(event.start) === localTime(input.start) && event.timeZone === input.timeZone &&
    event.duration === input.duration && (input.description === undefined || event.description === input.description) &&
    (!input.eventId && !input.participants.length && event.participants == null ||
      sameRecipients(event.participants ?? (event.attendeeCount === 0 ? [] : null), input.participants)));
  if (!verified) diagnose('calendar_event_readback', 'unverified');
  return { state: verified ? 'confirmed' : 'uncertain', eventId: returned.id } as const;
}

const searchRows = z.array(z.object({ id, title: id, calendarIds: z.record(id, z.boolean()), start: z.string(),
  timeZone: z.string().max(128).nullable().optional(), duration: z.string(), isAllDay: z.boolean().optional(),
  participants: z.array(z.object({ email: emailAddress, status: z.string().max(40).optional(),
    roles: z.record(z.string(), z.boolean()).optional() })).max(1000).optional() })).max(20);
const identities = z.array(z.object({ email: z.string().max(320) })).max(500);

/**
 * Read the exact invitation in the Fastmail calendar and the invited attendee's response.
 * The invited address must be an exact Fastmail sending identity and a non-organizer participant.
 */
export async function inboxZeroInviteState(call: Call, input: z.infer<typeof inviteInput>, capabilities: Set<string>) {
  const own = identities.parse(calendarPayload(await call('list_identities', {})))
    .some(row => !row.email.includes('*') && compare(row.email) === compare(input.invited));
  let incomplete = false;
  const matches: z.infer<typeof searchRows> = [];
  for (const range of input.windows) {
    const rows = searchRows.parse(calendarPayload(await call('search_events', { query: input.query, ...range, limit: 20 })));
    incomplete ||= rows.length === 20;
    matches.push(...rows.filter(row => row.id === input.eventId && row.calendarIds[input.calendarId] === true));
  }
  const distinct = [...new Map(matches.map(row => [JSON.stringify(row), row])).values()];
  const row = distinct.length === 1 && !distinct[0].isAllDay ? distinct[0] : undefined;
  const people = row?.participants ?? [];
  const invited = people.filter(person => compare(person.email) === compare(input.invited) && !person.roles?.owner);
  const organizers = people.filter(person => person.roles?.owner);
  const event = row && z.iso.datetime({ local: true }).safeParse(row.start).success && row.timeZone ? {
    eventId: row.id, calendarId: input.calendarId, title: row.title, start: row.start, timeZone: row.timeZone,
    duration: row.duration, organizer: organizers.length === 1 ? organizers[0].email : null,
  } : null;
  const data = inviteState.parse({ event, incomplete: incomplete || distinct.length > 1,
    invited: event && invited.length === 1 ? { email: invited[0].email, status: invited[0].status || 'needs-action' } : null,
    identity: own, available: capabilities.has('rsvp_event') });
  return { ...data, proof: commandProof(data) };
}

/** Answer as the invited attendee, then read the response back. An existing matching response is not sent again. */
export async function applyInboxZeroInvite(call: Call, state: () => ReturnType<typeof inboxZeroInviteState>,
  input: { response: z.infer<typeof response>; expected: string }) {
  const before = await state();
  if (before.proof !== input.expected || !before.event || !before.invited || !before.identity || !before.available ||
      before.event.organizer && compare(before.event.organizer) === compare(before.invited.email)) return { state: 'changed' } as const;
  if (before.invited.status === input.response) return { state: 'confirmed', eventId: before.event.eventId } as const;
  calendarPayload(await call('rsvp_event', { id: before.event.eventId, status: input.response }));
  const after = await state().catch(() => null);
  return { state: after?.invited?.status === input.response ? 'confirmed' : 'uncertain', eventId: before.event.eventId } as const;
}
