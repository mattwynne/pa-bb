import { blockReason, draftGuidance, type BlockReason } from './mail-dispatch.ts';
import { z } from 'zod';
import { formDiagnosticsSchema, type FormDiagnostics } from './form-diagnostics.ts';
import { exactSenderSite, inspectPage, isWebsiteOperation, mailboxAddress, mailtoRequest, renderMessage, signatureIssues, verifyOneClick, type SignatureIssue } from './message.ts';
import { httpsTarget, isRedirect, WebFailure, type WebRequest, type WebResponse } from './web.ts';

export const targetSchema = z.object({
  provider: z.enum(['gmail', 'fastmail']),
  account: z.string().min(1).max(320).regex(/^[^\s\x00-\x1f\x7f]+$/),
  emailId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
}).strict().refine(target => target.provider === 'fastmail' || z.email().safeParse(target.account).success,
  { path: ['account'], message: 'Use the connected Gmail account email address.' });
export type Target = z.infer<typeof targetSchema>;
export const mailtoReviewId = z.uuid();
const mailtoReviewSchema = z.object({ id: mailtoReviewId, listId: z.string().min(1).max(253), from: mailboxAddress, to: mailboxAddress });

export const messageSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), mailbox: z.email().max(320), mime: z.base64().max(3 * 1024 * 1024),
    contextualRecipient: z.union([mailboxAddress, z.literal('identity_unavailable')]).optional() }),
  z.object({ status: z.enum(['account_missing', 'missing', 'ineligible', 'too_large']) }),
]);
export const mailResultSchema = z.object({ status: z.enum(['request_sent', 'needs_user', 'unverified']), draftMayRemain: z.boolean().optional(), block: blockReason.optional() });
export type Method = 'one_click' | 'web_link' | 'web_form' | 'browser' | 'mailto' | 'reviewed_web';
export type Status = 'confirmed' | 'request_sent' | 'needs_user' | 'unavailable' | 'unverified' | 'in_progress' | 'page_opened';
const httpResponseClasses = ['informational', 'success', 'redirect', 'client_error', 'server_error'] as const;
type PostDiagnostics = {
  httpStatus?: number;
  responseClass: typeof httpResponseClasses[number] | 'unknown';
  nextStep: 'manual_confirmation';
};
export const resultSchema = z.object({
  status: z.enum(['confirmed', 'request_sent', 'needs_user', 'unavailable', 'unverified', 'in_progress', 'page_opened']),
  method: z.enum(['one_click', 'web_link', 'web_form', 'browser', 'mailto', 'reviewed_web']).optional(),
  reason: z.string().regex(/^[a-z0-9_ ]{1,128}$/),
  draftMayRemain: z.boolean().optional(), childThreadId: z.string().regex(/^thr_[a-z0-9]+$/).optional(),
  diagnostics: z.object({ httpStatus: z.number().int().min(100).max(599).optional(),
    responseClass: z.enum([...httpResponseClasses, 'unknown']), nextStep: z.literal('manual_confirmation') }).optional(),
  signatureIssue: z.enum(signatureIssues).optional(), reviewedMailto: mailtoReviewSchema.optional(),
  formDiagnostics: formDiagnosticsSchema.optional(),
  guidance: z.string().max(1024).optional(),
});
export type Result = {
  status: Status; method?: Method; reason: string; draftMayRemain?: boolean; childThreadId?: string;
  diagnostics?: PostDiagnostics; guidance?: string; signatureIssue?: SignatureIssue;
  formDiagnostics?: FormDiagnostics;
  reviewedMailto?: z.infer<typeof mailtoReviewSchema>;
};

export const manualGuidance = 'If you recognize the sender, go directly to a subscription settings page you already trust and check this list there.';

function postDiagnostics(status: number): PostDiagnostics {
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const responseClass = httpStatus === undefined ? 'unknown' : httpResponseClasses[Math.floor(httpStatus / 100) - 1]!;
  return { ...(httpStatus === undefined ? {} : { httpStatus }), responseClass, nextStep: 'manual_confirmation' };
}
export type UnsubscribeMail = NonNullable<ReturnType<typeof mailtoRequest>>;
export type Sender = (mail: UnsubscribeMail, signal: AbortSignal) => Promise<z.infer<typeof mailResultSchema>>;
export type Browser = (url: URL, recipient: string | undefined, signal: AbortSignal) => Promise<Result>;
type Ports = {
  web: WebRequest;
  browser: Browser;
  send?: Sender;
  verify?: typeof verifyOneClick;
  reviewUnfamiliarPage?: boolean;
  hostedWeb?(url: URL, signal: AbortSignal): Promise<Result | undefined>;
  failure(stage: string, category: string): void;
};

export function mailPolicyOutcome(block: BlockReason): Result {
  return { status: 'needs_user', method: 'mailto', reason: block,
    guidance: draftGuidance(block, 'Use your email client to unsubscribe from this message.') };
}

export async function sendUnsubscribeMail(mail: UnsubscribeMail, send: Sender, failure: Ports['failure'], signal: AbortSignal): Promise<Result> {
  const method = 'mailto';
  signal.throwIfAborted();
  try {
    const { status, draftMayRemain, block } = await send(mail, signal);
    if (block) return mailPolicyOutcome(block);
    return { status, method, reason: status === 'request_sent' ? 'email_sent' : status === 'needs_user' ? 'send_unavailable' : 'send_unverified', ...(draftMayRemain ? { draftMayRemain } : {}) };
  } catch {
    failure(method, 'send_unverified');
    return { status: 'unverified', method, reason: 'send_unverified' };
  }
}

