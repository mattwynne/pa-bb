import { createHash } from 'node:crypto';
import { z } from 'zod';

const key = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const cursor = z.string().min(1).max(4096);
const maxMimeBytes = 32 * 1024 * 1024;
const maxRawChars = Math.ceil(maxMimeBytes * 4 / 3) + 4;
const account = z.object({ id: key, email: z.email().max(320) });
const page = z.object({ ids: z.array(key).max(25), next: cursor.nullable(), restart: z.boolean().optional() });
const threadId = z.string().regex(/^[0-9a-f]{1,64}$/);
const gmailMessage = z.object({ id: key, threadId: threadId.optional(), raw: z.unknown().optional() });
const invalidRawCharacter = /[^A-Za-z0-9_-]/;
const raw = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), mime: z.string().max(maxRawChars) }),
  z.object({ status: z.enum(['missing', 'too_large']) }),
]);
export const archiveConversationInput = z.object({
  accountId: key,
  rfcMessageId: z.string().max(254).regex(/^[A-Za-z0-9._%+!$&*='~-]+@[A-Za-z0-9.-]+$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export const archiveConversation = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), url: z.string().max(2048) }).strict(),
  z.object({ status: z.enum(['ambiguous', 'unresolved', 'unavailable']) }).strict(),
]);
export const emailArchiveContract = {
  emailArchiveConversation: { input: archiveConversationInput, output: archiveConversation },
  emailArchiveAccounts: { input: z.null(), output: z.array(account).max(100) },
  emailArchivePage: { input: z.object({ accountId: key, cursor: cursor.nullable() }), output: page },
  emailArchiveMessage: { input: z.object({ accountId: key, messageId: key }), output: raw },
};

type MailReadCategory = 'authorization' | 'rate_limited' | 'provider_rejected' | 'size_limit' | 'invalid_response'
  | 'transport' | 'body_read' | 'raw_missing' | 'raw_invalid' | 'message_mismatch';
export class MailReadError extends Error {
  readonly category: MailReadCategory;
  constructor(category: MailReadCategory) {
    super('Gmail archive read failed.');
    this.category = category;
  }
}

export async function readGmailJson(response: Response, limit: number, signal?: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw new MailReadError('invalid_response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    while (true) {
      const result = await reader.read().catch(error => {
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
        throw new MailReadError('body_read');
      });
      signal?.throwIfAborted();
      if (result.done) break;
      size += result.value.length;
      if (size > limit) throw new MailReadError('size_limit');
      chunks.push(result.value);
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown; }
    catch { throw new MailReadError('invalid_response'); }
  } finally { signal?.removeEventListener('abort', cancel); cancel(); reader.releaseLock(); }
}

export function gmailArchive(access: (subject: string) => Promise<string>, request = fetch) {
  async function get(subject: string, path: string, query: URLSearchParams, signal: AbortSignal) {
    signal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    const token = await access(subject);
    signal.throwIfAborted();
    return request(`https://gmail.googleapis.com/gmail/v1/users/me/${path}?${query}`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal,
    }).catch(() => {
      signal.throwIfAborted();
      throw new MailReadError('transport');
    });
  }
  function rejected(response: Response): never {
    void response.body?.cancel().catch(() => {});
    throw new MailReadError([401, 403].includes(response.status) ? 'authorization'
      : response.status === 429 ? 'rate_limited' : 'provider_rejected');
  }
  async function readMessage(accountId: string, messageId: string, signal: AbortSignal, exact?: { maxBytes: number }): Promise<{ status: 'ok'; bytes: Buffer; threadId?: string } | { status: 'missing' | 'too_large' }> {
    const limit = exact?.maxBytes ?? maxMimeBytes;
    signal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    const response = await get(accountId, 'messages/' + encodeURIComponent(messageId), new URLSearchParams({ format: 'raw' }), signal);
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      return { status: 'missing' };
    }
    if (!response.ok) rejected(response);
    let body: unknown;
    try { body = await readGmailJson(response, Math.ceil(limit * 4 / 3) + 4 + 64 * 1024, signal); }
    catch (error) {
      if (error instanceof MailReadError && error.category === 'size_limit') return { status: 'too_large' };
      throw error;
    }
    const message = gmailMessage.safeParse(body);
    if (!message.success) throw new MailReadError('invalid_response');
    if (message.data.id !== messageId) throw new MailReadError(exact ? 'message_mismatch' : 'invalid_response');
    const encoded = message.data.raw;
    if (encoded == null || encoded === '') throw new MailReadError('raw_missing');
    if (typeof encoded !== 'string') throw new MailReadError('raw_invalid');
    // Look for an invalid character without matching the entire MIME payload.
    const unpadded = encoded.replace(/={1,2}$/, '');
    if (!unpadded || invalidRawCharacter.test(unpadded)) throw new MailReadError('raw_invalid');
    if (Math.floor(unpadded.length * 3 / 4) > limit) return { status: 'too_large' };
    const mime = Buffer.from(unpadded, 'base64url');
    const padding = '='.repeat((4 - unpadded.length % 4) % 4);
    if (!mime.length || (exact && (mime.toString('base64url') !== unpadded || (encoded !== unpadded && encoded !== unpadded + padding))))
      throw new MailReadError('raw_invalid');
    return { status: 'ok', bytes: mime, threadId: message.data.threadId };
  }
  return {
    readMessage,
    async page(accountId: string, token: string | null, signal: AbortSignal): Promise<z.infer<typeof page>> {
      const query = new URLSearchParams({ maxResults: '25', includeSpamTrash: 'true' });
      if (token) query.set('pageToken', token);
      const response = await get(accountId, 'messages', query, signal);
      if (token && response.status === 400) {
        void response.body?.cancel().catch(() => {});
        return { ids: [], next: null, restart: true };
      }
      if (!response.ok) rejected(response);
      const body = z.object({
        messages: z.array(z.object({ id: key })).max(25).default([]),
        nextPageToken: cursor.optional(),
      }).parse(await readGmailJson(response, 64 * 1024));
      return { ids: body.messages.map(message => message.id), next: body.nextPageToken ?? null };
    },
    async message(accountId: string, messageId: string, signal: AbortSignal): Promise<z.infer<typeof raw>> {
      const item = await readMessage(accountId, messageId, signal);
      return item.status === 'ok' ? { status: 'ok', mime: item.bytes.toString('base64') } : item;
    },
    async conversation({ accountId, rfcMessageId, sha256 }: z.infer<typeof archiveConversationInput>, signal: AbortSignal) {
      const query = new URLSearchParams({
        q: 'rfc822msgid:<' + rfcMessageId + '>', includeSpamTrash: 'true', maxResults: '5',
      });
      const response = await get(accountId, 'messages', query, signal);
      if (!response.ok) rejected(response);
      const result = z.object({
        messages: z.array(z.object({ id: key, threadId })).max(5).default([]),
        nextPageToken: cursor.optional(),
      }).parse(await readGmailJson(response, 64 * 1024));
      if (result.nextPageToken) return { status: 'ambiguous' } as const;
      if (new Set(result.messages.map(message => message.id)).size !== result.messages.length)
        throw new MailReadError('invalid_response');
      const matches = new Map<string, string>();
      for (const candidate of result.messages) {
        const item = await readMessage(accountId, candidate.id, signal);
        if (item.status === 'missing') return { status: 'unresolved' } as const;
        if (item.status !== 'ok') continue;
        if (item.threadId !== candidate.threadId) throw new MailReadError('invalid_response');
        if (createHash('sha256').update(item.bytes).digest('hex') === sha256)
          matches.set(candidate.threadId, candidate.id);
      }
      if (matches.size > 1) return { status: 'ambiguous' } as const;
      const match = matches.entries().next().value;
      return match ? { status: 'match' as const, threadId: match[0], messageId: match[1] } : { status: 'unresolved' as const };
    },
  };
}
