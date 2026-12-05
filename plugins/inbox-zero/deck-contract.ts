import { z } from 'zod';

export const mailId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const id = z.uuid();
const short = z.string().trim().min(1).max(400);
const instruction = z.string().trim().min(1).max(6000);
const singleLine = short.regex(/^[^\u0000-\u001f\u007f]+$/u);
export const catalog = z.object({ accountId: mailId, folders: z.array(z.object({
  id: mailId, path: z.string().min(1).max(512), inbox: z.boolean(),
})).max(2048) });
export const scope = z.strictObject({
  accountId: mailId, mailboxId: mailId, order: z.enum(['oldest', 'newest']).default('oldest'),
  lookAhead: z.number().int().min(1).max(3).default(2),
});
const url = z.string().max(2048).refine(value => {
  if (/^\/plugins\/gtd\/(?:projects|areas)\/[A-Za-z0-9_-]+$/.test(value)) return true;
  try {
    const parsed = new URL(value);
    return parsed.origin === 'https://app.fastmail.com' && parsed.pathname.startsWith('/mail/') && !parsed.username && !parsed.password;
  } catch { return false; }
}, 'Use a resolved Fastmail or GTD link.');
const option = z.strictObject({ label: z.string().trim().min(1).max(100), instruction, primary: z.boolean().optional() });
const legacyCard = z.strictObject({
  summary: z.string().trim().min(1).max(850),
  recommendation: z.string().trim().min(1).max(650),
  links: z.array(z.strictObject({ label: short, url })).max(8),
  options: z.array(option).min(2).max(3),
}).refine(value => value.options.filter(option => option.primary).length <= 1 && new Set(value.options.map(option => option.label)).size === value.options.length,
  'Use distinct options and at most one primary option.');
export const gtdTarget = z.strictObject({
  kind: z.enum(['area', 'project']), source: z.string().min(1).max(1100), id: z.string().min(1).max(1024),
  title: singleLine, href: z.string().regex(/^\/plugins\/gtd\/(areas|projects)\/[A-Za-z0-9_-]{1,12000}$/),
});
export const choices = z.array(z.enum(['project', 'action', 'draft', 'contact'])).max(4)
  .refine(value => new Set(value).size === value.length && (!value.includes('draft') || value.includes('action')),
    'Select each choice once, and select the GTD action before saving its reply draft.');
