import { blockReason } from './mail-dispatch.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { saveOriginal, safeAttachmentName } from './attachment-file.ts';
import { fastmailWebUserId, matchesEmailReadEvidence, messageWebUrl, type EmailReadEvidence } from './email-url.ts';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const account = z.string().min(1).max(320).regex(/^[^\s\x00-\x1f\x7f]+$/);
const mime = z.string().max(255).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/);
export const attachmentDownloadSchema = z.object({
  account, emailId: id, blobId: id,
  expectedName: z.string().min(1).max(255), expectedMimeType: mime,
  expectedSize: z.number().int().min(1).max(MAX_ATTACHMENT_BYTES),
}).strict();
type Request = z.infer<typeof attachmentDownloadSchema>;
type Json = Record<string, any>;
type Options = {
  fetch?: typeof fetch; signal?: AbortSignal;
  mcp: (name: string, args: Json, signal: AbortSignal) => Promise<unknown>;
  location: () => Promise<string>;
  ensureCurrent: () => void;
};
type SessionOptions = Pick<Options, 'fetch' | 'signal' | 'ensureCurrent'>;

export class AttachmentError extends Error {
  stage: string; category: string;
  constructor(stage: string, category: string) {
    super(category === 'account_mismatch'
      ? 'Original download is blocked because the requested JMAP account does not match the authenticated session. Select the account reported by preflight; do not guess. No attachment was downloaded.'
      : category === 'cleanup_failed'
      ? 'Local download cleanup could not be confirmed. A partial or complete file may remain in this thread storage. Inspect it before another download.'
      : 'Original attachment download did not complete. Check Fastmail attachment download setup and the exact attachment metadata; do not bypass a refusal.');
    this.stage = stage; this.category = category;
  }
}
export function attachmentFail(stage: string, category: string): never { throw new AttachmentError(stage, category); }
const object = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const validId = (v: unknown): v is string => typeof v === 'string' && id.safeParse(v).success;
function endpoint(value: unknown, download = false): string {
  try {
    if (typeof value !== 'string' || /[\x00-\x20\x7f]/.test(value)) throw new Error();
    const u = new URL(value);
    // Fastmail advertises sharded API hosts and a separate dedicated content
    // domain. Only the authenticated session's download template may select a
    // fastmailusercontent.com host; agent/sender URLs never reach this function.
    // Metadata stays on the API family used by our JMAP label adapter.
    const allowedHost = /^(?:[a-z0-9-]+\.)?api\.fastmail\.com$/.test(u.hostname) || download &&
      /^(?:[a-z0-9-]+\.)*fastmailusercontent\.com$/.test(u.hostname);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash)
      return attachmentFail('attachment_session', download ? 'download_endpoint_origin' : 'api_endpoint_origin');
    if (!allowedHost) {
      const family = /(?:^|\.)fastmailusercontent\.com$/.test(u.hostname) ? 'content_family' : /(?:^|\.)fastmail\.com$/.test(u.hostname) ? 'fastmail_family' : 'origin';
      return attachmentFail('attachment_session', download ? `download_endpoint_${family}` : 'api_endpoint_origin');
    }
    if (download ? ([...u.searchParams.keys()].length !== 1 || !u.searchParams.get('type')) : Boolean(u.search))
      return attachmentFail('attachment_session', download ? 'download_endpoint_query' : 'api_endpoint_query');
    if (!(download ? u.pathname.startsWith('/jmap/download/') : u.pathname.startsWith('/jmap/')))
      return attachmentFail('attachment_session', download ? 'download_endpoint_path' : 'api_endpoint_path');
    return u.href;
  } catch (error) { if (error instanceof AttachmentError) throw error; return attachmentFail('attachment_session', 'invalid_endpoint'); }
}
async function abortable<T>(work: Promise<T>, signal: AbortSignal, stage: string): Promise<T> {
  let abort: () => void = () => {};
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      abort = () => reject(new AttachmentError(stage, 'cancelled'));
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}
async function bounded(response: Response, limit: number, signal: AbortSignal, stage: string): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return attachmentFail(stage, 'invalid_response');
  const bytes = Buffer.alloc(limit); let size = 0;
  // Explicitly cancel pending reads too; this also bounds synthetic/stalled streams.
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read(); signal.throwIfAborted();
      if (done) break;
      if (value.byteLength > limit - size) return attachmentFail(stage, 'size_limit');
      bytes.set(value, size); size += value.byteLength;
    }
    return bytes.subarray(0, size);
  } catch (error) {
    if (error instanceof AttachmentError) throw error;
    return attachmentFail(stage, signal.aborted ? 'cancelled' : 'transport');
  } finally { signal.removeEventListener('abort', abort); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function mcpJson(result: unknown): unknown {
  if (!object(result) || result.isError) return attachmentFail('attachment_mcp', 'provider_error_result');
  const values: unknown[] = [];
  if (result.structuredContent !== undefined) values.push(result.structuredContent);
  if (Array.isArray(result.content)) for (const p of result.content) {
    if (p?.type === 'text' && typeof p.text === 'string' && p.text.length <= 512 * 1024) {
      try { values.push(JSON.parse(p.text)); } catch { /* Non-JSON is not metadata proof. */ }
    }
  }
  if (!values.length || values.some(v => JSON.stringify(v).length > 512 * 1024)) return attachmentFail('attachment_mcp', 'invalid_response');
  if (values.some(v => !isDeepStrictEqual(v, values[0]))) return attachmentFail('attachment_mcp', 'invalid_response');
  return values[0];
}
function messageIds(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || !value.length || value.length > 16 || value.some(v => typeof v !== 'string' || !v || v.length > 998 || /[\x00-\x20\x7f]/.test(v)))
    return attachmentFail('attachment_ownership', 'invalid_message_identity');
  return value;
}
function receivedAt(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))
    return attachmentFail('attachment_ownership', 'invalid_message_identity');
  return Date.parse(value);
}
class DownloadClient {
  token: string; options: SessionOptions; signal: AbortSignal; api = ''; accountId = ''; username = ''; template = '';
  identityReadAvailable = false;
  submissionAvailable = false;
  constructor(token: string | undefined, options: SessionOptions) {
    if (!token || token.length > 8192 || /[\x00-\x20\x7f]/.test(token)) attachmentFail('attachment_config', 'token_missing_or_invalid');
    this.token = token; this.options = options;
    this.signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(options.signal ? [options.signal] : [])]);
  }
  async request(url: string, stage: string, payload?: Json) {
    try {
      this.signal.throwIfAborted(); this.options.ensureCurrent();
      const response = await abortable((this.options.fetch ?? fetch)(url, {
        method: payload ? 'POST' : 'GET', redirect: 'error', signal: this.signal,
        headers: { Authorization: `Bearer ${this.token}`, ...(payload ? { 'Content-Type': 'application/json' } : { 'Accept-Encoding': 'identity' }) },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      }), this.signal, stage);
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        return attachmentFail(stage, [401, 403, 404, 429].includes(response.status) ? `http_status=${response.status}` : 'http_rejected');
      }
      return response;
    } catch (error) {
      if (error instanceof AttachmentError) throw error;
      return attachmentFail(stage, this.signal.aborted ? 'cancelled' : 'transport');
    }
  }
  async mcp(call: Options['mcp'], name: string, args: Json) {
    try { this.signal.throwIfAborted(); return mcpJson(await abortable(call(name, args, this.signal), this.signal, 'attachment_mcp')); }
    catch (error) { if (error instanceof AttachmentError) throw error; return attachmentFail('attachment_mcp', this.signal.aborted ? 'cancelled' : 'transport'); }
  }
  async json(url: string, stage: string, payload?: Json): Promise<Json> {
    const response = await this.request(endpoint(url), stage, payload);
    const bytes = await bounded(response, 512 * 1024, this.signal, stage);
    try { const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); if (object(v)) return v; } catch { /* fixed diagnostic below */ }
    return attachmentFail(stage, 'invalid_response');
  }
  async method(method: string, properties: Json, using: string[], verifyExport = false) {
    const data = await this.json(this.api, 'attachment_metadata', { using: [CORE, ...using], methodCalls: [[method, { accountId: this.accountId, ...properties }, 'attachment']] });
    const responses = data.methodResponses;
    if (!Array.isArray(responses) || responses.length !== 1 || !Array.isArray(responses[0]) || responses[0].length !== 3) return attachmentFail('attachment_metadata', 'invalid_response');
    const [name, result, callId] = responses[0];
    if (name === 'error') {
      if (method === 'Identity/get' && callId === 'attachment' &&
          ['forbidden', 'unknownMethod', 'accountNotSupportedByMethod'].includes(result?.type))
        return attachmentFail('attachment_metadata', 'identity_method_denied');
      if (verifyExport && callId === 'attachment' && ['forbidden', 'accountNotSupportedByMethod'].includes(result?.type))
        return attachmentFail('attachment_metadata', 'mail_access_missing');
      return attachmentFail('attachment_metadata', method === 'Email/query' && result?.type === 'anchorNotFound' ? 'anchor_missing' : 'provider_rejected');
    }
    if (name !== method || callId !== 'attachment' || !object(result)) return attachmentFail('attachment_metadata', 'invalid_response');
    if (result.accountId !== this.accountId) return attachmentFail('attachment_metadata', verifyExport ? 'account_mismatch' : 'invalid_response');
    return result;
  }
  async call(method: string, properties: Json, using: string[]) {
    const result = await this.method(method, properties, using);
    if (!Array.isArray(result.list) || !Array.isArray(result.notFound) || result.notFound.length)
      return attachmentFail('attachment_metadata', 'invalid_response');
    return result;
  }
  downloadUrl(blobId: string, name: string, type: string) {
    return endpoint(this.template.replace(/\{(accountId|blobId|name|type)\}/g, (_, key: string) => encodeURIComponent(
      ({ accountId: this.accountId, blobId, name, type } as Json)[key])), true);
  }
  explicitWebUser: unknown;
  async open() {
    const session = await this.json('https://api.fastmail.com/jmap/session', 'attachment_session');
    const aid = session.primaryAccounts?.[MAIL];
    if (!validId(aid) || !object(session.accounts?.[aid])) return attachmentFail('attachment_session', 'primary_account_missing');
    if (!account.safeParse(session.username).success) return attachmentFail('attachment_session', 'session_username_missing');
    if (session.accounts[aid].isPersonal !== true) return attachmentFail('attachment_session', 'personal_account_required');
    if (!object(session.accounts[aid].accountCapabilities?.[MAIL])) return attachmentFail('attachment_session', 'mail_access_missing');
    this.identityReadAvailable = object(session.accounts[aid].accountCapabilities?.[SUBMISSION]);
    this.submissionAvailable = this.identityReadAvailable && session.accounts[aid].isReadOnly === false;
    this.explicitWebUser = session.userId;
    this.accountId = aid; this.username = session.username; this.api = endpoint(session.apiUrl);
    if (typeof session.downloadUrl !== 'string' || session.downloadUrl.length > 2048) return attachmentFail('attachment_session', 'invalid_download_template');
    // Only the documented Fastmail JMAP template; no signed URLs or redirects.
    this.template = session.downloadUrl;
    const skeleton = this.template.replace(/\{(?:accountId|blobId|name|type)\}/g, 'placeholder');
    if (/[{}]/.test(skeleton) || ['accountId', 'blobId', 'name', 'type'].some(key => this.template.split(`{${key}}`).length !== 2)) return attachmentFail('attachment_session', 'invalid_download_template');
    endpoint(skeleton, true);
    // JMAP's authenticated session is authoritative for its own account. MCP
    // sending aliases are not login identities, and may omit the actual login.
    // Never assert account equivalence: the caller selects this explicit JMAP
    // account, and download independently verifies the exact source message and
    // attachment membership against MCP evidence before reading any blob bytes.
    this.options.ensureCurrent();
    return { account: this.username, accountId: this.accountId, identityBinding: 'authenticated-jmap-session' as const };
  }
  async download(r: Request, threadId: string, options: Pick<Options, 'mcp' | 'location'>) {
    const identity = await this.open();
    if (r.account !== this.username) return attachmentFail('attachment_identity', 'account_mismatch');
    const mcp = await this.mcp(options.mcp, 'read_email', { id: r.emailId });
    if (!object(mcp) || mcp.id !== r.emailId || !validId(mcp.threadId) || !Array.isArray(mcp.attachments) || mcp.attachments.length > 256)
      return attachmentFail('attachment_ownership', 'invalid_response');
    const matches = mcp.attachments.filter((a: Json) => object(a) && a.blobId === r.blobId);
    if (matches.length !== 1 || !matchesMetadata(matches[0], r)) return attachmentFail('attachment_ownership', 'metadata_mismatch');
    const data = await this.call('Email/get', { ids: [r.emailId], properties: ['id', 'threadId', 'messageId', 'receivedAt', 'attachments'] }, [MAIL]);
    if (data.list.length !== 1) return attachmentFail('attachment_ownership', 'email_missing');
    const email = data.list[0];
    if (!object(email) || email.id !== r.emailId || email.threadId !== mcp.threadId || !Array.isArray(email.attachments) || email.attachments.length > 256)
      return attachmentFail('attachment_ownership', 'metadata_mismatch');
    if (!isDeepStrictEqual(messageIds(email.messageId), messageIds(mcp.messageId)) || receivedAt(email.receivedAt) !== receivedAt(mcp.receivedAt))
      return attachmentFail('attachment_ownership', 'message_identity_mismatch');
    const parts = email.attachments.filter((a: Json) => object(a) && a.blobId === r.blobId);
    if (parts.length !== 1 || !matchesMetadata(parts[0], r)) return attachmentFail('attachment_ownership', 'metadata_mismatch');
    // Never interpolate untrusted names into paths before validation, even URLs.
    safeAttachmentName(r.expectedName);
    const url = this.downloadUrl(r.blobId, r.expectedName, r.expectedMimeType);
    const response = await this.request(url, 'attachment_bytes');
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if ((length !== null && (!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) !== r.expectedSize)) ||
        (encoding && encoding.toLowerCase() !== 'identity') || !contentType || contentType !== r.expectedMimeType.toLowerCase()) {
      void response.body?.cancel().catch(() => {}); return attachmentFail('attachment_bytes', 'metadata_mismatch');
    }
    const bytes = await bounded(response, r.expectedSize, this.signal, 'attachment_bytes');
    if (bytes.length !== r.expectedSize) return attachmentFail('attachment_bytes', 'size_mismatch');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    this.signal.throwIfAborted(); this.options.ensureCurrent();
    const provenance = { provider: 'Fastmail', ...identity, emailId: r.emailId, threadId: mcp.threadId, blobId: r.blobId,
      name: r.expectedName, mimeType: r.expectedMimeType, sizeBytes: bytes.length, sha256, downloadedAt: new Date().toISOString(),
      sourceMessage: { messageId: messageIds(email.messageId), receivedAt: email.receivedAt },
      ownershipBinding: 'exact-email-thread-message-attachment-metadata-in-both-apis' };
    const path = await saveOriginal(await abortable(options.location(), this.signal, 'attachment_file'), r.expectedName, bytes, provenance, () => { this.signal.throwIfAborted(); this.options.ensureCurrent(); });
    return { status: 'downloaded', source: { host: 'bb-server', threadId, path }, name: r.expectedName,
      mimeType: r.expectedMimeType, sizeBytes: bytes.length, sha256, provenance,
      note: 'Original bytes saved locally. This receipt grants no authorization for any later transfer.' };
  }
}
function matchesMetadata(a: Json, r: Request) {
  return a.name === r.expectedName && a.type === r.expectedMimeType && a.size === r.expectedSize;
}
export async function attachmentStatus(token: string | undefined, options: Options) {
  return new DownloadClient(token, options).open();
}
export async function downloadAttachment(token: string | undefined, input: unknown, threadId: string, options: Options) {
  const parsed = attachmentDownloadSchema.safeParse(input);
  if (!parsed.success || !/^thr_[a-z0-9]+$/.test(threadId)) return attachmentFail('attachment_arguments', 'invalid_arguments');
  return new DownloadClient(token, options).download(parsed.data, threadId, options);
}

