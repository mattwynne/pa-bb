import { correspondenceDiagnostic } from './review-diagnostics.ts';
import { z } from 'zod';

export const mailId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const address = z.email().max(320);
export const draftEnvelope = z.strictObject({ mode: z.literal('explicit_cc'), from: address,
  to: z.array(address).min(1).max(32), cc: z.array(address).min(1).max(32) });
export const draftReceipt = z.strictObject({ emailId: mailId, threadId: mailId,
  url: z.string().regex(/^https:\/\/app\.fastmail\.com\/mail\/Archive\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?u=[a-f0-9]{8}$/) });
const id = z.uuid();
const short = z.string().trim().min(1).max(400);
const instruction = z.string().trim().min(1).max(6000);
const singleLine = short.regex(/^[^\u0000-\u001f\u007f]+$/u);
export const catalog = z.object({ accountId: mailId, folders: z.array(z.object({
  id: mailId, path: z.string().min(1).max(512), inbox: z.boolean(),
})).max(2048) });
/** The only Review setting. Changing it ends the current review and starts the new one. */
export const mailbox = z.strictObject({ accountId: mailId, mailboxId: mailId });
const url = z.string().max(2048).refine(value => {
  try {
    const parsed = new URL(value);
    return parsed.origin === 'https://app.fastmail.com' && parsed.pathname.startsWith('/mail/') && !parsed.username && !parsed.password;
  } catch { return false; }
}, 'Use a resolved Fastmail link.');
export const gtdTarget = z.strictObject({
  kind: z.enum(['area', 'project']), source: z.string().min(1).max(1100), id: z.string().min(1).max(1024),
  title: singleLine, href: z.string().regex(/^\/plugins\/gtd\/(areas|projects)\/[A-Za-z0-9_-]{1,12000}$/),
});
const areaTarget = gtdTarget.extend({ kind: z.literal('area') });
const projectTarget = gtdTarget.extend({ kind: z.literal('project') });
const projectTitle = singleLine.max(240).refine(value =>
  !value.startsWith('.') && !/[<>:"/\\|?*#\[\]]/.test(value) && new TextEncoder().encode(value).length <= 252);
const recommended = { recommended: z.boolean().default(false).describe('Select this item by default.') };
const unsubscribeNomination = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  link: z.number().int().min(1).max(200),
  kind: z.enum(['newsletter', 'recurring_promotion']),
});
const calendarText = z.string().trim().min(1).max(240).regex(/^[^\u0000-\u001f\u007f]+$/u);
const calendarId = z.string().min(1).max(1024).regex(/^[^\u0000-\u001f\u007f]+$/u);
const window = z.strictObject({ after: z.iso.datetime(), before: z.iso.datetime() }).describe('UTC search range, at most 31 days.');
const fastmailCalendar = z.strictObject({ provider: z.literal('fastmail'), calendarId, query: calendarText,
  windows: z.array(window).min(1).max(2) }).describe('A Fastmail calendar. Review finds the event by query within the windows.');
const googleCalendar = z.strictObject({ provider: z.literal('google'), account: z.email().max(320), calendarId: calendarId.default('primary'),
  query: calendarText.optional(), window: window.optional() }).describe('The Google Calendar of a connected Google account.');
const response = z.enum(['accepted', 'tentative', 'declined']);

const correspondenceItem = z.strictObject({ type: z.literal('correspondence'), ...recommended, project: projectTarget });
const archiveAfterGtd = z.enum(['accepted', 'applied']).optional()
  .describe('When this approved step permits archive. Defaults to applied. Use accepted only for an explicit handoff to GTD.');
const actionFields = {
  title: singleLine, target: gtdTarget, context: singleLine.max(240).optional(), due: z.iso.date().optional(), archiveAfterGtd,
};
export const customId = z.uuid();
export const customItem = z.strictObject({
  type: z.literal('custom'), id: customId, recommended: z.literal(false).default(false),
  evidenceIds: z.array(mailId).min(1).max(5).refine(ids => new Set(ids).size === ids.length),
  operation: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('link_conversation'), project: projectTarget }),
    z.strictObject({ kind: z.literal('add_action'), ...actionFields }),
    z.strictObject({
      kind: z.literal('follow_up'), intent: z.enum(['investigate', 'prepare_reply', 'prepare_update', 'coordinate']),
      target: singleLine.max(160), effect: singleLine.max(260), blocksArchive: z.boolean(),
    }),
  ]),
}).describe('A distinct unchecked custom row. Preserve its UUID when correcting the same proposal.');
export type CustomItem = z.infer<typeof customItem>;
export const checklistId = z.union([z.string().regex(/^i[0-9]$/), customId]);

