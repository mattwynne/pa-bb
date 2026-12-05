import { createHash, randomUUID } from 'node:crypto';
import { experimental_PluginRpcRefusal, type BbPluginApi, type PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { mailtoRequest, renderMessage, verifyListIdentity, verifyOneClick } from './message.ts';
import { browserThreads } from './browser-thread.ts';
import { mailResultSchema, mailtoReviewId, manualGuidance, messageSchema, resultSchema, sendUnsubscribeMail, targetSchema,
  unsubscribeMessage, type Browser, type Result, type Sender, type Target } from './unsubscribe.ts';
import { listChoiceApproval, pageReviewApproval, pageReviewRenderer, recoveryApproval, redirectApproval, type PageReview } from './page-review-contract.ts';
import { contextualNomination, unsubscribeReviewRpc } from './review-contract.ts';
import { hostedUnsubscribe, linkCategory } from './provider-web.ts';
import { completeGhostUnsubscribe, completeReviewedUnsubscribe, contextualScopeAllowed, pageReview, redirectDestinationAllowed,
  redirectPending, reviewedVisitLimit, reviewTarget } from './reviewed-web.ts';
import { httpsTarget, maxHttpsTargetLength, webRequest, type WebRequest } from './web.ts';

type Message = NonNullable<Awaited<ReturnType<typeof renderMessage>>>;
type ExactMessage = { key: string; message: Message };
type EvidenceStatus = z.infer<typeof unsubscribeReviewRpc.unsubscribeReviewEvidence.output>['status'];
type Loaded = ExactMessage | { error: Result; status: EvidenceStatus };
const pending: Result = { status: 'unverified', reason: 'prior_attempt_may_have_run' };
const pendingPage: Result = { ...pending, method: 'reviewed_web', guidance: manualGuidance };
const reviewPending: Result = { status: 'needs_user', method: 'reviewed_web', reason: 'page_review_pending' };
const reviewTtlMs = 10 * 60_000;
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const stoppedEvidence = z.strictObject({ fingerprint: hashSchema, oneClickAttempted: z.boolean(),
  recordedAt: z.number().int(), revision: z.uuid() });
const redirectEvidence = z.strictObject({
  fingerprint: hashSchema, sourceHash: hashSchema, recordedAt: z.number().int(),
  destination: z.string().min(1).max(maxHttpsTargetLength), previousVisits: z.number().int().min(1).max(reviewedVisitLimit - 1),
});
const legacyStoppedReceipt = z.strictObject({
  status: z.literal('unverified'), method: z.literal('reviewed_web'), reason: z.literal('reviewed_form_stopped'),
  guidance: resultSchema.shape.guidance,
});
type Receipt = { raw: string; outcome: Result; stopped?: z.infer<typeof stoppedEvidence>; legacyStopped: boolean;
  redirect?: z.infer<typeof redirectEvidence> };
type AttemptEvidence = { oneClickAttempted: boolean };
const stoppedBeforeForm = (outcome: Result) => outcome.status === 'unverified' && outcome.method === 'reviewed_web' &&
  (outcome.reason === 'reviewed_form_stopped' || outcome.reason === 'reviewed_form_choice_skipped' ||
    (outcome.reason === 'reviewed_form_unavailable' && outcome.formDiagnostics?.formMethod !== 'unknown' && Boolean(outcome.formDiagnostics)));
const unsafeFormRules = new Set(['broad_scope', 'one_click_field', 'unsupported_path', 'unsafe_action',
  'duplicate_scope', 'ambiguous_scope', 'list_selector_changed', 'list_path_changed', 'website_action_path_changed',
  'website_action_query_changed', 'website_target_unbound', 'website_operation_invalid', 'website_form_changed',
  'website_approval_missing', 'website_page_not_html']);
const stoppedAtWebsiteOperation = (outcome: Result) => outcome.reason === 'reviewed_form_stopped' &&
  outcome.formDiagnostics?.rule === 'one_click_field' && outcome.formDiagnostics.formMethod === 'post' &&
  outcome.formDiagnostics.sameSite === 'same_origin';
const recoveryGuidance = {
  eligible: 'Ask again for this exact message and approve the new website visit in BB.',
  approved_website: 'BB retained the website approval and recorded that it stopped before submitting. Ask BB to continue on that approved website for this exact message.',
  website_approval_required: 'BB recorded that it stopped before submitting. It could not establish a previous approval for this exact website link. Ask again for this message and choose Visit again and unsubscribe in BB.',
  legacy_approval_required: 'The earlier receipt records a stop before form submission. Ask again for this exact message and choose Visit again and unsubscribe in BB to authorize a website-only continuation.',
  no_stopped_form: 'This outcome does not establish a stop before form submission.',
  evidence_changed: 'BB could not match the saved recovery evidence to this message and link.',
  prior_submission_possible: 'BB recorded an earlier one-click attempt. Check the subscription directly.',
  scope_unavailable: 'BB could not keep the unsubscribe limited to this recipient and list.',
  redirect_approval_required: redirectPending.guidance!,
  redirect_evidence_missing: 'This receipt did not preserve a reviewable redirect destination. BB cannot resume it or repeat the original visit, which may have changed your subscription. Check this list in subscription settings you already trust.',
};

export default function plugin(bb: BbPluginApi, ports: {
  web?: WebRequest; verify?: typeof verifyOneClick; verifyList?: typeof verifyListIdentity;
} = {}) {
  const browser = browserThreads(bb);
  const db = bb.storage.database();
  bb.storage.migrate(db, ['CREATE TABLE IF NOT EXISTS unsubscribe_receipts (target TEXT PRIMARY KEY, result TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS unsubscribe_recovery_history (recovery TEXT PRIMARY KEY, target TEXT NOT NULL, previous_result TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS unsubscribe_context (target TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, link INTEGER NOT NULL)']);
  const getContext = db.prepare('SELECT fingerprint, link FROM unsubscribe_context WHERE target = ?');
  const saveContext = db.prepare(`INSERT INTO unsubscribe_context (target, fingerprint, link) VALUES (?, ?, ?)
    ON CONFLICT(target) DO UPDATE SET fingerprint = excluded.fingerprint, link = excluded.link
    WHERE unsubscribe_context.fingerprint != excluded.fingerprint`);
  const get = db.prepare('SELECT result FROM unsubscribe_receipts WHERE target = ?');
  const claim = db.prepare('INSERT OR IGNORE INTO unsubscribe_receipts (target, result) VALUES (?, ?)');
  const save = db.prepare('UPDATE unsubscribe_receipts SET result = ? WHERE target = ?');
  const replace = db.prepare('UPDATE unsubscribe_receipts SET result = ? WHERE target = ? AND result = ?');
  const archive = db.prepare('INSERT INTO unsubscribe_recovery_history (recovery, target, previous_result) VALUES (?, ?, ?)');
  const reserveRecovery = db.transaction((key: string, prior: string, reserved: string, id: string, previousResult: string) => {
    if (replace.run(reserved, key, prior).changes !== 1) return false;
    archive.run(id, key, previousResult);
    return true;
  });
  const clear = db.prepare('DELETE FROM unsubscribe_receipts WHERE target = ?');
  db.prepare(`UPDATE unsubscribe_receipts
    SET result = json_set(result, '$.status', 'unverified', '$.reason', 'browser_interrupted_by_reload')
    WHERE json_extract(result, '$.status') = 'in_progress'`).run();
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const mailtoReviews = new Map<string, { id: string; fingerprint: string; expiresAt: number }>();
  const pageReviews = new Set<string>();
  let activeAttempts = 0;
  bb.rpc.register({ status: { input: z.null(), output: z.object({ browser: z.literal('bb_subthread'),
    reviewedWeb: z.literal('bounded_https_form'), reviewedMailto: z.literal(true), stoppedFormRecovery: z.literal(true),
    legacyStoppedFormRecovery: z.literal('website_approval'), reviewedWebsiteForm: z.literal('exact_target'),
    contextualReview: z.literal(true), contextualEvidenceDiagnostics: z.literal(true), redirectReview: z.literal(true),
    activeAttempts: z.number().int(), pendingPageReviews: z.number().int(), pendingMailtoReviews: z.number().int(),
    pendingBrowserJobs: z.number().int() }) } }, {
    status: () => ({ browser: 'bb_subthread' as const, reviewedWeb: 'bounded_https_form' as const, reviewedMailto: true as const,
      stoppedFormRecovery: true as const, legacyStoppedFormRecovery: 'website_approval' as const, reviewedWebsiteForm: 'exact_target' as const,
      contextualReview: true as const, contextualEvidenceDiagnostics: true as const, redirectReview: true as const,
      activeAttempts, pendingPageReviews: pageReviews.size,
      pendingMailtoReviews: [...mailtoReviews.values()].filter(review => review.expiresAt > Date.now()).length,
      pendingBrowserJobs: browser.activeJobs() }),
  });

  const signalFor = (signal: AbortSignal) => AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(45000)]);
  const failure = (stage: string, category: string) => bb.log.warn(`Email Unsubscribe ${stage} ${category}`);
  const providerPlugin = (target: Target) => target.provider === 'gmail' ? 'google-workspace' : 'fastmail';
  function readReceipt(key: string): Receipt | undefined {
    const row = get.get(key) as { result: string } | undefined;
    if (!row) return;
    const stored = JSON.parse(row.result);
    const outcome = resultSchema.parse(stored);
    return { raw: row.result, outcome, stopped: stoppedEvidence.safeParse(stored.stopped).data,
      redirect: outcome.reason === redirectPending.reason ? redirectEvidence.safeParse(stored.redirect).data : undefined,
      legacyStopped: legacyStoppedReceipt.safeParse(stored).success };
  }
  const receipt = (key: string) => readReceipt(key)?.outcome;
  const fingerprint = ({ key, message }: ExactMessage) => createHash('sha256').update(key).update(message.raw).digest('hex');
  const urlHash = (url: URL) => createHash('sha256').update(url.href).digest('hex');
  type Nomination = z.infer<typeof contextualNomination>;
  function nominatedLink(loaded: ExactMessage, nomination: Pick<Nomination, 'fingerprint' | 'link'>) {
    if (fingerprint(loaded) !== nomination.fingerprint) return;
    const evidence = loaded.message.contextEvidence();
    const link = evidence.status === 'available' ? evidence.links.get(nomination.link) : undefined;
    const url = link && new URL(link);
    if (url && contextualScopeAllowed(url, loaded.message.listId)) return link;
  }

  function withApprovedContext(loaded: ExactMessage) {
    const approval = getContext.get(loaded.key) as Pick<Nomination, 'fingerprint' | 'link'> | undefined;
    const link = approval && nominatedLink(loaded, approval);
    return { ...loaded, contextual: Boolean(link), message: link ? { ...loaded.message, web: link } : loaded.message };
  }

  function recoveryReason(loaded: ExactMessage, prior: Receipt | undefined): keyof typeof recoveryGuidance {
    if (prior?.outcome.reason === redirectPending.reason)
      return !prior.redirect ? 'redirect_evidence_missing' : redirectDestination(loaded, prior) ? 'redirect_approval_required' : 'evidence_changed';
    if (prior?.outcome.reason === 'reviewed_page_redirect_stopped') return 'redirect_evidence_missing';
    if (!prior || !stoppedBeforeForm(prior.outcome)) return 'no_stopped_form';
    const url = reviewTarget(loaded.message);
    if ((!prior.stopped && !prior.legacyStopped) || !url ||
        (prior.stopped && prior.stopped.fingerprint !== fingerprint(loaded))) return 'evidence_changed';
    if (prior.stopped?.oneClickAttempted) return 'prior_submission_possible';
    const form = prior.outcome.formDiagnostics;
    if (form?.recipientMatch === 'different' ||
        (form?.rule === 'provider_scope_changed' || form?.rule === 'one_click_field') &&
        (form.tokenMatch === 'different' || form.listMatch === 'different')) return 'scope_unavailable';
    if (prior.stopped && stoppedAtWebsiteOperation(prior.outcome)) {
      // For these recorded routes, only the native page or recovery approval
      // could reach the old reviewed form parser. The other entry point
      // required a recognized hosted route. The legacy card itself stored
      // only a label; the durable stop binds the approved action to the
      // exact mailbox, message bytes and link, after approval and re-read.
      return form?.route === 'generic' && linkCategory(url) === 'unrecognized'
        ? 'approved_website' : 'website_approval_required';
    }
    if (form && unsafeFormRules.has(form.rule)) return 'scope_unavailable';
    // The old implementation wrote this exact receipt before form submission.
    // An accepted or uncertain one-click POST returned its own outcome. Only
    // verification/marker refusal or explicit fallback responses (404, 405,
    // 410, 415) could lead here for mail advertising one-click.
    return prior.legacyStopped ? 'legacy_approval_required' : 'eligible';
  }

  function redirectDestination(loaded: ExactMessage, prior: Receipt) {
    const evidence = prior.redirect;
    const source = reviewTarget(loaded.message);
    if (!evidence || !source || evidence.fingerprint !== fingerprint(loaded) || evidence.sourceHash !== urlHash(source)) return;
    const destination = httpsTarget(evidence.destination);
    if (destination?.href === evidence.destination && redirectDestinationAllowed(destination, source, loaded.message.listId))
      return { source, destination, evidence };
  }

  function inspectReceipt(loaded: ExactMessage, prior?: Receipt) {
    const { message } = loaded;
    const selected = message.malformedOneClick ? message.manualListWeb : message.web;
    const url = selected ? httpsTarget(selected) : null;
    const route = url ? hostedUnsubscribe(url) : undefined;
    const outcome = prior?.outcome;
    const recovery = recoveryReason(loaded, prior);
    return { receipt: outcome ? { status: outcome.status, method: outcome.method, reason: outcome.reason,
      formDiagnostics: outcome.formDiagnostics } : null, preflight: {
      route: linkCategory(url), hostedScopeAnchored: Boolean(route && (route === 'sendgrid_group'
        ? message.groupLink === url?.href : message.recipient && message.footer === url?.href)),
      broaderLink: Boolean(url && message.broaderLinks.has(url.href)), ambiguousLink: message.ambiguous,
      verifiedRecipient: Boolean(message.recipient), recovery, recoveryGuidance: recoveryGuidance[recovery],
      ...(!url && message.contextEvidence().status === 'available' ? { contextGuidance:
        'Inbox Zero Review can assess the links in this email. A suggested website requires approval in Review and in the website card.' } : {}),
    } };
  }
  async function load(target: Target, signal: AbortSignal, contextualRecipient = false): Promise<Loaded> {
    let stage: EvidenceStatus = 'provider_read_unavailable';
    try {
      const loaded = messageSchema.parse(await bb.sdk.plugins.callRpc({
        pluginId: providerPlugin(target), method: 'unsubscribeMessage', input: { account: target.account, emailId: target.emailId,
          ...(target.provider === 'fastmail' && contextualRecipient ? { contextualRecipient: true } : {}) },
        outputSchema: messageSchema, signal,
      }));
      if (loaded.status !== 'ok') {
        failure('message_read', loaded.status);
        return { status: loaded.status, error: { status: loaded.status === 'ineligible' ? 'unavailable' : 'needs_user', reason: loaded.status } };
      }
      const key = createHash('sha256').update(JSON.stringify([target.provider, loaded.mailbox.toLowerCase(), target.emailId])).digest('hex');
      stage = 'mime_parse_unavailable';
      const message = await renderMessage(loaded.mime, loaded.mailbox,
        target.provider === 'fastmail' ? loaded.contextualRecipient : undefined);
      if (!message) return { status: 'too_large', error: { status: 'needs_user', reason: 'too_large' } };
      signal.throwIfAborted();
      return { key, message };
    } catch {
      const status = signal.aborted ? 'cancelled' : stage;
      failure('message_read', status);
      return { status, error: { status: 'needs_user', reason: 'message_read_unavailable' } };
    }
  }
  const sender = (target: Target): Sender => (mail, signal) => bb.sdk.plugins.callRpc({
    pluginId: providerPlugin(target), method: 'sendUnsubscribeMail', input: { account: target.account, ...mail },
    outputSchema: mailResultSchema, signal,
  });
  async function withReceipt(loaded: ExactMessage, signal: AbortSignal, attempt: (stillReserved: () => boolean) => Promise<Result>, options: {
    prior?: Receipt; page?: boolean; evidence?: AttemptEvidence;
    redirect?: () => Receipt['redirect'];
  } = {}): Promise<Result> {
    const { key } = loaded;
    const reservation = options.page ? pendingPage : pending;
    const id = randomUUID();
    const reserved = JSON.stringify({ ...reservation, reservationId: id });
    let admitted = false;
    activeAttempts++;
    try {
      signal.throwIfAborted();
      // Consume a redirect checkpoint before the destination request. History
      // keeps the outcome and never copies the destination's private token.
      admitted = options.prior ? reserveRecovery(key, options.prior.raw, reserved, id,
        options.prior.redirect ? JSON.stringify(options.prior.outcome) : options.prior.raw)
        : claim.run(key, reserved).changes === 1;
      if (!admitted) return receipt(key) ?? reservation;
      const outcome = await attempt(() => readReceipt(key)?.raw === reserved);
      // The existing browser child may complete while its spawn call returns.
      if (outcome.status === 'in_progress') return receipt(key) ?? outcome;
      const stopped = options.evidence && stoppedBeforeForm(outcome) ? { fingerprint: fingerprint(loaded),
        oneClickAttempted: options.evidence.oneClickAttempted, recordedAt: Date.now(), revision: id } : undefined;
      const redirect = options.redirect?.();
      const saved = JSON.stringify({ ...outcome, stopped, redirect });
      if (options.prior || redirect) {
        // Preserve the replacement and history even if the new visit stopped early.
        if (replace.run(saved, key, reserved).changes !== 1) return receipt(key) ?? reservation;
      } else if (['needs_user', 'unavailable'].includes(outcome.status)) clear.run(key);
      else save.run(saved, key);
      return outcome;
    } catch {
      failure('receipt', admitted ? 'write_unverified' : 'unavailable');
      return admitted ? reservation : { status: 'needs_user', reason: 'receipt_store_unavailable' };
    } finally { activeAttempts--; }
  }

  const web = ports.web ?? webRequest;
  function run(target: Target, loaded: ExactMessage, signal: AbortSignal,
    openBrowser: (key: string) => Browser, exactMethod = false, context?: PluginAgentToolContext, evidence?: AttemptEvidence) {
    const { key, message } = loaded;
    return withReceipt(loaded, signal, () => unsubscribeMessage(message, {
      web: async (url, webSignal, body) => {
        if (evidence && body?.has('List-Unsubscribe')) evidence.oneClickAttempted = true;
        return web(url, webSignal, body);
      },
      verify: ports.verify, failure, exactMethod, reviewUnfamiliarPage: !exactMethod,
      browser: openBrowser(key), send: sender(target),
      hostedWeb: context && (async (url, webSignal) => {
        const route = hostedUnsubscribe(url);
        const broader = message.broaderLinks.has(url.href);
        const anchored = route === 'sendgrid_group' ? message.groupLink === url.href
          : route && message.recipient && message.footer === url.href;
        if ((!anchored && !broader) || !await interactiveRequest(context, webSignal)) return undefined;
        if (broader) {
          failure('reviewed_web', 'reviewed_page_scope_unavailable broad_scope');
          return { status: 'needs_user', method: 'reviewed_web', reason: 'reviewed_page_scope_unavailable',
            guidance: `The link offers to manage subscriptions or unsubscribe from all mail. ${manualGuidance}` };
        }
        if (route === 'ghost_newsletter') {
          // A legacy footer can authorize this route. RFC 8058 messages are
          // handled by the signed path, including when that path is rejected.
          if (message.oneClick) return undefined;
          return completeGhostUnsubscribe(url, web, failure, webSignal);
        }
        return completeReviewedUnsubscribe(url, message.listId, web, failure, webSignal, route, { recipient: message.recipient });
      }),
    }, signal), { evidence });
  }

  async function interactiveRequest(context: PluginAgentToolContext, signal: AbortSignal) {
    try {
      // The host supplies dispatch provenance. An automation can also use a
      // preexisting conversation, so the thread creator alone is insufficient.
      const [latest] = await bb.sdk.threads.events.list({
        threadId: context.threadId, types: ['client/turn/requested'], order: 'desc', limit: '1', signal,
      });
      if (latest?.type === 'client/turn/requested' && latest.data.initiator === 'user' &&
        latest.data.senderThreadId === null &&
        !latest.data.input.some(part => part.type === 'text' && part.text.startsWith('[bb automation due:'))) return latest;
    } catch {
      failure('page_review', 'dispatch_unavailable');
      return undefined;
    }
  }

  async function askPage(context: PluginAgentToolContext, payload: PageReview) {
    const expiresAt = Date.now() + reviewTtlMs;
    const kind = payload.step?.kind;
    const approval = kind === 'redirect' ? redirectApproval : kind === 'recovery' ? recoveryApproval
      : kind === 'list_choice' ? listChoiceApproval : pageReviewApproval;
    const title = kind === 'redirect' ? 'Review the new unsubscribe site' : kind === 'recovery' ? 'Visit unsubscribe site again'
      : kind === 'list_choice' ? 'Confirm the list to unsubscribe from' : 'Review unsubscribe site';
    try {
      const result = await bb.ui.requestInput({
        threadId: context.threadId, rendererId: pageReviewRenderer,
        title,
        payload, timeoutMs: reviewTtlMs,
        presentation: { label: { pending: title, completed: kind === 'recovery' ? 'Approved another visit' : 'Approved unsubscribe' } },
      }, { signal: context.signal });
      return !context.signal.aborted && !lifetime.signal.aborted && Date.now() < expiresAt &&
        result.outcome === 'submitted' && result.value === approval;
    } catch {
      failure('page_review', 'interaction_unavailable');
      return false;
    }
  }

  async function reviewPage(context: PluginAgentToolContext, target: Target, loaded: ExactMessage & { contextual: boolean }, outcome: Result,
    evidence: AttemptEvidence, recovering?: Receipt, reuseWebsiteApproval = false): Promise<Result> {
    const url = reviewTarget(loaded.message);
    if (!url) return outcome;
    const requested = await interactiveRequest(context, signalFor(context.signal));
    if (!requested || (loaded.contextual && (requested.data.originPluginId || requested.data.retryOfRequestId)) ||
        (recovering && (requested.data.originPluginId || requested.data.retryOfRequestId ||
        !Number.isFinite(requested.createdAt) || requested.createdAt <= (recovering.stopped?.recordedAt ?? 0))))
      return outcome;
    const reviewKey = loaded.key;
    const prior = readReceipt(reviewKey);
    if (prior?.raw !== recovering?.raw) return prior?.outcome ?? reviewPending;
    if (pageReviews.has(reviewKey)) return reviewPending;
    pageReviews.add(reviewKey);
    const version = fingerprint(loaded);
    try {
      // Only the host's response to this specific form can enter this
      // continuation. No agent tool accepts an approval ID or a URL.
      const step = recovering ? { kind: 'recovery' as const, ...(recovering.legacyStopped ? { legacy: true as const } : {}) } : undefined;
      if (!reuseWebsiteApproval && !await askPage(context, pageReview(loaded.message, url, step)))
        return { status: 'needs_user', method: 'reviewed_web', reason: 'review_not_approved',
          guidance: recovering ? 'BB kept the earlier outcome and skipped the new visit.'
            : 'The unsubscribe didn’t go ahead because the website review was skipped or closed.' };
      const signal = signalFor(context.signal);
      const current = await load(target, signal, loaded.contextual);
      const fresh = 'error' in current ? undefined : withApprovedContext(current);
      if (!fresh || fingerprint(fresh) !== version || fresh.contextual !== loaded.contextual || reviewTarget(fresh.message)?.href !== url.href)
        return { status: 'needs_user', method: 'reviewed_web', reason: 'review_evidence_changed',
        guidance: 'The unsubscribe details changed while you were reviewing them. Ask BB to check the message again.' };
      const route = fresh.contextual ? undefined : hostedUnsubscribe(url);
      const reviewedRoute = route === 'sendgrid_group' && fresh.message.groupLink !== url.href ? undefined : route;
      let redirect: Receipt['redirect'];
      const fullApproval = !requested.data.originPluginId && !requested.data.retryOfRequestId;
      const first = await withReceipt(fresh, signal, stillReserved => completeReviewedUnsubscribe(url, fresh.message.listId, web, failure, signal,
        reviewedRoute, {
          recipient: fresh.message.recipient,
          nativeApproval: fullApproval,
          contextual: fresh.contextual,
          exactWebsiteFormOnly: Boolean(recovering && stoppedAtWebsiteOperation(recovering.outcome)),
          stillReserved,
          recordRedirect: fullApproval && !evidence.oneClickAttempted ? (destination, previousVisits) => {
            redirect = { destination: destination.href, previousVisits, fingerprint: version,
              sourceHash: urlHash(url), recordedAt: Date.now() };
          } : undefined,
          chooseList: async choice => {
            if (!await askPage(context, pageReview(fresh.message, url, { kind: 'list_choice', ...choice }))) return;
            const choiceSignal = signalFor(context.signal);
            const current = await load(target, choiceSignal);
            if (!('error' in current) && fingerprint(current) === version && stillReserved()) return choiceSignal;
          },
        }), { page: true, prior: recovering, evidence, redirect: () => redirect });
      if (first.reason !== redirectPending.reason) return first;
      const checkpoint = readReceipt(reviewKey);
      return checkpoint ? await continueRedirect(context, target, fresh, checkpoint) : first;
    } finally { pageReviews.delete(reviewKey); }
  }

  async function continueRedirect(context: PluginAgentToolContext, target: Target,
    loaded: ExactMessage & { contextual: boolean }, prior: Receipt): Promise<Result> {
    const checkpoint = redirectDestination(loaded, prior);
    if (!checkpoint || readReceipt(loaded.key)?.raw !== prior.raw)
      return { ...prior.outcome, guidance: recoveryGuidance.evidence_changed };
    const { source, destination, evidence } = checkpoint;
    if (!await askPage(context, pageReview(loaded.message, destination, { kind: 'redirect', sourceHost: source.hostname })))
      return { ...redirectPending, reason: 'reviewed_redirect_not_approved',
        guidance: 'BB skipped the new site. Ask BB to continue for this exact message if you want to review the destination again.' };
    const signal = signalFor(context.signal);
    const current = await load(target, signal, true);
    const fresh = 'error' in current ? undefined : withApprovedContext(current);
    if (!fresh || fresh.contextual !== loaded.contextual || !redirectDestination(fresh, prior))
      return { ...redirectPending, reason: 'review_evidence_changed', guidance: recoveryGuidance.evidence_changed };
    const route = hostedUnsubscribe(destination);
    // A redirect alone cannot establish the independent footer/recipient
    // evidence required by provider-specific automation.
    return withReceipt(fresh, signal, stillReserved => completeReviewedUnsubscribe(destination, fresh.message.listId,
      web, failure, signal, route, {
        nativeApproval: true, contextual: true, previousVisits: evidence.previousVisits, stillReserved,
        recipient: fresh.message.recipient,
        chooseList: async choice => {
          if (!await askPage(context, pageReview(fresh.message, destination, { kind: 'list_choice', ...choice }))) return;
          const choiceSignal = signalFor(context.signal);
          const current = await load(target, choiceSignal, true);
          if (!('error' in current) && redirectDestination(withApprovedContext(current), prior) && stillReserved()) return choiceSignal;
        },
      }), { page: true, prior });
  }
  const verifyIdentity = (message: Message, signal: AbortSignal) =>
    (ports.verifyList ?? verifyListIdentity)(message.raw, signal, undefined, message.signedHeaders);

  async function signedMailto(message: Message, signal: AbortSignal) {
    if (!message.listId || !message.reviewedMail || !message.recipient) return null;
    const mail = mailtoRequest(message.reviewedMail, message.recipient);
    if (!mail) return null;
    try {
      return await verifyIdentity(message, signal) && !signal.aborted ? { listId: message.listId, mail } : null;
    } catch {
      failure('mailto_review', signal.aborted ? 'cancelled' : 'verification_unavailable');
      return null;
    }
  }

  async function offerMailto(threadId: string, loaded: ExactMessage, outcome: Result, signal: AbortSignal): Promise<Result> {
    const candidate = await signedMailto(loaded.message, signal);
    if (!candidate || receipt(loaded.key)) return outcome;
    const now = Date.now();
    for (const [thread, review] of mailtoReviews) if (review.expiresAt <= now) mailtoReviews.delete(thread);
    if (mailtoReviews.size >= 1000 && !mailtoReviews.has(threadId)) return outcome;
    const id = randomUUID();
    mailtoReviews.set(threadId, { id, fingerprint: fingerprint(loaded), expiresAt: now + reviewTtlMs });
    const { listId, mail: { from, to } } = candidate;
    return { ...outcome, reviewedMailto: { id, listId, from, to },
      guidance: `${outcome.guidance} A separately verified email unsubscribe is available for review. Confirm with the user before sending it.` };
  }

  async function applyMailto(threadId: string, id: string, target: Target, loaded: ExactMessage, signal: AbortSignal): Promise<Result> {
    const review = mailtoReviews.get(threadId);
    if (review?.id !== id || review.expiresAt <= Date.now() || review.fingerprint !== fingerprint(loaded)) {
      return receipt(loaded.key) ?? { status: 'needs_user', reason: 'mailto_review_unavailable' };
    }
    // Consume the review before awaiting verification. The durable receipt also
    // serializes this send with any other request for the same message.
    mailtoReviews.delete(threadId);
    const prior = receipt(loaded.key);
    if (prior) return prior;
    const candidate = await signedMailto(loaded.message, signal);
    if (!candidate) return { status: 'needs_user', method: 'mailto', reason: 'review_evidence_changed' };
    return withReceipt(loaded, signal, () => sendUnsubscribeMail(candidate.mail, sender(target), failure, signal));
  }

  type Inspect = z.infer<typeof unsubscribeReviewRpc.unsubscribeReviewInspect.output>;
  async function identify(loaded: ExactMessage, signal: AbortSignal, nomination?: Nomination): Promise<Inspect> {
    const prior = receipt(loaded.key);
    const meta = prior ? { receipt: prior } : {};
    if (nomination) {
      const link = nominatedLink(loaded, nomination);
      return link ? { candidate: { method: 'website_review', fingerprint: createHash('sha256')
        .update(nomination.fingerprint).update(String(nomination.link)).digest('hex') }, reason: 'verified', ...meta }
        : { candidate: null, reason: 'method_unavailable', ...meta };
    }
    const { message } = loaded;
    if (message.malformedOneClick || message.listWebAmbiguous || (!message.listWeb && !message.mail))
      return { candidate: null, reason: 'method_unavailable', ...meta };
    try {
      if (!message.listId || !await verifyIdentity(message, signal))
        return { candidate: null, reason: 'identity_unverified', ...meta };
      if (message.oneClick) {
        const verification = await (ports.verify ?? verifyOneClick)(message.raw, signal, undefined, message.signedHeaders);
        if (verification !== 'verified') {
          failure('one_click', verification);
          return { candidate: null, reason: 'method_unavailable', ...meta };
        }
      }
      signal.throwIfAborted();
    } catch {
      failure('list_identity', signal.aborted ? 'cancelled' : 'unavailable');
      return { candidate: null, reason: 'identity_unverified', ...meta };
    }
    return { candidate: { listId: message.listId, ...(message.listName ? { listName: message.listName } : {}),
      method: message.oneClick ? 'one_click' : message.listWeb ? 'web' : 'mailto', fingerprint: fingerprint(loaded) }, reason: 'verified', ...meta };
  }
  const requireInboxZero = ({ experimental_caller: caller }: { experimental_caller: { kind: string; pluginId?: string } }) => {
    if (caller.kind !== 'plugin' || caller.pluginId !== 'inbox-zero')
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Only Inbox Zero can request subscription review.' });
  };
  bb.rpc.register(unsubscribeReviewRpc, {
    async unsubscribeReviewEvidence({ diagnosticsOnly, ...input }, context) {
      requireInboxZero(context);
      const loaded = await load({ provider: 'fastmail', ...input }, signalFor(context.experimental_signal), true);
      if ('error' in loaded) return { status: loaded.status, context: null };
      const evidence = loaded.message.contextEvidence();
      if (evidence.status === 'identity_unavailable') failure('context_evidence', evidence.status);
      return { status: evidence.status, context: !diagnosticsOnly && evidence.status === 'available'
        ? { fingerprint: fingerprint(loaded), text: evidence.text, links: [...evidence.links.keys()] } : null };
    },
    async unsubscribeReviewInspect({ nomination, ...input }, context) {
      requireInboxZero(context);
      const signal = signalFor(context.experimental_signal);
      const result = await load({ provider: 'fastmail', ...input }, signal, Boolean(nomination));
      return 'error' in result ? { candidate: null, reason: 'message_unavailable' as const } : identify(result, signal, nomination);
    },
    async unsubscribeReviewApply({ fingerprint, nomination, ...input }, context) {
      requireInboxZero(context);
      const signal = signalFor(context.experimental_signal);
      const target = { provider: 'fastmail' as const, ...input };
      const loaded = await load(target, signal, Boolean(nomination));
      if ('error' in loaded) return loaded.error;
      const verified = await identify(loaded, signal, nomination);
      if (verified.receipt) return verified.receipt;
      if (verified.candidate?.fingerprint !== fingerprint) return { status: 'needs_user' as const, reason: 'review_evidence_changed' };
      if (nomination) {
        signal.throwIfAborted();
        saveContext.run(loaded.key, nomination.fingerprint, nomination.link);
        const saved = getContext.get(loaded.key) as Pick<Nomination, 'fingerprint' | 'link'> | undefined;
        return { status: 'needs_user' as const, reason: saved?.link === nomination.link && saved.fingerprint === nomination.fingerprint
          ? 'contextual_website_review_required' : 'review_evidence_changed' };
      }
      const { message } = loaded;
      const reviewed = { ...message, web: message.listWeb, ambiguous: false, mail: message.listWeb ? undefined : message.mail };
      return run(target, { ...loaded, message: reviewed }, signal, () => async () =>
        ({ status: 'needs_user', method: 'browser', reason: 'manual_browser_required' }), true);
    },
  }, { experimental_discoverable: false });

  bb.agents.registerTool({
    name: 'email_unsubscribe',
    description: 'Unsubscribe from one exact Gmail or Fastmail message with BB review when needed, or inspect the saved outcome and link category without visiting the site.',
    instructions: 'Use only for an explicit user request for the exact message. Gmail takes the connected mailbox address. Fastmail takes the authenticated JMAP account address or ID. Use receiptOnly to explain a saved outcome or classify the link without visiting it. Set resumeApprovedWebsite only when the user freshly and explicitly asks to continue on the previously approved website for this exact email. A saved redirect can reopen approval for its exact destination. BB can also reuse a proven original website approval in a supported stopped-form recovery. Let the user answer every native card. Do not open, paste, or independently fetch a reviewed message URL. If in_progress, link the existing browser child with @thread:<childThreadId> and wait for BB to deliver its result. Distinguish page_opened from confirmed and request_sent. For review or verification outcomes, use the plain-language guidance and keep technical diagnostics out of the default reply. Do not retry a request that may have taken effect or try another method automatically. If reviewedMailto is present, show its list ID, sending address and destination address. Pass its ID as mailtoReviewId in this thread with the same message and account only after separate, explicit approval to send that email. Follow the email-unsubscribe skill and any active triage workflow.',
    parameters: targetSchema.safeExtend({ mailtoReviewId: mailtoReviewId.optional(),
      resumeApprovedWebsite: z.literal(true).optional().describe('Continue after a stop when the user explicitly asks to resume the unsubscribe for this exact email.'),
      receiptOnly: z.boolean().optional().describe('Read the saved outcome and classify the link. Never visits the site, opens a review or sends mail.') })
      .refine(input => [input.receiptOnly, input.mailtoReviewId, input.resumeApprovedWebsite].filter(Boolean).length <= 1,
        { message: 'Choose one operation for this message.' }),
    async execute({ mailtoReviewId: reviewId, receiptOnly, resumeApprovedWebsite, ...target }, context) {
      const signal = signalFor(context.signal);
      const original = await load(target, signal, true);
      const loaded = 'error' in original ? original : withApprovedContext(original);
      let outcome: Result | ReturnType<typeof inspectReceipt>;
      if ('error' in loaded) outcome = loaded.error;
      else if (receiptOnly) outcome = inspectReceipt(loaded, readReceipt(loaded.key));
      else if (reviewId) outcome = await applyMailto(context.threadId, reviewId, target, loaded, signal);
      else if (pageReviews.has(loaded.key)) outcome = receipt(loaded.key) ?? reviewPending;
      else {
        const evidence: AttemptEvidence = { oneClickAttempted: false };
        const prior = readReceipt(loaded.key);
        if (prior) {
          const recovery = recoveryReason(loaded, prior);
          const canRecover = recovery === 'approved_website' || recovery === 'website_approval_required' ||
            (!resumeApprovedWebsite && (recovery === 'eligible' || recovery === 'legacy_approval_required'));
          const fallback = recovery === 'website_approval_required' || (resumeApprovedWebsite && !canRecover && recovery !== 'no_stopped_form')
            ? { ...prior.outcome, guidance: recoveryGuidance[recovery] } : prior.outcome;
          if (recovery === 'redirect_approval_required' && resumeApprovedWebsite && prior.redirect) {
            const requested = await interactiveRequest(context, signal);
            if (!requested || requested.data.originPluginId || requested.data.retryOfRequestId ||
                !(requested.createdAt > prior.redirect.recordedAt) || pageReviews.has(loaded.key)) outcome = prior.outcome;
            else {
              pageReviews.add(loaded.key);
              try { outcome = await continueRedirect(context, target, loaded, prior); }
              finally { pageReviews.delete(loaded.key); }
            }
          } else outcome = canRecover ? await reviewPage(context, target, loaded, fallback, evidence, prior,
            Boolean(resumeApprovedWebsite && recovery === 'approved_website')) : fallback;
        } else if (resumeApprovedWebsite) {
          outcome = { status: 'needs_user', method: 'reviewed_web', reason: 'review_evidence_missing',
            guidance: 'BB couldn’t find the saved stop and approval for this exact message. A fresh unsubscribe request can open a website review in BB.' };
        } else if (loaded.contextual) {
          outcome = await reviewPage(context, target, loaded, { status: 'needs_user', method: 'reviewed_web',
            reason: 'contextual_website_review_required',
            guidance: 'Ask to unsubscribe from this exact message in a direct chat to open the website approval.' }, evidence);
        } else {
          outcome = await run(target, loaded, signal,
            key => (url, recipient, browserSignal) => browser.start(context.threadId, context.projectId, url, recipient,
              result => save.run(JSON.stringify(result), key), browserSignal), false, context, evidence);
          const oneClickStopped = outcome.reason === 'one_click_signature_unverified' || outcome.reason === 'one_click_headers_invalid';
          if (oneClickStopped || outcome.reason === 'unfamiliar_web_destination' || outcome.reason === 'website_form_review_required') {
            const reviewed = await reviewPage(context, target, loaded, outcome, evidence);
            outcome = reviewed === outcome && oneClickStopped
              ? await offerMailto(context.threadId, loaded, outcome, signalFor(context.signal)) : reviewed;
          }
        }
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(outcome) }] };
    },
  });
  bb.agents.configure(context => browser.isChild(context.thread.id, context.thread.parentThreadId, context.pluginMetadata.unsubscribeJob)
    ? { tools: ['email_unsubscribe_browser_job', 'email_unsubscribe_browser_finish'], skills: [] }
    : { tools: ['email_unsubscribe'], skills: ['email-unsubscribe'] });
}