const archiveCursor = id;
const maxMimeBytes = 32 * 1024 * 1024;
const archivePage = z.object({
  ids: z.array(id).max(25), next: archiveCursor.nullable(), restart: z.boolean().optional(),
});
const archiveRaw = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), mime: z.string().max(Math.ceil(maxMimeBytes * 4 / 3) + 4) }),
  z.object({ status: z.enum(['missing', 'too_large']) }),
]);
export const archiveConversationInput = z.object({
  accountId: id,
  rfcMessageId: z.string().max(254).regex(/^[A-Za-z0-9._%+!$&*='~-]+@[A-Za-z0-9.-]+$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export const archiveConversation = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), url: z.string().max(2048) }).strict(),
  z.object({ status: z.enum(['ambiguous', 'unresolved', 'unavailable']) }).strict(),
]);
export const emailArchiveContract = {
  emailArchiveConversation: { input: archiveConversationInput, output: archiveConversation },
  emailArchiveAccounts: { input: z.null(), output: z.array(z.object({ id, email: account })).max(1) },
  emailArchivePage: { input: z.object({ accountId: id, cursor: archiveCursor.nullable() }), output: archivePage },
  emailArchiveMessage: { input: z.object({ accountId: id, messageId: id }), output: archiveRaw },
};

export async function fastmailArchiveAccounts(token: string | undefined, options: SessionOptions) {
  if (!token) return [];
  const client = new DownloadClient(token, options);
  const { accountId, account } = await client.open();
  return [{ id: accountId, email: account }];
}

async function archiveSession(token: string | undefined, options: SessionOptions, accountId: string) {
  const client = new DownloadClient(token, options);
  const identity = await client.open();
  if (identity.accountId !== accountId) attachmentFail('archive_session', 'account_mismatch');
  return client;
}

export async function fastmailArchivePage(token: string | undefined, options: SessionOptions, accountId: string, cursor: string | null): Promise<z.infer<typeof archivePage>> {
  const client = await archiveSession(token, options, accountId);
  let response: Json;
  try {
    response = await client.method('Email/query', {
      ...(cursor ? { anchor: cursor, anchorOffset: 1 } : { position: 0 }),
      limit: 25, sort: [{ property: 'receivedAt', isAscending: true }],
    }, [MAIL]);
  } catch (error) {
    if (cursor && error instanceof AttachmentError && error.category === 'anchor_missing')
      return { ids: [], next: null, restart: true };
    throw error;
  }
  const result = z.object({
    ids: z.array(id).max(25),
    position: z.number().int().nonnegative(),
  }).parse(response);
  if ((!cursor && result.position !== 0) || (cursor && result.ids.includes(cursor)))
    attachmentFail('archive_page', 'invalid_response');
  return { ids: result.ids, next: result.ids.at(-1) ?? null };
}

export async function fastmailArchiveMessage(token: string | undefined, options: SessionOptions, accountId: string, messageId: string): Promise<z.infer<typeof archiveRaw>> {
  const client = await archiveSession(token, options, accountId);
  const original = await readOriginalMime(client, messageId, maxMimeBytes, 'archive');
  return original.status === 'ok' ? { status: 'ok', mime: original.bytes.toString('base64') } : original;
}

async function readOriginalMime(client: DownloadClient, messageId: string, limit: number, operation: 'archive' | 'export', source?: EmailReadEvidence) {
  const properties = ['id', 'blobId', 'size', ...(source ? ['threadId', 'messageId', 'receivedAt'] : [])];
  const response = await client.method('Email/get', { ids: [messageId], properties }, [MAIL], operation === 'export');
  const metadata = z.object({
    list: z.array(z.object({ id, blobId: id, size: z.number().int().positive() }).passthrough()).max(1),
    notFound: z.array(id).max(1),
  }).parse(response);
  if (!metadata.list.length && metadata.notFound[0] === messageId) return { status: 'missing' } as const;
  const email = metadata.list[0];
  if (!email || email.id !== messageId || metadata.notFound.length || (source && !matchesEmailReadEvidence(email, source)))
    attachmentFail(operation + '_message', operation === 'export' ? 'message_identity_mismatch' : 'invalid_response');
  if (email.size > limit) return { status: 'too_large' } as const;
  const url = client.downloadUrl(email.blobId, 'message.eml', 'message/rfc822');
  const stage = operation + '_mime';
  const blob = await client.request(url, stage);
  if (operation === 'export') {
    const declaredLength = blob.headers.get('content-length');
    const encoding = blob.headers.get('content-encoding');
    if ((encoding && encoding.toLowerCase() !== 'identity') ||
        (declaredLength !== null && declaredLength !== String(email.size))) {
      void blob.body?.cancel().catch(() => {});
      attachmentFail(stage, 'size_mismatch');
    }
  }
  const bytes = await bounded(blob, email.size, client.signal, stage);
  if (bytes.length !== email.size) attachmentFail(stage, 'size_mismatch');
  client.options.ensureCurrent();
  return { status: 'ok', bytes } as const;
}

const maxExportBytes = 4 * 1024 * 1024;
const exportInput = z.object({ account: z.union([id, z.email().max(320)]), messageId: id }).strict();
const exportOutput = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), mailbox: account, accountId: id, messageId: id,
    mime: z.string().min(4).max(Math.ceil(maxExportBytes / 3) * 4) }).strict(),
  z.object({ status: z.enum(['access_missing', 'selection_unverified', 'mismatch', 'missing', 'malformed', 'too_large', 'unavailable', 'cancelled']) }).strict(),
]);
export const fastmailExportContract = { emailExportOriginalV1: { input: exportInput, output: exportOutput } };

