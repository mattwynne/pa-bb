import { z } from 'zod';

export const mailId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const id = z.uuid();
const short = z.string().trim().min(1).max(400);
const instruction = z.string().trim().min(1).max(6000);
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
export const card = z.strictObject({
  summary: z.string().trim().min(1).max(850),
  recommendation: z.string().trim().min(1).max(650),
  links: z.array(z.strictObject({ label: short, url })).max(8),
  options: z.array(z.strictObject({ label: z.string().trim().min(1).max(100), instruction, primary: z.boolean().optional() })).min(2).max(3),
}).refine(value => value.options.filter(option => option.primary).length <= 1 && new Set(value.options.map(option => option.label)).size === value.options.length,
  'Use distinct options and at most one primary option.');
export const report = z.strictObject({
  status: z.enum(['done', 'needs_you', 'blocked']),
  sentence: z.string().trim().min(1).max(480).regex(/^[^\r\n]+$/),
});
const target = { sessionId: id, conversationId: mailId, requestId: id };
export const submission = z.discriminatedUnion('kind', [
  z.strictObject({ ...target, kind: z.literal('option'), option: z.number().int().min(0).max(2) }),
  z.strictObject({ ...target, kind: z.literal('decision'), text: instruction }),
  z.strictObject({ ...target, kind: z.literal('question'), text: instruction }),
]);
const row = z.object({
  conversationId: mailId, subject: z.string().max(400), threadId: z.string().optional(),
  status: z.enum(['waiting', 'preparing', 'ready', 'current', 'queued', 'working', 'done', 'needs_you', 'blocked']),
  card: card.optional(), detail: z.string().optional(), questionPending: z.boolean(),
});
const view = z.object({
  revision: z.number(),
  session: z.object({
    id, scope, folder: z.string(), phase: z.enum(['active', 'stopped', 'complete']),
    current: mailId.nullable(), rows: z.array(row), lane: z.object({ conversationId: mailId, kind: z.enum(['decision', 'question']) }).nullable(),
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
