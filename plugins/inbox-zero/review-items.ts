import { noteOperationId } from 'bb-plugin-gtd/note-operation-id';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { correspondenceDiagnostic, rpcFailure, type CorrespondenceDiagnostic } from './review-diagnostics.ts';
import type { ChecklistItem, eventSourceDisplay } from './deck-contract.ts';

// Rows backed by other plugins' Inbox-Zero-only RPCs: verify while preparing, then a conditional write with read-back.
type RpcInput = Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>;
export type Call = <T extends z.ZodType>(method: string, input: RpcInput, schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
type Of<T extends ChecklistItem['type']> = Extract<ChecklistItem, { type: T }>;
export const providerTypes = ['correspondence', 'route', 'contact_address', 'unsubscribe', 'event', 'invitation'] as const;
export type ProviderType = typeof providerTypes[number];
export type RouteState = { proof: string; contact: boolean; available: boolean; groups: string[]; candidates: string[] };
export type Row = { item: ChecklistItem; label: string; detail: string; available: boolean; problem?: string;
  proof?: string; data?: Record<string, unknown>; eventSource?: z.infer<typeof eventSourceDisplay>; eventSourceProof?: string };
type Ticket = { emailId: string; identity: string; conversationId: string };
export type Context = { accountId: string; emailId: string; url: string; subject: string; sender?: string; name?: string; route?: RouteState;
  ticket?: Ticket };
/** needsYou means nothing uncertain happened and the archive can continue; the owner finishes the step. */
export type RowOutcome = { sentence: string; needsYou?: true };

export class Stop extends Error {
  readonly sentence: string;
  /** True when this write definitely did not happen. */
  readonly unchanged: boolean;
  readonly diagnostic?: CorrespondenceDiagnostic;
  readonly eventId?: string;
  constructor(sentence: string, unchanged = false, diagnostic?: CorrespondenceDiagnostic, eventId?: string) {
    super(sentence);
    this.sentence = sentence;
    this.unchanged = unchanged;
    this.diagnostic = diagnostic;
    this.eventId = eventId;
  }
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const outcome = z.object({ state: z.enum(['changed', 'confirmed', 'failed', 'uncertain']), eventId: z.string().optional() });
const contactAddressState = z.object({ sender: z.email(), target: z.object({ name: z.string().min(1).max(512) }).nullable(),
  status: z.enum(['ready', 'already_present', 'target_unverified', 'address_in_use', 'unavailable']), proof: hash });
const contactAddressOutcome = z.object({ state: z.enum(['changed', 'confirmed', 'already_present', 'failed', 'uncertain']) });
const links = z.object({ links: z.array(z.object({ url: z.string() })) });
const correspondence = z.object({ active: links, archived: links, snoozed: links });
const added = z.union([
  z.object({ state: z.literal('already_linked') }),
  z.object({ state: z.literal('added'), operationId: z.uuid() }),
  z.object({ state: z.enum(['uncertain', 'not_saved']), operationId: z.uuid(),
    reason: z.enum(['changed', 'invalid_section', 'busy']).optional(),
    failure: correspondenceDiagnostic.pick({ stage: true, code: true }).optional() }),
  z.object({ code: z.enum(['unsupported', 'invalid_section', 'mail_unverified']), mailStatus: z.unknown() }),
]);
const verificationFailure = z.enum(['unsupported', 'account_missing', 'account_mismatch', 'not_found', 'incomplete', 'unavailable']);
const inspection = z.enum(['linked', 'not_saved', 'receipt_missing', 'receipt_uncertain', 'saved_link_missing', 'unavailable']);

export function correspondenceProject(item: ChecklistItem) {
  if (item.type === 'correspondence') return item.project;
  if (item.type === 'custom' && item.operation.kind === 'link_conversation') return item.operation.project;
}

const inspect = z.object({ candidate: z.union([z.object({ listId: z.string(), listName: z.string().optional(),
  method: z.enum(['one_click', 'web', 'mailto']), fingerprint: hash }),
  z.object({ method: z.literal('website_review'), fingerprint: hash })]).nullable(), reason: z.string(),
  receipt: z.object({ status: z.string() }).optional() });
const contextEvidence = z.object({ context: z.object({ fingerprint: hash, text: z.string().max(48_000),
  links: z.array(z.number().int().min(1).max(200)).max(200) }).nullable(), status: z.string().optional() });
const unsubscribed = z.object({ status: z.string(), reason: z.string() });
const participants = z.array(z.object({ email: z.email(), name: z.string().optional() })).max(31);
const fastmailEvent = z.object({ eventId: z.string(), calendarId: z.string(), calendarName: z.string(), title: z.string(),
  start: z.string(), timeZone: z.string(), duration: z.string(), participants: participants.nullable().optional() });
const fastmailEvents = z.object({ events: z.array(fastmailEvent), incomplete: z.boolean(), calendars: z.array(z.object({ id: z.string(), name: z.string() })),
  createAvailable: z.boolean(), updateAvailable: z.boolean(), proof: hash, descriptionAvailable: z.boolean().optional() });
const googleEvent = z.object({ eventId: z.string(), title: z.string(), start: z.string(), timeZone: z.string(), duration: z.string(),
  organizerSelf: z.boolean(), attendeeCount: z.number(), description: z.string().max(16_384).nullable().optional() });
const googleEvents = z.object({ events: z.array(googleEvent), incomplete: z.boolean(), proof: hash });
const permalink = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), accountId: z.string(), emailId: z.string(), conversationId: z.string(), identity: hash,
    subject: z.string().max(400), receivedAt: z.iso.datetime({ offset: true }),
    url: z.string().regex(/^https:\/\/app\.fastmail\.com\/mail\/Archive\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?u=[a-f0-9]{8}$/) }),
  z.object({ status: z.literal('unavailable') }),
]);
const binding = z.object({ connectionBinding: z.uuid() });
const linkProof = (source: Extract<z.infer<typeof permalink>, { status: 'verified' }>) =>
  createHash('sha256').update(JSON.stringify(source)).digest('hex');