export async function fastmailExportOriginal(token: string | undefined, options: SessionOptions,
  input: z.infer<typeof exportInput>, source: EmailReadEvidence): Promise<z.infer<typeof exportOutput>> {
  const client = new DownloadClient(token, options);
  const identity = await client.open();
  if (input.account !== identity.accountId && input.account !== identity.account)
    attachmentFail('export_account', 'account_mismatch');
  const original = await readOriginalMime(client, input.messageId, maxExportBytes, 'export', source);
  return original.status === 'ok' ? { status: 'ok', mailbox: identity.account, accountId: identity.accountId,
    messageId: input.messageId, mime: original.bytes.toString('base64') } : original;
}

// The JMAP header filter supplies candidates. Only an exact match to the imported
// MIME bytes, within the authenticated archive account, establishes provenance.
export async function fastmailArchiveConversation(token: string | undefined, options: SessionOptions,
  { accountId, rfcMessageId, sha256 }: z.infer<typeof archiveConversationInput>,
): Promise<z.infer<typeof archiveConversation>> {
  const client = await archiveSession(token, options, accountId);
  const webUser = fastmailWebUserId(accountId);
  if (client.explicitWebUser !== undefined && client.explicitWebUser !== webUser)
    attachmentFail('archive_conversation', 'account_selector_mismatch');
  const query = z.object({ ids: z.array(id).max(5), position: z.literal(0), total: z.number().int().nonnegative() })
    .parse(await client.method('Email/query', {
      filter: { header: ['Message-ID', rfcMessageId] }, limit: 5, calculateTotal: true,
    }, [MAIL]));
  if (query.total > 5) return { status: 'ambiguous' };
  if (query.total !== query.ids.length || new Set(query.ids).size !== query.ids.length)
    attachmentFail('archive_conversation', 'invalid_response');
  if (!query.ids.length) return { status: 'unresolved' };
  const candidate = z.object({ id, threadId: id, blobId: id, size: z.number().int().positive(),
    messageId: z.array(z.string()).max(16).nullable() });
  const response = await client.call('Email/get', {
    ids: query.ids, properties: ['id', 'threadId', 'blobId', 'size', 'messageId'],
  }, [MAIL]);
  const list = z.array(candidate).length(query.ids.length).parse(response.list);
  const expected = new Set(query.ids);
  if (list.some(email => !expected.delete(email.id))) attachmentFail('archive_conversation', 'invalid_response');
  const matches = new Map<string, string>();
  for (const email of list) {
    if (!email.messageId?.includes(rfcMessageId) || email.size > maxMimeBytes) continue;
    const url = client.downloadUrl(email.blobId, 'message.eml', 'message/rfc822');
    const blob = await client.request(url, 'archive_conversation_mime');
    const bytes = await bounded(blob, email.size, client.signal, 'archive_conversation_mime');
    if (bytes.length !== email.size) attachmentFail('archive_conversation', 'size_mismatch');
    if (createHash('sha256').update(bytes).digest('hex') === sha256 && !matches.has(email.threadId))
      matches.set(email.threadId, email.id);
  }
  options.ensureCurrent();
  if (matches.size > 1) return { status: 'ambiguous' };
  const match = matches.entries().next().value;
  return match ? { status: 'verified', url: messageWebUrl(match[0], match[1], accountId) } : { status: 'unresolved' };
}