export const checklistItem = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('project'), ...recommended, area: areaTarget, title: projectTitle,
    expectedId: z.string().min(1).max(1024), archiveAfterGtd }).describe('Create a GTD project in the verified Area.'),
  z.strictObject({ type: z.literal('action'), ...recommended,
    title: singleLine.describe('Action text in Markdown. Write each person as a link to their GTD People note, such as [[People/Alex Example]].'),
    target: gtdTarget,
    context: singleLine.max(240).optional(), due: z.iso.date().optional(), archiveAfterGtd })
    .describe('Add a GTD action to an existing Area or project. If a project item is also selected, the action goes in the new project.'),
  z.strictObject({ type: z.literal('draft'), ...recommended, title: singleLine, body: instruction, archiveAfterGtd,
    cc: z.array(address).min(1).max(32).optional(), from: address.optional() })
    .describe('Save a Fastmail reply draft. Requires the action item. Supply exact Cc addresses for explicit Cc. The draft is never sent.'),
  z.strictObject({ type: z.literal('contact'), ...recommended })
    .describe('Add the exact sender address to Fastmail Contacts.'),
  z.strictObject({ type: z.literal('contact_address'), recommended: z.literal(false).default(false),
    contactId: singleLine.describe('Exact Fastmail personal contact ID returned by search_contacts.'),
    existingAddress: z.email().max(320).describe('One verified email address already on that contact.') })
    .describe('Add the exact message sender address to the existing contact the owner identified.'),
  correspondenceItem.describe('Link this conversation to an existing GTD project’s correspondence.'),
  z.strictObject({ type: z.literal('route'), ...recommended, group: z.enum(['Paperwork', 'Feed']) })
    .describe('Add the sender to the Paperwork or Feed contact group, creating the contact if needed.'),
  z.strictObject({ type: z.literal('unsubscribe'), ...recommended, nomination: unsubscribeNomination.optional() })
    .describe('Offer to unsubscribe from the exact email’s mailing list. An optional nomination refers to a link in the URL-free message evidence.'),
  z.strictObject({ type: z.literal('event'), ...recommended, calendar: z.discriminatedUnion('provider', [fastmailCalendar, googleCalendar]),
    eventId: calendarId.optional().describe('Change this existing event’s start time. Omit to add a new event.'),
    sourceEmailId: mailId.nullable().optional().describe('For a digital ticket, the exact reviewed email containing the ticket or its access details. Use null when the ticket email is unclear.'),
    title: calendarText, start: z.iso.datetime({ local: true }).describe('New local start time.'),
    timeZone: z.string().min(1).max(128), duration: z.iso.duration() })
    .describe('Add an event, or move an existing event to a new start time. A Google event without eventId needs query and window to check for duplicates.'),
  z.strictObject({ type: z.literal('invitation'), ...recommended,
    calendar: z.discriminatedUnion('provider', [fastmailCalendar.extend({ invited: z.email().max(320)
      .describe('The exact invited attendee address from the invitation.') }), googleCalendar]),
    eventId: calendarId.describe('For Google, the event ID; an iCalendar UID ending in @google.com gives it without that suffix.'),
    response })
    .describe('Answer an invitation from the account that was actually invited, including Gmail invitations read in Fastmail.'),
  customItem,
]);
export type ChecklistItem = z.infer<typeof checklistItem>;
export type ItemType = ChecklistItem['type'];
// Rows run in this order when they are selected together, followed by the archive.
export const executionOrder: ItemType[] = ['project', 'action', 'draft', 'correspondence', 'contact', 'contact_address', 'route', 'event', 'invitation', 'unsubscribe', 'custom'];

