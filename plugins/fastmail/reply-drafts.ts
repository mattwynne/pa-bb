import { createHash } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { draftedEmailId, inboxZeroReply } from './inbox-zero-reply.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const hash = z.hash('sha256');
const address = z.email().max(320).transform(value => value.toLowerCase());
const mode = z.enum(['reply', 'explicit_cc', 'reply_all']);
const recipients = z.array(address).max(32);
const envelope = z.strictObject({ mode, from: address, to: recipients.min(1), cc: recipients });
const request = z.strictObject({
  accountId: z.string().regex(/^u[0-9a-f]{8}$/), emailId: id, threadId: id, identity: hash,
  mode, from: address.optional(), cc: recipients.optional(),
  body: z.string().trim().min(1).max(10000).regex(/^[^\x00]+$/), format: z.enum(['markdown', 'text']),
}).refine(input => input.mode === 'explicit_cc' ? Boolean(input.cc?.length) : !input.cc?.length, 'Supply Cc addresses only for explicit Cc.');
const command = z.strictObject({ requestId: z.uuid(), draft: request, proof: hash });
const receipt = z.strictObject({ emailId: id, threadId: id,
  url: z.string().regex(/^https:\/\/app\.fastmail\.com\/mail\/Archive\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?u=[a-f0-9]{8}$/) });
const status = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('confirmed'), draft: receipt }),
  z.strictObject({ state: z.enum(['pending', 'needs_attention', 'not_found']) }),
]);
export const replyDraftContract = {
  prepareReplyDraft: { input: request, output: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('ready'), envelope, proof: hash }),
    z.strictObject({ state: z.enum(['unavailable', 'existing_reply', 'changed']) }),
  ]) },
  saveReplyDraft: { input: command, output: z.enum(['accepted', 'rejected']) },
  inspectReplyDraft: { input: z.strictObject({ requestId: z.uuid() }), output: status },
};
type Request = z.output<typeof request>;
type Envelope = z.output<typeof envelope>;
type Command = z.output<typeof command>;
type Status = z.output<typeof status>;
type Source = Awaited<ReturnType<typeof inboxZeroReply>>;
type Connection = {
  list(): { name: string; inputSchema: Record<string, unknown> }[];
  getDefaultSendingAddress(): Promise<string | null>;
  callByName(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};
type Access = {
  signal: AbortSignal;
  reply: Source;
  bind(): Promise<() => void>;
};
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function draftRecipients(source: Pick<Source, 'source' | 'originalRecipients'>, from: string, input: Pick<Request, 'mode' | 'cc'>) {
  const { correspondent } = source.source;
  if (correspondent === from) return undefined;
  const to = [correspondent];
  const cc = [...(input.cc ?? [])];
  if (input.mode === 'reply_all') {
    to.push(...source.originalRecipients.to.filter(email => email !== from && email !== correspondent));
    cc.push(...source.originalRecipients.cc.filter(email => email !== from && !to.includes(email)));
  }
  const all = [from, ...to, ...cc];
  if (new Set(all).size !== all.length) return undefined;
  return envelope.safeParse({ mode: input.mode, from, to, cc }).data;
}

export function draftArguments(input: Request, to: Envelope) {
  return {
    mode: 'reply', emailId: input.emailId, from: to.from, body: input.body, format: input.format,
    replyAll: input.mode === 'reply_all',
    ...(input.mode === 'explicit_cc' ? { to: to.to.map(email => ({ email })), cc: to.cc.map(email => ({ email })) } : {}),
  };
}

function supportsDraft(connection: Connection, args: Record<string, unknown>) {
  const properties = connection.list().find(tool => tool.name === 'draft_email')?.inputSchema.properties;
  return Boolean(properties && typeof properties === 'object' && Object.keys(args).every(key => Object.hasOwn(properties, key)));
}

function structuredValues(response: unknown) {
  const result = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).max(8) }).safeParse(response).data;
  if (!result || result.isError) return [];
  const values: unknown[] = result.structuredContent === undefined ? [] : [result.structuredContent];
  for (const part of result.content) {
    if (part.type !== 'text' || !part.text || part.text.length > 65536) continue;
    try { values.push(JSON.parse(part.text)); } catch { /* Provider text without structured evidence. */ }
  }
  return values;
}