const unsubscribeMimeLimit = 2 * 1024 * 1024;
const unsubscribeAddress = z.email().max(320);
const unsubscribeTarget = z.object({ account, emailId: id, contextualRecipient: z.literal(true).optional() }).strict();
const unsubscribeMessage = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), mailbox: unsubscribeAddress, mime: z.string().max(3 * 1024 * 1024),
    contextualRecipient: z.union([unsubscribeAddress, z.literal('identity_unavailable')]).optional() }),
  z.object({ status: z.enum(['account_missing', 'missing', 'ineligible', 'too_large']) }),
]);
const unsubscribeSend = z.object({
  account, from: unsubscribeAddress, to: unsubscribeAddress,
  subject: z.string().max(256).regex(/^[\x20-\x7e]*$/),
  body: z.string().max(2048).regex(/^[\x20-\x7e\r\n]*$/),
}).strict();
const unsubscribeMailResult = z.object({ status: z.enum(['request_sent', 'needs_user', 'unverified']), draftMayRemain: z.boolean().optional(), block: blockReason.optional() });

export const fastmailUnsubscribeContract = {
  unsubscribeMessage: { input: unsubscribeTarget, output: unsubscribeMessage },
  sendUnsubscribeMail: { input: unsubscribeSend, output: unsubscribeMailResult },
};