export async function unsubscribeMessage(message: NonNullable<Awaited<ReturnType<typeof renderMessage>>>,
  ports: Ports, signal: AbortSignal): Promise<Result> {
  async function sendMail(): Promise<Result> {
    if (!message.mail) return { status: 'unavailable', reason: 'no_unsubscribe_method' };
    const method = 'mailto';
    if (!message.recipient) return { status: 'needs_user', method, reason: 'recipient_not_verified' };
    const mail = mailtoRequest(message.mail, message.recipient);
    if (!mail || !ports.send) return { status: 'needs_user', method, reason: mail ? 'send_unavailable' : 'unsupported_mailto' };
    return sendUnsubscribeMail(mail, ports.send, ports.failure, signal);
  }

  if (message.malformedOneClick) {
    ports.failure('one_click', 'invalid_headers');
    return { status: 'needs_user', method: 'one_click', reason: 'one_click_headers_invalid',
      guidance: `BB couldn’t check the unsubscribe link for this email. ${manualGuidance}` };
  }
  if (message.ambiguous) return { status: 'needs_user', reason: 'ambiguous_unsubscribe_links' };
  let url = message.web && httpsTarget(message.web);
  if (!url) return sendMail();

  let method: Method = 'one_click';
  try {
    if (message.oneClick) {
      let verification: Awaited<ReturnType<typeof verifyOneClick>>;
      try {
        verification = await (ports.verify ?? verifyOneClick)(message.raw, signal, undefined, message.signedHeaders);
        signal.throwIfAborted();
      } catch {
        verification = 'verification_unavailable';
      }
      if (verification !== 'verified') {
        ports.failure(method, verification);
        return { status: 'needs_user', method, reason: 'one_click_signature_unverified', signatureIssue: verification,
          guidance: `BB couldn’t check the unsubscribe link for this email. ${manualGuidance}` };
      }
      const response = await ports.web(url, signal, new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }));
      // Partial Content is a response to a range GET. Its body cannot
      // establish the outcome of this POST.
      if (ok(response) && response.status !== 206) {
        const page = inspectPage(response.html, url, message.recipient);
        // HTTP 202 explicitly leaves processing incomplete.
        if (page.kind === 'confirmed' && response.status !== 202)
          return { status: 'confirmed', method, reason: 'sender_confirmed' };
        if (page.kind !== 'blocked' && page.kind !== 'form')
          return { status: 'request_sent', method, reason: 'one_click_accepted' };
      }
      if (![404, 405, 410, 415].includes(response.status)) {
        const reason = 'unexpected_post_response';
        const diagnostics = postDiagnostics(response.status);
        ports.failure(method, [reason, diagnostics.responseClass, diagnostics.httpStatus].join(' ').trimEnd());
        return { status: 'unverified', method, reason, diagnostics };
      }
    }

    method = 'web_link';
    if (ports.hostedWeb) {
      const hosted = await ports.hostedWeb(url, signal);
      if (hosted) return hosted;
    }
    if (ports.reviewUnfamiliarPage && !exactSenderSite(message.fromHost, url.hostname))
      return { status: 'needs_user', method, reason: 'unfamiliar_web_destination', guidance: manualGuidance };
    let page = await ports.web(url, signal);
    const visited = new Set([url.href]);
    while (isRedirect(page.status) && page.location && visited.size < 5) {
      const next = httpsTarget(page.location, url);
      if (!next || visited.has(next.href)) return { status: 'needs_user', method, reason: 'unsubscribe_redirect_unavailable' };
      visited.add(next.href);
      url = next;
      page = await ports.web(url, signal);
    }
    if (isRedirect(page.status)) return { status: 'needs_user', method, reason: 'unsubscribe_redirect_unavailable' };
    if ([404, 410].includes(page.status)) {
      if (message.mail) return sendMail();
      return { status: 'unavailable', method, reason: 'unsubscribe_page_missing' };
    }
    const inspected = ok(page) ? inspectPage(page.html, url, message.recipient) : { kind: 'browser' as const };
    if (inspected.kind === 'confirmed') return { status: 'confirmed', method, reason: 'sender_confirmed' };
    if (inspected.kind === 'blocked') return { status: 'needs_user', method, reason: 'login_or_challenge' };
    if (('websiteOperation' in inspected && inspected.websiteOperation) || [...url.searchParams.keys()].some(isWebsiteOperation))
      return { status: 'needs_user', method, reason: 'website_form_review_required' };
    if (inspected.kind === 'form') {
      method = 'web_form';
      const destination = new URL(inspected.target);
      if (inspected.method === 'get') destination.search = inspected.fields.toString();
      const submitted = await ports.web(destination, signal, inspected.method === 'post' ? inspected.fields : undefined);
      if (ok(submitted) && inspectPage(submitted.html, inspected.target).kind === 'confirmed')
        return { status: 'confirmed', method, reason: 'sender_confirmed' };
      if (submitted.status === 303 && submitted.location) {
        const receipt = httpsTarget(submitted.location, destination);
        if (receipt?.origin === destination.origin && receipt.href !== destination.href) {
          const confirmation = await ports.web(receipt, signal);
          if (ok(confirmation) && inspectPage(confirmation.html, receipt).kind === 'confirmed')
            return { status: 'confirmed', method, reason: 'sender_confirmed' };
        }
      }
      return { status: 'unverified', method, reason: 'form_confirmation_missing' };
    }
    method = 'browser';
    return await ports.browser(url, message.recipient, signal);
  } catch (error) {
    const reason = error instanceof WebFailure ? error.reason : signal.aborted ? 'cancelled' : 'request_unverified';
    ports.failure(method, reason);
    return { status: error instanceof WebFailure && !error.sent && method !== 'web_form' ? 'needs_user' : 'unverified', method, reason };
  }
}

function ok(response: WebResponse) {
  return response.status >= 200 && response.status < 300;
}