const normalizeBody = (text: string) => text.replace(/\r\n/g, '\n').trim();
// The provider returns the newly composed text separately from quoted history.
function composedBody(response: unknown, emailId: string, isDraft: boolean) {
  const schema = z.object({ id: z.literal(emailId), isDraft: z.literal(isDraft), bodyText: z.string().max(20000) });
  const bodies = structuredValues(response).map(value => schema.safeParse(value).data?.bodyText).map(body =>
    body && !/\[Message truncated\b/i.test(body) ? normalizeBody(body) : undefined);
  const [body] = bodies;
  return bodies.every(value => value === body) ? body : undefined;
}

// Fastmail also lists wildcard identities. Only an exact address can verify a sender.
const wildcardIdentity = z.string().max(320).refine(value =>
  value.startsWith('*@') && address.safeParse('wildcard' + value.slice(1)).success);
const sendingIdentities = z.array(z.object({ email: z.union([address, wildcardIdentity]) })).min(1).max(256);
const identityList = z.union([
  sendingIdentities,
  z.object({ items: sendingIdentities }).transform(value => value.items),
  z.object({ identities: sendingIdentities }).transform(value => value.identities),
]);

function verifiedMcpSenders(response: unknown) {
  const results = structuredValues(response).map(value => identityList.safeParse(value).data
    ?.map(({ email }) => email).filter(email => !email.startsWith('*@')));
  const [first] = results;
  if (!first) return undefined;
  const senders = new Set(first);
  if (results.every(result => result && new Set(result).size === senders.size && result.every(email => senders.has(email))))
    return senders;
}

type Row = {
  request_id: string; caller: string; digest: string; command: string | null; dispatched_at: number | null;
  draft_id: string | null; state: 'pending' | 'confirmed' | 'needs_attention'; receipt: string | null; attempts: number;
};
const verificationWindow = 15 * 60_000;

export function replyDrafts(bb: BbPluginApi, connection: Connection,
  access: (input: Request, signal: AbortSignal) => Promise<Access>, diagnose: (stage: string, category: string) => void) {
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS reply_draft_commands (
    request_id TEXT PRIMARY KEY, caller TEXT NOT NULL, digest TEXT NOT NULL, anchor TEXT NOT NULL, command TEXT,
    state TEXT NOT NULL, dispatched_at INTEGER, draft_id TEXT, receipt TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS reply_draft_busy ON reply_draft_commands (anchor)
    WHERE state = 'pending' OR (state = 'needs_attention' AND dispatched_at IS NOT NULL)`);
  const find = db.prepare('SELECT * FROM reply_draft_commands WHERE request_id = ?');
  const add = db.prepare("INSERT OR IGNORE INTO reply_draft_commands (request_id, caller, digest, anchor, command, state) VALUES (?, ?, ?, ?, ?, 'pending')");
  const next = db.prepare("SELECT * FROM reply_draft_commands WHERE state = 'pending' AND retry_at <= ? ORDER BY retry_at, rowid LIMIT 1");
  const due = db.prepare("SELECT min(retry_at) AS at FROM reply_draft_commands WHERE state = 'pending'");
  const dispatched = db.prepare("UPDATE reply_draft_commands SET dispatched_at = ? WHERE request_id = ? AND state = 'pending' AND dispatched_at IS NULL");
  const rememberId = db.prepare('UPDATE reply_draft_commands SET draft_id = ? WHERE request_id = ?');
  const retry = db.prepare('UPDATE reply_draft_commands SET retry_at = ?, attempts = attempts + 1 WHERE request_id = ?');
  const finish = db.prepare('UPDATE reply_draft_commands SET state = ?, receipt = ?, command = NULL WHERE request_id = ?');
  const lifetime = new AbortController();
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const unavailable = (stage: string, reason: string) => {
    diagnose(stage, reason);
    return { state: 'unavailable' as const };
  };

  async function plan(input: Request, { reply, bind, signal }: Access) {
    if (reply.source.identity !== input.identity || reply.threadId !== input.threadId) return { state: 'changed' as const };
    const guard = await bind();
    guard();
    // For explicit Cc use the verified identities of the account that will create the draft.
    // The exact anchor binding above ties that MCP connection to the JMAP message.
    const identities = input.mode === 'explicit_cc'
      ? verifiedMcpSenders(await connection.callByName('list_identities', {}, signal))
      : await reply.sendingAddresses();
    if (!identities?.size) return unavailable('reply_draft_identity', 'sending_identities_unavailable');
    let selected = input.from;
    if (!selected && input.mode === 'explicit_cc') {
      const matches = new Set([...reply.originalRecipients.to, ...reply.originalRecipients.cc].filter(email => identities.has(email)));
      if (matches.size !== 1) return unavailable('reply_draft_identity', matches.size ? 'ambiguous_recipient_identity' : 'no_recipient_identity');
      [selected] = matches;
    }
    selected ??= (await connection.getDefaultSendingAddress())?.toLowerCase();
    if (!selected || !identities.has(selected)) return unavailable('reply_draft_identity', 'unverified_sender');
    const recipients = draftRecipients(reply, selected, input);
    if (!recipients) return unavailable('reply_draft_envelope', 'ambiguous_recipients');
    if (!supportsDraft(connection, draftArguments(input, recipients))) return unavailable('reply_draft_envelope', 'draft_capability_unavailable');
    guard();
    const proof = digest([input.accountId, input.emailId, input.threadId, input.identity, recipients, input.format, input.body]);
    return { state: 'ready' as const, envelope: recipients, proof, guard };
  }

  async function eligibility(input: Request, current: Access, checked: { envelope: Envelope; guard(): void }) {
    if (input.mode !== 'explicit_cc') {
      const { drafts, sent, incomplete } = await current.reply.trace(current.reply.source.receivedAt);
      return drafts.length || sent.length ? 'existing_reply' : incomplete ? 'unavailable' : 'ready';
    }
    const { from, to, cc } = checked.envelope;
    const history = await current.reply.explicitReplyHistory(from, to, cc);
    if (history.hasDraft) return 'existing_reply';
    if (history.incomplete) return 'unavailable';
    let unreadable = false;
    for (const id of history.sentIds) {
      checked.guard();
      const response = await connection.callByName('read_email', { id, includeQuotedText: false }, current.signal);
      const body = composedBody(response, id, false);
      if (body === normalizeBody(input.body)) return 'existing_reply';
      if (body === undefined) unreadable = true;
    }
    return unreadable ? 'unavailable' : 'ready';
  }

  async function process(row: Row) {
    const { draft: input, proof } = command.parse(JSON.parse(row.command!));
    const current = await access(input, AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]));
    let time = row.dispatched_at;
    let emailId = row.draft_id ?? undefined;
    const checked = await plan(input, current);
    if (checked.state === 'changed' || checked.state === 'ready' && checked.proof !== proof) return 'conflict';
    if (checked.state !== 'ready') return 'retry';

    if (time === null) {
      const eligible = await eligibility(input, current, checked);
      if (eligible === 'existing_reply') return 'conflict';
      if (eligible !== 'ready') return 'retry';
      checked.guard();
      time = Date.now();
      // Once this commits, only read-back is safe, even if the process stops here.
      if (!dispatched.run(time, row.request_id).changes) return 'retry';
      try {
        emailId = draftedEmailId(await connection.callByName('draft_email', draftArguments(input, checked.envelope), current.signal));
        if (emailId) rememberId.run(emailId, row.request_id);
      } catch { diagnose('reply_draft_dispatch', 'receipt_unavailable'); }
    }
    const { from, to, cc } = checked.envelope;
    const match = await current.reply.matchingDraft(from, to, cc, time, emailId);
    if (match.state === 'conflict') return 'conflict';
    if (match.state !== 'matched') return 'retry';
    if (!emailId) {
      const response = await connection.callByName('read_email', { id: match.draft.emailId, includeQuotedText: false }, current.signal);
      if (composedBody(response, match.draft.emailId, true) !== normalizeBody(input.body)) return 'retry';
    }
    checked.guard();
    return match.draft;
  }

  async function work() {
    for (let count = 0; count < 12 && !lifetime.signal.aborted; count++) {
      const row = next.get(Date.now()) as Row | undefined;
      if (!row) return;
      const result = await process(row).catch(() => 'retry' as const);
      if (lifetime.signal.aborted) return;
      if (typeof result === 'object') {
        finish.run('confirmed', JSON.stringify(result), row.request_id);
      } else {
        const dispatch = (find.get(row.request_id) as Row).dispatched_at;
        if (result === 'conflict' || dispatch !== null && Date.now() - dispatch >= verificationWindow) {
          finish.run('needs_attention', null, row.request_id);
          diagnose('reply_draft_verification', result === 'conflict' ? 'evidence_changed' : 'receipt_unavailable');
        } else {
          if (row.attempts === 0) diagnose('reply_draft_verification', 'retry_pending');
          retry.run(Date.now() + Math.min(60_000, 2_000 * 2 ** Math.min(row.attempts, 5)), row.request_id);
        }
      }
    }
  }

  function wake() {
    if (lifetime.signal.aborted || active) return active;
    clearTimeout(timer);
    active = work().catch(() => diagnose('reply_draft_queue', 'unavailable')).finally(() => {
      active = undefined;
      if (lifetime.signal.aborted) return;
      const { at } = due.get() as { at: number | null };
      if (at !== null) {
        timer = setTimeout(wake, Math.max(100, at - Date.now()));
        timer.unref();
      }
    });
    return active;
  }
  bb.background.schedule('deliver-reply-drafts', '* * * * *', wake);
  bb.onDispose(async () => {
    lifetime.abort();
    clearTimeout(timer);
    await active;
  });

  return {
    wake,
    async prepare(input: Request, signal: AbortSignal): Promise<z.output<typeof replyDraftContract.prepareReplyDraft.output>> {
      try {
        const current = await access(input, signal);
        const checked = await plan(input, current);
        if (checked.state !== 'ready') return checked;
        const state = await eligibility(input, current, checked);
        checked.guard();
        if (state === 'unavailable') return unavailable('reply_draft_prepare', 'reply_history_incomplete');
        if (state !== 'ready') return { state };
        return { state: 'ready', envelope: checked.envelope, proof: checked.proof };
      } catch {
        diagnose('reply_draft_prepare', 'unavailable');
        return { state: 'unavailable' };
      }
    },
    save(caller: string, input: Command) {
      const fingerprint = digest(input);
      const prior = find.get(input.requestId) as Row | undefined;
      if (prior) return prior.caller === caller && prior.digest === fingerprint ? 'accepted' as const : 'rejected' as const;
      if (lifetime.signal.aborted) return 'rejected' as const;
      const anchor = JSON.stringify([input.draft.accountId, input.draft.threadId]);
      if (!add.run(input.requestId, caller, fingerprint, anchor, JSON.stringify(input)).changes) return 'rejected' as const;
      void wake();
      return 'accepted' as const;
    },
    inspect(caller: string, requestId: string): Status {
      const row = find.get(requestId) as Row | undefined;
      if (!row || row.caller !== caller) return { state: 'not_found' };
      if (row.state === 'confirmed') return { state: 'confirmed', draft: receipt.parse(JSON.parse(row.receipt!)) };
      return { state: row.state };
    },
  };
}