type UnsubscribeReadOptions = SessionOptions & {
  diagnose?: (stage: string, category: string) => void;
  verifyMcpAlias?: (input: { accountId: string; emailId: string; inboxId: string; alias: string }, signal: AbortSignal) => Promise<boolean>;
};

async function contextualAlias(client: DownloadClient, emailId: string, alias: string, options: UnsubscribeReadOptions) {
  if (client.identityReadAvailable) {
    try {
      const identities = z.array(z.object({ id, email: unsubscribeAddress })).max(100)
        .parse((await client.call('Identity/get', { ids: null, properties: ['id', 'email'] }, [MAIL, SUBMISSION])).list);
      return identities.filter(entry => entry.email.toLowerCase() === alias.toLowerCase()).length === 1 ? alias : undefined;
    } catch (error) {
      client.signal.throwIfAborted();
      const category = error instanceof AttachmentError ? error.category : 'invalid_response';
      options.diagnose?.('unsubscribe_jmap_identity', category);
      if (category !== 'identity_method_denied' && category !== 'http_status=403') return 'identity_unavailable';
    }
  } else {
    options.diagnose?.('unsubscribe_jmap_identity', 'capability_missing');
  }
  if (!options.verifyMcpAlias) return 'identity_unavailable';
  try {
    const response = await client.method('Mailbox/query', { filter: { role: 'inbox' }, limit: 2 }, [MAIL]);
    const [inboxId] = z.tuple([id]).parse(response.ids);
    return await options.verifyMcpAlias({ accountId: client.accountId, emailId, inboxId, alias }, client.signal) ? alias : undefined;
  } catch (error) {
    client.signal.throwIfAborted();
    options.diagnose?.('unsubscribe_mcp_identity', error instanceof AttachmentError ? error.category : 'unavailable');
    return 'identity_unavailable';
  }
}

