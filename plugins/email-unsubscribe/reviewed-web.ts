import { getDomain } from 'tldts';
import { inspectPage, type renderMessage } from './message.ts';
import type { PageReview } from './page-review-contract.ts';
import { manualGuidance, type Result } from './unsubscribe.ts';
import { httpsTarget, isRedirect, sameOriginRedirect, WebFailure, type WebRequest } from './web.ts';

type Message = NonNullable<Awaited<ReturnType<typeof renderMessage>>>;
type Failure = (stage: string, category: string) => void;
const method = 'reviewed_web';

export function reviewTarget(message: Message) {
  const link = message.malformedOneClick ? message.manualListWeb : message.ambiguous ? undefined : message.web;
  return link ? httpsTarget(link) : null;
}

export function pageReview(message: Message, url: URL, operation: PageReview['operation'], couldNotCheck: boolean): PageReview {
  const domain = (host: string) => getDomain(host, { allowPrivateDomains: true });
  const senderDomain = message.fromHost && domain(message.fromHost);
  const destinationDomain = domain(url.hostname);
  const sharedDomain = message.fromHost !== url.hostname && senderDomain && senderDomain === destinationDomain ? senderDomain : undefined;
  return { operation, from: message.from ?? null, destinationHost: url.hostname,
    ...(sharedDomain ? { sharedDomain } : {}), couldNotCheck };
}

export async function visitReviewedPage(initial: URL, web: WebRequest, failure: Failure, signal: AbortSignal,
  offerForm: boolean): Promise<{ result: Result; form?: URL }> {
  let url = initial;
  const visited = new Set([url.href]);
  try {
    let page = await web(url, signal);
    while (isRedirect(page.status)) {
      const next = sameOriginRedirect(page.location, url);
      if (!next || visited.has(next.href) || visited.size >= 5) {
        failure(method, 'redirect_stopped');
        return { result: { status: 'unverified', method, reason: 'reviewed_page_redirect_stopped',
          guidance: `BB stopped at a redirect and couldn’t confirm the unsubscribe. ${manualGuidance}` } };
      }
      visited.add(next.href);
      url = next;
      page = await web(url, signal);
    }
    if (page.status < 200 || page.status >= 300) {
      failure(method, 'page_unavailable');
      return { result: { status: 'unverified', method, reason: 'reviewed_page_unavailable',
        guidance: `The site didn’t return an unsubscribe page. ${manualGuidance}` } };
    }
    const inspected = inspectPage(page.html, url, undefined, true);
    if (inspected.kind === 'confirmed' && page.status !== 202 && page.status !== 206)
      return { result: { status: 'confirmed', method, reason: 'sender_confirmed' } };
    if (offerForm && inspected.kind === 'form' && inspected.method === 'get' && page.status === 200) {
      const action = new URL(inspected.target);
      action.search = inspected.fields.toString();
      const form = httpsTarget(action.href);
      if (form && form.href !== url.href && form.origin === initial.origin)
        return { form, result: { status: 'page_opened', method, reason: 'confirmation_available',
          guidance: `The page opened and offered a confirmation. ${manualGuidance}` } };
    }
    return { result: { status: 'page_opened', method, reason: 'reviewed_page_opened',
      guidance: `The page opened. BB couldn’t confirm that the list was removed. ${manualGuidance}` } };
  } catch (error) {
    const reason = error instanceof WebFailure ? error.reason : signal.aborted ? 'cancelled' : 'request_unverified';
    failure(method, reason);
    const notSent = visited.size === 1 && error instanceof WebFailure && !error.sent;
    return { result: { status: notSent ? 'needs_user' : 'unverified', method, reason,
      guidance: `BB couldn’t open the unsubscribe page. ${manualGuidance}` } };
  }
}