function googleDescription(url: string, current: string | null = null) {
  const link = '<a href="' + url + '">Open ticket email in Fastmail</a>';
  if (!current) return link;
  return current.includes(link) ? current : current + '<br><br>' + link;
}
const invite = z.object({ event: z.object({ title: z.string(), start: z.string(), organizer: z.string().nullable() }).nullable(), proof: hash });
const fastmailInvite = invite.extend({ invited: z.object({ email: z.string(), status: z.string() }).nullable(), identity: z.boolean(), available: z.boolean(), incomplete: z.boolean() });
const googleInvite = invite.extend({ self: z.object({ email: z.string(), status: z.string() }).nullable() });

const seconds = (value: string) => value.length === 16 ? value + ':00' : value.replace(/\.\d+$/, '');
function when(start: string, previous?: string) {
  const date = new Date(seconds(start) + 'Z');
  const time = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  if (previous && previous.slice(0, 10) === start.slice(0, 10)) return time;
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(date) + ', ' + time;
}
const replies = { accepted: 'Accept invitation', tentative: 'Reply tentatively', declined: 'Decline invitation' } as const;
const repliesDone = { accepted: 'accepted', tentative: 'replied tentatively to', declined: 'declined' } as const;
export const completedText: Record<ProviderType, string> = {
  correspondence: 'linked the conversation to the project', route: 'routed the sender', unsubscribe: 'unsubscribed',
  contact_address: 'verified the address on the existing Fastmail contact',
  event: 'updated the calendar', invitation: 'answered the invitation',
};