export const proposal = z.strictObject({
  context: instruction.max(1100),
  sender: z.strictObject({ address: z.email().max(320), name: singleLine.optional(),
    avatar: z.string().max(100000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
  }).optional(),
  area: gtdTarget.extend({ kind: z.literal('area') }).optional(),
  project: gtdTarget.extend({ kind: z.literal('project') }).optional(),
  create: z.strictObject({ title: singleLine.max(240).refine(value =>
    !value.startsWith('.') && !/[<>:"/\\|?*#\[\]]/.test(value) && new TextEncoder().encode(value).length <= 252),
    expectedId: z.string().min(1).max(1024) }).optional(),
  action: z.strictObject({ title: singleLine, destination: z.enum(['area', 'project']), context: singleLine.max(240).optional(),
    due: z.iso.date().optional() }).optional(),
  draft: z.strictObject({ title: singleLine, body: instruction.max(6000) }).optional(),
  defaults: choices,
  options: z.array(option).max(3).default([]),
}).superRefine((value, ctx) => {
  if ((value.create && !value.area) || (value.action && !value[value.action.destination]) ||
      (value.draft && !value.action) || value.defaults.some(choice => !availableChoices(value).includes(choice))) {
    ctx.addIssue({ code: 'custom', message: 'Use verified destinations and select only operations on this card.' });
  }
});
export type ChoiceId = z.infer<typeof choices>[number];
export function availableChoices(value: Pick<z.infer<typeof proposal>, 'create' | 'action' | 'draft'>): ChoiceId[] {
  const available: ChoiceId[] = [];
  if (value.create) available.push('project');
  if (value.action) available.push('action');
  if (value.draft) available.push('draft');
  return available;
}
export const card = z.union([proposal, legacyCard]);
export const bodyUnavailable = z.enum(['no_visible_html', 'incomplete_html', 'body_fetch_limit', 'text_limit']);
export const unavailableBodyDetail: Record<z.infer<typeof bodyUnavailable>, string> = {
  no_visible_html: 'Fastmail returned HTML with no readable text. Open the original to review it.',
  incomplete_html: 'Fastmail returned incomplete HTML with no readable excerpt. Open the original to review it.',
  body_fetch_limit: 'The Fastmail body exceeded the download limit. Open the original to review it.',
  text_limit: 'The email body exceeded the review text limit. Open the original to review it.',
};
const message = z.object({
  id: mailId, subject: z.string().max(400), url, receivedAt: z.iso.datetime({ offset: true }),
  excerpt: z.string().max(600), partial: z.literal(true).optional(),
});
export const mailCard = z.object({
  message, sender: z.email().optional(), total: z.number().int().positive(),
  context: z.array(message).max(12), incomplete: z.boolean(), bodyUnavailable: bodyUnavailable.optional(),
});
export const report = z.strictObject({
  status: z.enum(['done', 'needs_you', 'blocked']),
  sentence: z.string().trim().min(1).max(480).regex(/^[^\r\n]+$/),
});
const target = { sessionId: id, conversationId: mailId, requestId: id };
export const submission = z.discriminatedUnion('kind', [
  z.strictObject({ ...target, kind: z.literal('option'), option: z.number().int().min(0).max(2), approvalRevision: id.optional() }),
  z.strictObject({ ...target, kind: z.literal('decision'), text: instruction }),
  z.strictObject({ ...target, kind: z.literal('question'), text: instruction }),
  z.strictObject({ ...target, kind: z.literal('checklist'), approvalRevision: id, selected: choices }),
]);
export const revision = z.strictObject({ approvalRevision: id, proposal });
const row = z.object({
  conversationId: mailId, subject: z.string().max(400), threadId: z.string().optional(),
  status: z.enum(['waiting', 'preparing', 'ready', 'current', 'queued', 'working', 'done', 'needs_you', 'blocked', 'moved']),
  card: card.optional(), detail: z.string().optional(), questionPending: z.boolean(),
  mail: mailCard.optional(), approvalRevision: id.optional(),
  contactAvailable: z.literal(true).optional(),
  reviewedEmailCount: z.number().int().positive().optional(),
  previousChat: z.object({ text: instruction, reply: instruction.optional(), interrupted: z.boolean() }).optional(),
});
export const automaticArchive = z.object({
  emailId: mailId, subject: z.string().max(400), ruleTitle: z.string().max(400).optional(),
});
const view = z.object({
  revision: z.number(),
  session: z.object({
    id, scope, folder: z.string(), phase: z.enum(['active', 'stopped', 'complete']),
    parentThreadId: z.string().optional(), archivePending: z.literal(true).optional(), stoppedByArchive: z.literal(true).optional(),
    current: mailId.nullable(), rows: z.array(row), lane: z.object({ conversationId: mailId, kind: z.enum(['decision', 'question']) }).nullable(),
    reviewed: z.number().int().nonnegative(),
    progress: z.object({
      total: z.number().int().nonnegative().nullable(),
      discovered: z.number().int().nonnegative().optional(),
      screening: z.literal(true).optional(),
      moved: z.number().int().nonnegative(),
      discovery: z.enum(['loading', 'retrying', 'verified']),
      skim: z.enum(['scanning', 'complete', 'partial']),
      settling: z.literal(true).optional(),
    }).optional(),
    startup: z.object({
      stage: z.enum(['rules', 'folder', 'screening', 'first_card', 'done']),
      screened: z.number(), total: z.number().nullable(), archived: z.number(), ambiguous: z.number().optional(), blocked: z.number(), uncertain: z.number(),
      automaticArchives: z.array(automaticArchive).optional(),
      issue: z.string().optional(), settling: z.boolean(),
    }).optional(),
    results: z.array(report.extend({ requestId: id, conversationId: mailId })),
  }).nullable(),
});
const sessionRef = z.strictObject({ sessionId: id });
export const deckRpc = {
  deckFolders: { input: z.null(), output: catalog },
  deckRead: { input: z.null(), output: view },
  deckStart: { input: scope, output: view },
  deckSubmit: { input: submission, output: view },
  deckStop: { input: sessionRef.extend({ stopExecution: z.literal(true).optional() }), output: view },
  deckResume: { input: sessionRef, output: view },
};