export async function fastmailUnsubscribeMessage(token: string | undefined, options: UnsubscribeReadOptions,
  input: z.infer<typeof unsubscribeTarget>): Promise<z.infer<typeof unsubscribeMessage>> {
  if (!token) return { status: 'account_missing' };
  const client = new DownloadClient(token, options);
  const identity = await client.open();
  const mailbox = unsubscribeAddress.safeParse(identity.account);
  if (!mailbox.success || (identity.accountId !== input.account && mailbox.data.toLowerCase() !== input.account.toLowerCase()))
    return { status: 'account_missing' };
  const response = await client.method('Email/get', {
    ids: [input.emailId], properties: ['id', 'blobId', 'size', 'keywords', 'mailboxIds', ...(input.contextualRecipient ? ['to'] : [])],
  }, [MAIL]);
  const flags = z.record(z.string(), z.literal(true));
  const metadata = z.object({
    list: z.array(z.object({ id, blobId: id, size: z.number().int().positive(), keywords: flags, mailboxIds: flags,
      to: z.unknown().optional() })).max(1),
    notFound: z.array(id).max(1),
  }).parse(response);
  if (!metadata.list.length && metadata.notFound[0] === input.emailId) return { status: 'missing' };
  const email = metadata.list[0];
  if (!email || email.id !== input.emailId || metadata.notFound.length) attachmentFail('unsubscribe_message', 'invalid_response');
  if (email.keywords.$draft || email.keywords.$junk) return { status: 'ineligible' };
  const folders = z.object({
    list: z.array(z.object({ id, role: z.string().nullable() })).max(500),
    notFound: z.array(id).max(500),
  }).parse(await client.method('Mailbox/get', { ids: Object.keys(email.mailboxIds), properties: ['id', 'role'] }, [MAIL]));
  if (folders.notFound.length || new Set(folders.list.map(folder => folder.id)).size !== Object.keys(email.mailboxIds).length ||
      !folders.list.length || folders.list.some(folder => !Object.hasOwn(email.mailboxIds, folder.id)))
    attachmentFail('unsubscribe_message', 'invalid_mailbox_response');
  if (folders.list.some(folder => ['junk', 'trash', 'drafts', 'sent'].includes(folder.role ?? ''))) return { status: 'ineligible' };
  if (email.size > unsubscribeMimeLimit) return { status: 'too_large' };
  const url = client.downloadUrl(email.blobId, 'message.eml', 'message/rfc822');
  const bytes = await bounded(await client.request(url, 'unsubscribe_mime'), email.size, client.signal, 'unsubscribe_mime');
  if (bytes.length !== email.size) attachmentFail('unsubscribe_message', 'size_mismatch');
  const to = z.tuple([z.object({ email: unsubscribeAddress })]).safeParse(email.to).data?.[0].email;
  // The exact message's To alone is sender-controlled. Corroborate a single
  // non-primary address against a verified identity of the authenticated account.
  const contextualRecipient = input.contextualRecipient && to && to.toLowerCase() !== mailbox.data.toLowerCase()
    ? await contextualAlias(client, input.emailId, to, options) : undefined;
  options.ensureCurrent();
  return { status: 'ok', mailbox: mailbox.data, mime: bytes.toString('base64'), ...(contextualRecipient ? { contextualRecipient } : {}) };
}

