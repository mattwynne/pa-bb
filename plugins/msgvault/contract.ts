import { z } from 'zod';

export const providerId = z.enum(['google-workspace', 'fastmail']);
export type ProviderId = z.infer<typeof providerId>;
export const accountKey = z.string().regex(/^[a-f0-9]{64}$/);
const remoteId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
export const accounts = z.array(z.object({ id: remoteId, email: z.string().min(1).max(320) })).max(100);
export const page = z.object({
  ids: z.array(remoteId).max(25),
  next: z.string().max(4096).nullable(),
  restart: z.boolean().optional(),
});
export const maxMimeBytes = 32 * 1024 * 1024;

function hasBase64Alphabet(value: string): boolean {
  // Scan directly so multi-megabyte messages don't exhaust the regex engine's stack.
  let end = value.length;
  if (value[end - 1] === '=') end--;
  if (value[end - 1] === '=') end--;
  if (end === 0) return false;
  for (let index = 0; index < end; index++) {
    const code = value.charCodeAt(index);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isDigit = code >= 48 && code <= 57;
    if (!isLetter && !isDigit && code !== 43 && code !== 47) return false;
  }
  return true;
}

export const message = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    mime: z.string().min(1).max(Math.ceil(maxMimeBytes * 4 / 3) + 4, { abort: true })
      .refine(hasBase64Alphabet, 'Invalid Base64 message'),
  }),
  z.object({ status: z.enum(['missing', 'too_large']) }),
]);
export const archiveSearchInput = z.object({
  query: z.string().trim().min(1).max(1500).refine(value => !value.includes('\0')),
  account: accountKey.optional(),
  limit: z.number().int().min(1).max(30).default(15),
});
export const archiveSelection = z.object({ account: accountKey, id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
export const rfcMessageId = z.string().max(254).regex(/^[A-Za-z0-9._%+!$&*='~-]+@[A-Za-z0-9.-]+$/);
export const providerConversation = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), url: z.url({ protocol: /^https$/ }).max(2048) }).strict(),
  z.object({ status: z.enum(['ambiguous', 'unresolved', 'unavailable']) }).strict(),
]);
export const archivedConversation = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), url: z.url({ protocol: /^https$/ }).max(2048), title: z.string().min(1).max(400) }).strict(),
  z.object({ status: z.enum(['ambiguous', 'unresolved', 'unavailable']) }).strict(),
]);
export const archivedMailMatches = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), matches: z.array(archiveSelection.extend({
    email: z.string().max(320), subject: z.string().max(400), from: z.string().max(320).nullable(), sentAt: z.string().nullable(),
  })).max(30), partial: z.boolean(), hasMore: z.boolean() }),
  z.object({ status: z.enum(['unconfigured', 'unavailable']) }),
]);
export const accountView = z.object({
  key: accountKey,
  provider: providerId,
  email: z.string(),
  connected: z.boolean(),
  selected: z.boolean(),
  phase: z.enum(['off', 'queued', 'indexing', 'searchable', 'paused', 'error']),
  indexed: z.number(),
  omitted: z.number(),
  completedAt: z.string().nullable(),
  error: z.enum(['provider', 'msgvault', 'storage']).nullable(),
});
export const rpcContract = {
  status: { input: z.object({ refresh: z.literal(true) }).nullable(), output: z.object({
    runtime: z.enum(['ready', 'missing', 'unsupported', 'unavailable']),
    providers: z.array(z.object({ id: providerId, status: z.enum(['ready', 'empty', 'unavailable']) })),
    accounts: z.array(accountView),
  }) },
  selectAccount: {
    input: z.object({ key: accountKey, selected: z.boolean() }),
    output: z.null(),
  },
  refreshAccount: { input: z.object({ key: accountKey }), output: z.null() },
};