export function describeProvider(item: Of<ProviderType>, context: Context): Pick<Row, 'label' | 'detail'> {
  switch (item.type) {
    case 'correspondence': return { label: 'Link conversation to project', detail: item.project.title + ' · GTD correspondence' };
    case 'route': return { label: 'Route sender to ' + item.group,
      detail: (context.sender ?? 'Sender') + ' · Future mail goes to ' + item.group + ' under your Fastmail rules.' };
    case 'contact_address': return { label: 'Add address to existing contact',
      detail: (context.sender ?? 'Sender address') + ' → ' + item.existingAddress };
    case 'unsubscribe': return { label: 'Unsubscribe', detail: 'Mailing list of this email' };
    case 'event': return { label: item.eventId ? 'Change event to ' + when(item.start) : 'Add event',
      detail: item.title + ' · ' + when(item.start) + ' · ' + (item.calendar.provider === 'google' ? 'Google Calendar ' + item.calendar.account : 'Fastmail calendar') };
    case 'invitation': return { label: replies[item.response],
      detail: 'As ' + (item.calendar.provider === 'google' ? item.calendar.account + ' · Google Calendar' : item.calendar.invited + ' · Fastmail calendar') };
  }
}

export function providerItems(ports: { mail: Call; gtd: Call; unsubscribe?: Call; google?: Call }) {
  const google = () => { if (!ports.google) throw new Error('Google Workspace is unavailable'); return ports.google; };
  const unsubscribe = () => { if (!ports.unsubscribe) throw new Error('Email Unsubscribe is unavailable'); return ports.unsubscribe; };
  const unsubscribeEvidence = (accountId: string, emailId: string, diagnosticsOnly?: true) =>
    unsubscribe()('unsubscribeReviewEvidence', { account: accountId, emailId, ...(diagnosticsOnly ? { diagnosticsOnly } : {}) }, contextEvidence);
  const exact = (context: Context) => ({ accountId: context.accountId, emailId: context.emailId });
  const fastmailQuery = (calendar: { query: string; windows: { after: string; before: string }[] }) => ({ query: calendar.query, windows: calendar.windows });
  const googleQuery = (calendar: { account: string; calendarId: string; query?: string; window?: unknown }, eventId?: string) => ({
    account: calendar.account, calendarId: calendar.calendarId, ...(eventId ? { eventId } : { query: calendar.query, window: calendar.window }),
  }) as RpcInput;
  const bindFastmail = (context: Context, signal?: AbortSignal) => ports.mail('bindMailConnection', exact(context), binding, signal);
  async function ticketLink(context: Context, signal?: AbortSignal) {
    const ticket = context.ticket;
    if (!ticket) return;
    const result = await ports.mail('readEmailPermalink', { accountId: context.accountId, emailId: ticket.emailId }, permalink, signal);
    if (result.status === 'verified' && result.accountId === context.accountId && result.emailId === ticket.emailId &&
        result.conversationId === ticket.conversationId && result.identity === ticket.identity) return result;
  }

  /** Read the provider state for a row and record its proof. Problems make the row unavailable. */
  async function verify(row: Row, context: Context) {
    const off = (problem: string) => Object.assign(row, { available: false, problem });
    const item = row.item as Of<ProviderType>;
    switch (item.type) {
      case 'correspondence': {
        const current = await ports.gtd('readCorrespondence', { source: item.project.source, id: item.project.id }, correspondence);
        if (Object.values(current).some(section => section.links.some(link => link.url === context.url)))
          return off('This conversation is already linked to the project.');
        return;
      }
      case 'route': {
        const state = context.route;
        if (!state) return off('Fastmail contact groups could not be checked.');
        if (state.groups.some(group => group === 'Feed' || group === 'Paperwork')) return off('The sender is already routed.');
        if (!state.candidates.includes(item.group)) return off('The ' + item.group + ' group could not be verified for this contact.');
        if (!state.contact && !state.available) return off('Fastmail cannot create contacts with this connection.');
        row.proof = state.proof;
        row.data = { contact: state.contact };
        if (!state.contact) row.detail += ' Creates a Fastmail contact.';
        return;
      }
      case 'contact_address': {
        const state = await ports.mail('inboxZeroContactAddressState', { ...exact(context), contactId: item.contactId,
          existingAddress: item.existingAddress }, contactAddressState);
        if (state.sender !== context.sender) return off('The sender address could not be verified.');
        if (!state.target) return off('Fastmail could not find a unique match for this contact.');
        row.detail = state.sender + ' → ' + state.target.name + ' (' + item.existingAddress + ')';
        if (state.status === 'already_present') return off('This address is already on the contact.');
        if (state.status === 'address_in_use') return off('This address is already on another Fastmail contact.');
        if (state.status !== 'ready') return off('Fastmail cannot update this contact with the current connection.');
        row.proof = state.proof;
        return;
      }
      case 'unsubscribe': {
        const result = await unsubscribe()('unsubscribeReviewInspect', { account: context.accountId, emailId: context.emailId,
          ...(item.nomination ? { nomination: item.nomination } : {}) }, inspect);
        if (result.receipt) return off('An unsubscribe was already attempted for this email.');
        if (!result.candidate) return off(result.reason === 'identity_unverified' ? 'The mailing list could not be verified.'
          : item.nomination ? 'Review could not verify the proposed link in this email.' : 'This email has no unsubscribe method Review can use.');
        row.proof = result.candidate.fingerprint;
        if (result.candidate.method === 'website_review') {
          row.detail = 'Mailing list of this email · Website approval required';
          return;
        }
        const list = result.candidate.listName ?? result.candidate.listId;
        row.detail = list + ' · ' + (result.candidate.method === 'web' ? 'Website only: you finish on the website'
          : result.candidate.method === 'mailto' ? 'Sends an unsubscribe email' : 'One-click unsubscribe');
        return;
      }
      case 'event': {
        const ticket = item.sourceEmailId ? await ticketLink(context).catch(() => undefined) : undefined;
        if (item.sourceEmailId !== undefined) row.eventSource = { status: 'unavailable', reason: ticket
          ? 'This calendar operation cannot include the ticket email link.'
          : 'The exact ticket email link could not be verified.' };
        const offer = () => {
          if (!ticket) return;
          row.eventSourceProof = linkProof(ticket);
          row.eventSource = { status: 'available', subject: ticket.subject, receivedAt: ticket.receivedAt };
        };
        if (item.calendar.provider === 'fastmail') {
          const calendarId = item.calendar.calendarId;
          const query = fastmailQuery(item.calendar);
          const destination = await bindFastmail(context).then(target =>
            ports.mail('findCalendarEvents', { ...target, ...query, calendarId }, fastmailEvents)).catch(() => null);
          const state = destination ?? await ports.mail('inboxZeroEventState', { ...exact(context), ...query }, fastmailEvents);
          if (state.incomplete) return off('The calendar search was incomplete. Narrow the search.');
          const calendar = state.calendars.find(row => row.id === item.calendar.calendarId);
          if (!calendar) return off('The Fastmail calendar could not be verified.');
          if (item.eventId) {
            const existing = state.events.find(row => row.eventId === item.eventId && row.calendarId === calendar.id);
            if (!existing) return off('The event could not be found.');
            if (!state.updateAvailable) return off('Fastmail cannot update events with this connection.');
            if (existing.participants == null) return off('The event guests could not be verified.');
            row.label = 'Change event to ' + when(item.start, existing.start);
            row.detail = existing.title + ' · ' + when(existing.start) + ' → ' + when(item.start, existing.start) + ' · ' + calendar.name;
            row.data = { title: existing.title, timeZone: existing.timeZone, duration: existing.duration,
              participants: existing.participants, destination: Boolean(destination) };
          } else {
            if (!state.createAvailable) return off('Fastmail cannot add events with this connection.');
            if (state.events.some(row => row.calendarId === calendarId && row.title === item.title && seconds(row.start) === seconds(item.start)))
              return off('This event is already in the calendar.');
            row.detail = item.title + ' · ' + when(item.start) + ' · ' + calendar.name;
            row.data = { title: item.title, timeZone: item.timeZone, duration: item.duration, participants: [], destination: Boolean(destination) };
            if (destination?.descriptionAvailable) offer();
          }
          row.proof = state.proof;
          return;
        }
        if (!item.eventId && !(item.calendar.query && item.calendar.window)) return off('A new Google event needs a search to check for duplicates.');
        const query = googleQuery(item.calendar, item.eventId);
        const destination = await google()(item.eventId ? 'readCalendarEvent' : 'findCalendarEvents', query, googleEvents).catch(() => null);
        const state = destination ?? await google()('inboxZeroGoogleEventState', query, googleEvents);
        if (state.incomplete) return off('The calendar search was incomplete.');
        if (item.eventId) {
          const existing = state.events.find(row => row.eventId === item.eventId);
          if (!existing) return off('The event could not be found.');
          if (existing.attendeeCount && !existing.organizerSelf) return off('Only the organizer can move this event.');
          row.label = 'Change event to ' + when(item.start, existing.start);
          row.detail = existing.title + ' · ' + when(existing.start) + ' → ' + when(item.start, existing.start) + ' · Google Calendar ' +
            item.calendar.account + (existing.attendeeCount ? ' · Guests are notified' : '');
          row.data = { title: existing.title, timeZone: existing.timeZone, duration: existing.duration, destination: Boolean(destination) };
          if (destination && ticket && existing.description !== undefined && googleDescription(ticket.url, existing.description).length <= 16_384)
            offer();
        } else {
          if (state.events.some(row => row.title === item.title && seconds(row.start) === seconds(item.start)))
            return off('This event is already in the calendar.');
          row.data = { title: item.title, timeZone: item.timeZone, duration: item.duration, destination: Boolean(destination) };
          if (destination) offer();
        }
        row.proof = state.proof;
        return;
      }
      case 'invitation': {
        if (item.calendar.provider === 'fastmail') {
          const { invited, calendarId } = item.calendar;
          const state = await ports.mail('inboxZeroInviteState', { ...exact(context), ...fastmailQuery(item.calendar), calendarId,
            eventId: item.eventId, invited }, fastmailInvite);
          if (!state.event || !state.invited) return off('The invitation for ' + invited + ' could not be found in this calendar.');
          if (!state.identity) return off(invited + ' is not one of this Fastmail account’s own addresses.');
          if (state.event.organizer?.toLowerCase() === invited.toLowerCase()) return off('You organize this event, so there is no invitation to answer.');
          if (!state.available) return off('Fastmail cannot answer invitations with this connection.');
          row.detail = state.event.title + ' · ' + when(state.event.start) + ' · as ' + invited + ' · Fastmail calendar';
          row.proof = state.proof;
          return;
        }
        const state = await google()('inboxZeroGoogleInviteState', { account: item.calendar.account, calendarId: item.calendar.calendarId,
          eventId: item.eventId }, googleInvite);
        if (!state.event || !state.self) return off('The invitation for ' + item.calendar.account + ' could not be found in its Google Calendar.');
        row.detail = state.event.title + ' · ' + when(state.event.start) + ' · as ' + item.calendar.account + ' · Google Calendar';
        row.proof = state.proof;
      }
    }
  }

  const checked = (result: z.infer<typeof outcome>, what: string) => {
    if (result.state === 'changed') throw new Stop('The ' + what + ' changed before it could be updated.', true);
    if (result.state !== 'confirmed') throw new Stop('The ' + what + ' change could not be confirmed. Check it before trying again.');
  };

  /** Run one approved row. Throws Stop when it cannot be confirmed. */
  async function run(row: Row, context: Context, signal: AbortSignal, includeEventSourceLink = false): Promise<RowOutcome> {
    const item = row.item as Of<ProviderType>;
    signal.throwIfAborted();
    switch (item.type) {
      case 'correspondence': {
        const reference = { source: item.project.source, id: item.project.id };
        const operationId = noteOperationId();
        const stop = (stage: CorrespondenceDiagnostic['stage'], code: CorrespondenceDiagnostic['code'],
          sentence: string, outcome: CorrespondenceDiagnostic['outcome'] = 'unconfirmed'): never => {
          throw new Stop(sentence, false, { stage, code, operationId, outcome });
        };
        // Mail metadata can include folded subjects or other control characters that the save RPC rejects.
        const title = context.subject.replace(/[\x00-\x1f\x7f]+/g, ' ').trim() || '(no subject)';
        const result = await ports.gtd('addCorrespondence', { ...reference, url: context.url, title, operationId }, added, signal)
          .catch(error => {
            const code = rpcFailure(error);
            const rejected = code === 'invalid_input' || code === 'unknown_method';
            return stop('gtd_add', code, rejected
              ? 'GTD rejected the project link request before saving.'
              : 'GTD did not return a confirmation for the project link.', rejected ? 'not_saved' : 'unconfirmed');
          });
        if ('code' in result) {
          if (result.code === 'mail_unverified') {
            stop('provider_verification', verificationFailure.safeParse(result.mailStatus).data ?? 'mail_unverified',
              'Fastmail could not verify the conversation for GTD. Check the connected mailbox and the original email.', 'not_saved');
          }
          stop('project_read', result.code, result.code === 'invalid_section'
            ? 'The GTD correspondence section is incomplete or full. Check the project note.'
            : 'GTD could not use the conversation link from Fastmail.', 'not_saved');
        }
        if ('operationId' in result && result.operationId !== operationId)
          stop('gtd_add', 'receipt_mismatch', 'GTD returned a receipt for a different operation.');
        if ('state' in result && (result.state === 'not_saved' || result.state === 'uncertain')) {
          const { state, reason, failure } = result;
          const reasons = {
            busy: 'The iCloud mirror stayed busy. Obsidian did not start saving the project link.',
            changed: 'The project note changed before Obsidian saved the link.',
            invalid_section: 'Obsidian could not edit the project’s correspondence section.',
          };
          stop(failure?.stage ?? 'obsidian_save', failure?.code ?? reason ?? state,
            state === 'uncertain' ? 'Obsidian could not confirm the project link save.'
              : failure?.stage === 'project_read' ? 'GTD could not read the project note before saving.'
                : reason ? reasons[reason] : 'Obsidian reported that the project link was not saved.',
            state === 'uncertain' ? 'unconfirmed' : 'not_saved');
        }
        const after = await ports.gtd('readCorrespondence', reference, correspondence, signal)
          .catch(error => stop('gtd_read_back', rpcFailure(error), 'GTD could not read the project after the link request.'));
        if (!Object.values(after).some(section => section.links.some(link => link.url === context.url)))
          stop('gtd_read_back', 'link_missing', 'GTD could not find the exact link in the project after saving.');
        return { sentence: 'Linked to ' + item.project.title + '.' };
      }
      case 'route': {
        const result = await ports.mail('inboxZeroRouteWrite', { ...exact(context), group: item.group, expected: row.proof!,
          ...(row.data?.contact ? {} : { name: context.name ?? context.sender! }) }, outcome, signal);
        checked(result, 'contact');
        return { sentence: 'Added to ' + item.group + '.' };
      }
      case 'contact_address': {
        const result = await ports.mail('inboxZeroContactAddressWrite', { ...exact(context), contactId: item.contactId,
          existingAddress: item.existingAddress, expected: row.proof! }, contactAddressOutcome, signal);
        if (result.state === 'already_present') return { sentence: 'The address was already on the contact.' };
        if (result.state === 'confirmed') return { sentence: 'Added and verified in Fastmail Contacts.' };
        if (result.state === 'failed') throw new Stop('Fastmail could not verify the contact before saving.');
        if (result.state === 'changed') throw new Stop('The contact or address changed before it could be updated.', true);
        throw new Stop('The address update could not be confirmed. Check Fastmail Contacts before trying again.');
      }
      case 'unsubscribe': {
        const result = await unsubscribe()('unsubscribeReviewApply', { account: context.accountId, emailId: context.emailId, fingerprint: row.proof!,
          ...(item.nomination ? { nomination: item.nomination } : {}) }, unsubscribed, signal);
        if (result.status === 'confirmed' || result.status === 'request_sent') return { sentence: 'Unsubscribed.' };
        if (result.status === 'needs_user' && result.reason === 'review_evidence_changed') throw new Stop('The mailing list changed.', true);
        if (result.status === 'needs_user' && result.reason === 'contextual_website_review_required')
          return { sentence: 'Ask BB in this email’s review conversation to unsubscribe. BB will show the website for your approval.', needsYou: true };
        if (result.status === 'needs_user' && ['manual_browser_required', 'manual_confirmation'].includes(result.reason))
          return { sentence: 'Finish on the website.', needsYou: true };
        throw new Stop('The unsubscribe could not be confirmed. Check the list before trying again.');
      }
      case 'event': {
        const data = row.data as { title: string; timeZone: string; duration: string; participants?: unknown[]; destination?: boolean };
        const ticket = includeEventSourceLink ? await ticketLink(context, signal).catch(() => undefined) : undefined;
        if (includeEventSourceLink && (!data.destination || !ticket || linkProof(ticket) !== row.eventSourceProof))
          throw new Stop('The ticket email link changed or could not be verified. Review the refreshed decision.', true);
        const write = { title: data.title, start: item.start, timeZone: data.timeZone, duration: data.duration, expected: row.proof!,
          ...(item.eventId ? { eventId: item.eventId } : {}) };
        let result;
        if (item.calendar.provider === 'fastmail') {
          const target = data.destination ? await bindFastmail(context, signal) : exact(context);
          const method = data.destination ? item.eventId ? 'updateCalendarEvent' : 'createCalendarEvent' : 'inboxZeroEventWrite';
          result = await ports.mail(method,
            { ...target, ...fastmailQuery(item.calendar), calendarId: item.calendar.calendarId, participants: data.participants ?? [], ...write,
              ...(ticket ? { description: 'Open ticket email in Fastmail\n' + ticket.url } : {}) } as RpcInput, outcome, signal);
        } else {
          const target = googleQuery(item.calendar, item.eventId) as object;
          let description = ticket ? googleDescription(ticket.url) : undefined;
          if (ticket && item.eventId) {
            const current = await google()('readCalendarEvent', target as RpcInput, googleEvents, signal).catch(() => null);
            const event = current?.events.find(event => event.eventId === item.eventId);
            if (!current || current.proof !== row.proof || current.incomplete || event?.description === undefined)
              throw new Stop('The calendar event changed. Review the refreshed decision.', true);
            description = googleDescription(ticket.url, event.description);
          }
          const method = data.destination ? item.eventId ? 'updateCalendarEvent' : 'createCalendarEvent' : 'inboxZeroGoogleEventWrite';
          result = await google()(method, { ...target, ...write, ...(description === undefined ? {} : { description }) }, outcome, signal);
        }
        if (result.state === 'uncertain' && ticket)
          throw new Stop('The event and ticket email link could not be confirmed. Check the calendar before trying again.', false, undefined, result.eventId);
        checked(result, 'event');
        return { sentence: (item.eventId ? 'Moved to ' : 'Added for ') + when(item.start) + '.' +
          (ticket ? ' Ticket email link saved.' : '') };
      }
      case 'invitation': {
        const result = item.calendar.provider === 'fastmail'
          ? await ports.mail('inboxZeroInviteReply', { ...exact(context), ...fastmailQuery(item.calendar), calendarId: item.calendar.calendarId,
            eventId: item.eventId, invited: item.calendar.invited, response: item.response, expected: row.proof! }, outcome, signal)
          : await google()('inboxZeroGoogleInviteReply', { account: item.calendar.account, calendarId: item.calendar.calendarId,
            eventId: item.eventId, response: item.response, expected: row.proof! }, outcome, signal);
        checked(result, 'invitation');
        return { sentence: 'You ' + repliesDone[item.response] + ' the invitation.' };
      }
    }
  }
  async function inspectCorrespondence(item: ChecklistItem, url: string, operationId?: string, signal?: AbortSignal) {
    const project = correspondenceProject(item)!;
    return ports.gtd('inspectReviewCorrespondence', { source: project.source, id: project.id, url,
      ...(operationId ? { operationId } : {}) }, inspection, signal).catch(() => 'unavailable' as const);
  }

  return { verify, run, inspectCorrespondence, unsubscribeEvidence };
}
