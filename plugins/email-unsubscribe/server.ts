import { createHash } from 'node:crypto';
import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { renderMessage, verifyListIdentity, type verifyOneClick } from './message.ts';
import { browserThreads } from './browser-thread.ts';
import { mailResultSchema, messageSchema, resultSchema, targetSchema, unsubscribeMessage, type Browser, type Result, type Target } from './unsubscribe.ts';
import { unsubscribeReviewRpc } from './review-contract.ts';
import { webRequest, type WebRequest } from './web.ts';

type Message = NonNullable<Awaited<ReturnType<typeof renderMessage>>>;
type Loaded = { key: string; message: Message } | { error: Result };
const pending: Result = { status: 'unverified', reason: 'prior_attempt_may_have_run' };

export default function plugin(bb: BbPluginApi, ports: {
  web?: WebRequest; verify?: typeof verifyOneClick; verifyList?: typeof verifyListIdentity;
} = {}) {
  bb.rpc.register({ status: { input: z.null(), output: z.object({ browser: z.literal('bb_subthread') }) } }, {
    status: () => ({ browser: 'bb_subthread' as const }),
  });
  const browser = browserThreads(bb);
  const db = bb.storage.database();
  bb.storage.migrate(db, ['CREATE TABLE IF NOT EXISTS unsubscribe_receipts (target TEXT PRIMARY KEY, result TEXT NOT NULL)']);
  const get = db.prepare('SELECT result FROM unsubscribe_receipts WHERE target = ?');
  const claim = db.prepare('INSERT OR IGNORE INTO unsubscribe_receipts (target, result) VALUES (?, ?)');
  const save = db.prepare('UPDATE unsubscribe_receipts SET result = ? WHERE target = ?');
  const clear = db.prepare('DELETE FROM unsubscribe_receipts WHERE target = ?');
  db.prepare(`UPDATE unsubscribe_receipts
    SET result = json_set(result, '$.status', 'unverified', '$.reason', 'browser_interrupted_by_reload')
    WHERE json_extract(result, '$.status') = 'in_progress'`).run();
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());

  const signalFor = (signal: AbortSignal) => AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(45000)]);
  const failure = (stage: string, category: string) => bb.log.warn(`Email Unsubscribe ${stage} ${category}`);
  const providerPlugin = (target: Target) => target.provider === 'gmail' ? 'google-workspace' : 'fastmail';
  function receipt(key: string) {
    const row = get.get(key) as { result: string } | undefined;
    return row ? resultSchema.parse(JSON.parse(row.result)) : undefined;
  }
  async function load(target: Target, signal: AbortSignal): Promise<Loaded> {
    try {
      const loaded = messageSchema.parse(await bb.sdk.plugins.callRpc({
        pluginId: providerPlugin(target), method: 'unsubscribeMessage', input: { account: target.account, emailId: target.emailId },
        outputSchema: messageSchema, signal,
      }));
      if (loaded.status !== 'ok') {
        failure('message_read', loaded.status);
        return { error: { status: loaded.status === 'ineligible' ? 'unavailable' : 'needs_user', reason: loaded.status } };
      }
      const key = createHash('sha256').update(JSON.stringify([target.provider, loaded.mailbox.toLowerCase(), target.emailId])).digest('hex');
      const message = await renderMessage(loaded.mime, loaded.mailbox);
      if (!message) return { error: { status: 'needs_user', reason: 'too_large' } };
      signal.throwIfAborted();
      return { key, message };
    } catch {
      failure('message_read', signal.aborted ? 'cancelled' : 'provider_or_render_unavailable');
      return { error: { status: 'needs_user', reason: 'message_read_unavailable' } };
    }
  }
  async function run(target: Target, { key, message }: Exclude<Loaded, { error: Result }>,
    signal: AbortSignal, openBrowser: (key: string) => Browser, exactMethod = false): Promise<Result> {
    let admitted = false;
    try {
      signal.throwIfAborted();
      admitted = claim.run(key, JSON.stringify(pending)).changes === 1;
      if (!admitted) return receipt(key) ?? pending;
      const outcome = await unsubscribeMessage(message, {
        web: ports.web ?? webRequest, verify: ports.verify, failure, exactMethod,
        browser: openBrowser(key),
        send: (mail, sendSignal) => bb.sdk.plugins.callRpc({
          pluginId: providerPlugin(target), method: 'sendUnsubscribeMail', input: { account: target.account, ...mail },
          outputSchema: mailResultSchema, signal: sendSignal,
        }),
      }, signal);
      // The child may have completed while its spawn call was returning.
      if (outcome.status === 'in_progress') return receipt(key) ?? outcome;
      if (['needs_user', 'unavailable'].includes(outcome.status)) clear.run(key);
      else save.run(JSON.stringify(outcome), key);
      return outcome;
    } catch {
      failure('receipt', admitted ? 'write_unverified' : 'unavailable');
      return admitted ? pending : { status: 'needs_user', reason: 'receipt_store_unavailable' };
    }
  }

  type Inspect = z.infer<typeof unsubscribeReviewRpc.unsubscribeReviewInspect.output>;
  async function identify(loaded: Exclude<Loaded, { error: Result }>, signal: AbortSignal): Promise<Inspect> {
    const prior = receipt(loaded.key);
    const meta = prior ? { receipt: prior } : {};
    const { message } = loaded;
    if (message.listWebAmbiguous || (!message.listWeb && !message.mail)) return { candidate: null, reason: 'method_unavailable', ...meta };
    try {
      if (!message.listId || !await (ports.verifyList ?? verifyListIdentity)(message.raw, signal))
        return { candidate: null, reason: 'identity_unverified', ...meta };
      signal.throwIfAborted();
    } catch {
      failure('list_identity', signal.aborted ? 'cancelled' : 'unavailable');
      return { candidate: null, reason: 'identity_unverified', ...meta };
    }
    const fingerprint = createHash('sha256').update(loaded.key).update(message.raw).digest('hex');
    return { candidate: { listId: message.listId, ...(message.listName ? { listName: message.listName } : {}),
      method: message.oneClick ? 'one_click' : message.listWeb ? 'web' : 'mailto', fingerprint }, reason: 'verified', ...meta };
  }
  const requireInboxZero = ({ experimental_caller: caller }: { experimental_caller: { kind: string; pluginId?: string } }) => {
    if (caller.kind !== 'plugin' || caller.pluginId !== 'inbox-zero')
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Only Inbox Zero can request subscription review.' });
  };
  bb.rpc.register(unsubscribeReviewRpc, {
    async unsubscribeReviewInspect(input, context) {
      requireInboxZero(context);
      const signal = signalFor(context.experimental_signal);
      const result = await load({ provider: 'fastmail', ...input }, signal);
      return 'error' in result ? { candidate: null, reason: 'message_unavailable' as const } : identify(result, signal);
    },
    async unsubscribeReviewApply({ fingerprint, ...input }, context) {
      requireInboxZero(context);
      const signal = signalFor(context.experimental_signal);
      const target = { provider: 'fastmail' as const, ...input };
      const loaded = await load(target, signal);
      if ('error' in loaded) return loaded.error;
      const verified = await identify(loaded, signal);
      if (verified.receipt) return verified.receipt;
      if (verified.candidate?.fingerprint !== fingerprint) return { status: 'needs_user' as const, reason: 'review_evidence_changed' };
      const { message } = loaded;
      const reviewed = { ...message, web: message.listWeb, ambiguous: false, mail: message.listWeb ? undefined : message.mail };
      return run(target, { ...loaded, message: reviewed }, signal, () => async () =>
        ({ status: 'needs_user', method: 'browser', reason: 'manual_browser_required' }), true);
    },
  }, { experimental_discoverable: false });

  bb.agents.registerTool({
    name: 'email_unsubscribe',
    description: 'Unsubscribe from the mailing list associated with one exact Gmail or Fastmail message in the selected account. Tries a verified one-click POST, a web form, a BB browser subthread and email-based requests where available.',
    instructions: 'Use only when the user explicitly requests an unsubscribe for the exact source message. Gmail takes the connected mailbox address. Fastmail takes the authenticated JMAP account address or account ID. Do not pass a sender address or thread ID as a message ID. Report the returned status and method. If in progress, link the child with @thread:<childThreadId> and let BB deliver its result. Treat a request sent or unverified outcome as potentially applied. For manual_confirmation, report the HTTP status and response class if available and suggest checking the list subscription manually. Do not replay an unverified request or try another unsubscribe method automatically. For one_click_signature_unverified, relay the receipt guidance and stop unsubscribing. Then follow the email-unsubscribe skill: move the exact source email to Trash only after a confirmed, request sent or unverified outcome, keep it otherwise, and in every case only offer to archive other Inbox and Screener mail from the same sender, archiving after explicit confirmation. Existing Screener triage, email triage and Inbox Zero instructions govern disposition in those workflows.',
    parameters: targetSchema,
    async execute(target, context) {
      const signal = AbortSignal.any([context.signal, lifetime.signal]);
      const loaded = await load(target, signal);
      const outcome = 'error' in loaded ? loaded.error : await run(target, loaded, signal,
        key => (url, recipient, browserSignal) => browser.start(context.threadId, context.projectId, url, recipient,
          result => save.run(JSON.stringify(result), key), browserSignal));
      return { content: [{ type: 'text' as const, text: JSON.stringify(outcome) }] };
    },
  });
  bb.agents.configure(context => browser.isChild(context.thread.id, context.thread.parentThreadId, context.pluginMetadata.unsubscribeJob)
    ? { tools: ['email_unsubscribe_browser_job', 'email_unsubscribe_browser_finish'], skills: [] }
    : { tools: ['email_unsubscribe'], skills: ['email-unsubscribe'] });
}