export async function fastmailSendUnsubscribe(token: string | undefined, options: SessionOptions,
  input: z.infer<typeof unsubscribeSend>): Promise<z.infer<typeof unsubscribeMailResult>> {
  if (!token) return { status: 'needs_user' };
  const client = new DownloadClient(token, options);
  const identity = await client.open();
  const primary = identity.account.toLowerCase();
  if ((input.account !== identity.accountId && input.account.toLowerCase() !== primary) ||
      input.from.toLowerCase() !== primary || !client.submissionAvailable) return { status: 'needs_user' };

  const identities = z.array(z.object({ id, email: unsubscribeAddress })).max(100).parse(
    (await client.call('Identity/get', { ids: null }, [MAIL, SUBMISSION])).list,
  ).filter(entry => entry.email.toLowerCase() === primary);
  const folders = z.array(z.object({ id, role: z.string().nullable() })).max(500).parse(
    (await client.call('Mailbox/get', { ids: null, properties: ['id', 'role'] }, [MAIL])).list,
  );
  const drafts = folders.filter(folder => folder.role === 'drafts');
  const sent = folders.filter(folder => folder.role === 'sent');
  if (identities.length !== 1 || drafts.length !== 1 || sent.length !== 1) return { status: 'needs_user' };
  const [draftFolder, sentFolder] = [drafts[0]!.id, sent[0]!.id];
  const accountId = identity.accountId;
  const createEmail = ['Email/set', { accountId, create: { unsubscribeDraft: {
    mailboxIds: { [draftFolder]: true }, keywords: { '$draft': true },
    from: [{ email: identities[0]!.email }], to: [{ email: input.to }], subject: input.subject,
    textBody: [{ partId: 'text', type: 'text/plain' }], bodyValues: { text: { value: input.body } },
  } } }, 'draft'];
  const submitEmail = ['EmailSubmission/set', {
    accountId, create: { unsubscribeSend: { identityId: identities[0]!.id, emailId: '#unsubscribeDraft' } },
    onSuccessUpdateEmail: { '#unsubscribeSend': {
      [`mailboxIds/${draftFolder}`]: null, [`mailboxIds/${sentFolder}`]: true, 'keywords/$draft': null,
    } },
  }, 'send'];
  const response = await client.json(client.api, 'unsubscribe_send', {
    using: [CORE, MAIL, SUBMISSION], methodCalls: [createEmail, submitEmail],
  });
  const methods = z.array(z.tuple([z.string(), z.record(z.string(), z.unknown()), z.string()])).max(3).parse(response.methodResponses);
  const submitted = methods.find(([name, value, call]) => name === 'EmailSubmission/set' && call === 'send' && value.accountId === accountId)?.[1];
  const draft = methods.find(([name, value, call]) => name === 'Email/set' && call === 'draft' && value.accountId === accountId)?.[1];
  const draftId = object(draft?.created) ? draft.created.unsubscribeDraft?.id : null;
  if (!object(submitted?.created) || !validId(submitted.created.unsubscribeSend?.id))
    return { status: 'unverified', draftMayRemain: Boolean(draftId) };
  const filed = methods.find(([name, value, call]) => name === 'Email/set' && call === 'send' && value.accountId === accountId)?.[1];
  return { status: 'request_sent', draftMayRemain: !validId(draftId) || !object(filed?.updated) || !Object.hasOwn(filed.updated, draftId) };
}