export const proposal = z.strictObject({
  context: instruction.max(1100).describe('Agent advice in simple Markdown. Lead with what the owner needs to do or know. Use short paragraphs or bullets for material dependencies and uncertainty.'),
  excerpt: z.string().trim().min(1).max(600).optional()
    .describe('A short verbatim quote of the most relevant lines of the sender’s message. Skip forward headers, signatures and quoted history.'),
  sender: z.strictObject({ address: z.email().max(320), name: singleLine.optional(),
    avatar: z.string().max(100000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
  }).optional(),
  area: areaTarget.optional(),
  project: projectTarget.optional(),
  senderRouting: z.enum(['Feed', 'Paperwork', 'no_suggestion']).optional().describe(
    'In Screener, offer the policy-supported destination unchecked, or use no_suggestion to suppress the automatic Contacts row without offering a destination.'),
  items: z.array(checklistItem).max(8).default([]),
}).refine(value => new Set(value.items.map(item => item.type === 'custom' ? item.id : item.type)).size === value.items.length &&
  (!value.items.some(item => item.type === 'draft') || value.items.some(item => item.type === 'action')),
'Use distinct custom row IDs, one row per typed action, and include the action with a reply draft.')
  .refine(value => !value.items.some(item => item.type === 'contact_address') ||
    !value.items.some(item => item.type === 'contact' || item.type === 'route'),
  'An existing-contact address update cannot be combined with contact creation or sender routing.')
  .refine(value => !value.items.some(item => item.type === 'draft' && item.from && !item.cc),
    'An explicit sending address requires the reply draft with Cc.');
export type Proposal = z.infer<typeof proposal>;
export const preparationCard = proposal.safeExtend({ recheckKey: z.hash('sha256').optional() });

// Reasons Fastmail gives when it cannot read a body as text. Standing rules use them; cards do not read bodies.
export const bodyUnavailable = z.enum(['no_visible_html', 'incomplete_html', 'body_fetch_limit', 'text_limit', 'body_parts_limit', 'no_readable_body']);
const message = z.object({
  id: mailId, subject: z.string().max(400), url, receivedAt: z.iso.datetime({ offset: true }),
});
const messageDate = message.pick({ id: true, subject: true, receivedAt: true });
/** Card metadata. The quote comes from the preparing agent's excerpt. */
export const mailCard = z.object({ message, sender: z.email().optional() });
export const replyContext = z.object({
  status: z.enum(['checked', 'partial', 'unavailable']),
  drafts: z.array(message).max(10), sent: z.array(message).max(10),
});
export type ReplyContext = z.infer<typeof replyContext>;

/** How the action row shows its GTD action. People are only those verified against GTD People notes. */
export const actionDisplay = z.object({
  text: z.string().max(1200), contextColors: z.record(z.string(), z.string().regex(/^#[0-9a-f]{6}$/i)),
  target: gtdTarget, newProject: z.string().max(400).optional(), due: z.iso.date().optional(),
  people: z.array(z.object({ link: z.string().max(300), name: z.string().max(240),
    href: z.string().regex(/^\/plugins\/gtd\/people\/[A-Za-z0-9_-]{1,12000}$/) })).max(20),
});
export type ActionDisplay = z.infer<typeof actionDisplay>;
export const eventSourceDisplay = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), subject: z.string().max(400), receivedAt: z.iso.datetime({ offset: true }) }),
  z.object({ status: z.literal('unavailable'), reason: z.string().max(300) }),
]);
export const itemStatus = z.enum(['done', 'needs_you', 'not_run', 'pending']);
const followUpBinding = { revision: id, rowId: customId };
const followUpSummary = z.string().trim().min(1).max(400);
export const followUpReport = z.discriminatedUnion('outcome', [
  z.strictObject({ ...followUpBinding, outcome: z.literal('done'), summary: followUpSummary }),
  z.strictObject({ ...followUpBinding, outcome: z.enum(['needs_you', 'unconfirmed']), summary: followUpSummary, nextStep: followUpSummary }),
]);
export type FollowUpReport = z.infer<typeof followUpReport>;
const preparedItem = z.object({
  id: checklistId, type: z.string(), label: z.string().max(300), detail: z.string().max(1200),
  recommended: z.boolean(), available: z.boolean(), problem: z.string().max(300).optional(),
  blocksArchive: z.boolean().optional(), required: z.literal(true).optional(), requires: z.string().optional(), preview: z.string().max(6000).optional(),
  action: actionDisplay.optional(), archiveAfterGtd: z.literal('accepted').optional(),
  draftEnvelope: draftEnvelope.optional(), eventSource: eventSourceDisplay.optional(),
});
const recheckStatus = z.enum(['queued', 'working', 'recovered', 'failed']);
/** The BB thread that can resolve a Needs you entry, or that one can be started for it. */
export const attentionThread = z.discriminatedUnion('state', [
  z.object({ state: z.literal('open'), threadId: z.string(), role: z.enum(['review', 'earlier_review', 'help']) }),
  z.object({ state: z.literal('start') }),
]);
export const conversationStatus = z.enum(['found', 'screening', 'preparing', 'ready', 'applying', 'done', 'needs_you', 'blocked', 'moved']);
const result = z.object({
  status: z.enum(['done', 'needs_you']), sentence: z.string().max(600),
  items: z.array(z.object({ id: z.string(), label: z.string(), type: z.string().optional(), status: itemStatus, sentence: z.string().max(400),
    nextStep: followUpSummary.optional(), followUpOutcome: z.enum(['done', 'needs_you', 'unconfirmed']).optional(),
    diagnostic: correspondenceDiagnostic.optional(), draft: draftReceipt.optional(), eventId: z.string().max(1024).optional() })),
  archiveState: z.enum(['confirmed', 'unconfirmed', 'partial', 'not_run']).optional(),
  automatic: z.string().max(400).optional(), archiveHeld: z.literal(true).optional(),
  markedDoneAt: z.number().int().positive().optional(),
});
const row = z.object({
  conversationId: mailId, subject: z.string().max(400), status: conversationStatus,
  lane: z.enum(['up_next', 'preparing', 'now', 'applying', 'done']).nullable(),
  work: z.enum(['queued', 'running', 'follow_up', 'archive', 'gtd']).optional(),
  attention: z.object({ reason: z.string(), nextStep: z.string(), thread: attentionThread }).optional(),
  chatArchive: z.enum(['checking', 'busy', 'dependent', 'unconfirmed', 'archived']).optional(),
  threadId: z.string().optional(), emailCount: z.number().int().nonnegative(),
  markDoneKey: z.hash('sha256').optional(),
  recheckKey: z.hash('sha256').optional(),
  recheck: z.object({ status: recheckStatus }).optional(),
  archiveResultKey: z.hash('sha256').optional(), resultArchived: z.literal(true).optional(),
  mail: mailCard.optional(), sourceUrl: url.optional(), revision: id.optional(),
  card: z.object({ context: z.string(), excerpt: z.string().optional(), sender: proposal.shape.sender, area: areaTarget.optional(), project: projectTarget.optional(),
    otherMessages: z.array(messageDate).optional(),
    items: z.array(preparedItem), replies: replyContext.optional() }).optional(),
  refresh: z.discriminatedUnion('status', [
    z.object({ status: z.literal('working') }),
    z.object({ status: z.literal('failed'), message: z.string().max(300) }),
  ]).optional(),
  notice: z.string().max(300).optional(), detail: z.string().max(300).optional(), result: result.optional(),
});
export const automaticArchive = z.object({
  emailId: mailId, subject: z.string().max(400), ruleTitle: z.string().max(400).optional(),
});
const view = z.object({
  revision: z.number(),
  session: z.object({
    id, mailbox, folder: z.string(),
    phase: z.enum(['active', 'switching', 'clear']),
    parentThreadId: z.string().optional(),
    current: mailId.nullable(),
    attentionCount: z.number().int().nonnegative(),
    counts: z.object({ total: z.number().int().nonnegative(), finished: z.number().int().nonnegative(),
      automatic: z.number().int().nonnegative(), moved: z.number().int().nonnegative(), complete: z.boolean() }),
    discovery: z.enum(['loading', 'retrying', 'verified']),
    activity: z.array(z.enum(['rules', 'discovering', 'screening', 'preparing', 'applying', 'switching'])),
    cleanup: z.object({ archives: z.array(automaticArchive.extend({
      archiveResultKey: z.hash('sha256').optional(), resultArchived: z.literal(true).optional(),
    })), archived: z.number().int().nonnegative(),
      ambiguous: z.number().int().nonnegative(), blocked: z.number().int().nonnegative(),
      uncertain: z.number().int().nonnegative(), issue: z.string().optional() }),
    conversations: z.array(row),
  }).nullable(),
});
export type View = z.output<typeof view>;
export const submission = z.strictObject({
  sessionId: id, conversationId: mailId, requestId: id, revision: id,
  selected: z.array(checklistId).max(10),
  includeEventSourceLink: z.literal(true).optional(),
});
export const skip = z.strictObject({ sessionId: id, conversationId: mailId });
export const refresh = skip.extend({ revision: id });
export const recheck = skip.extend({ recheckKey: z.hash('sha256') });
export const revision = z.strictObject({ revision: id, proposal });
export const refreshedRevision = revision.extend({ refreshId: id });
const resultKey = z.hash('sha256');
const resultArchiveOutput = z.object({ view, outcome: z.enum(['archived', 'busy', 'dependent', 'unconfirmed']) });
export const deckRpc = {
  deckFolders: { input: z.null(), output: catalog },
  deckRead: { input: z.null(), output: view },
  deckStart: { input: mailbox, output: view },
  deckSubmit: { input: submission, output: view },
  deckSkip: { input: skip, output: view },
  deckRefresh: { input: refresh, output: view },
  deckRecheck: { input: recheck, output: z.object({ status: recheckStatus, view }) },
  deckOpenThread: {
    input: skip,
    output: z.object({ view, outcome: z.enum(['opened', 'started', 'unconfirmed']), threadId: z.string().optional(),
      role: z.enum(['review', 'earlier_review', 'help']).optional() }),
  },
  deckMarkDone: {
    input: skip.extend({ resultKey }),
    output: z.object({ view, outcome: z.literal('done') }),
  },
  deckArchiveResult: {
    input: z.union([skip.extend({ resultKey }), z.strictObject({ sessionId: id, emailId: mailId, resultKey })]),
    output: resultArchiveOutput,
  },
};
