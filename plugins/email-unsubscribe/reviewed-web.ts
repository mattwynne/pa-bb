import { getDomain } from 'tldts';
import { exactSenderSite, inspectPage, type renderMessage } from './message.ts';
import type { PageReview } from './page-review-contract.ts';
import { manualGuidance, type Result } from './unsubscribe.ts';
import { httpsTarget, isRedirect, sameOriginRedirect, WebFailure, type WebRequest, type WebResponse } from './web.ts';

type Message = NonNullable<Awaited<ReturnType<typeof renderMessage>>>;
type Failure = (stage: string, category: string) => void;
type Form = Extract<ReturnType<typeof inspectPage>, { kind: 'form' }>;
const method = 'reviewed_web';

export function reviewTarget(message: Message) {
  const link = message.malformedOneClick ? message.manualListWeb : message.ambiguous ? undefined : message.web;
  return link ? httpsTarget(link) : null;
}

export function pageReview(message: Message, url: URL): PageReview {
  const senderHost = message.fromHost ?? null;
  const destinationHost = url.hostname;
  const relationship = senderHost && senderHost !== destinationHost ? 'different'
    : exactSenderSite(message.fromHost, destinationHost) ? 'same' : 'unknown';
  const domain = (host: string) => getDomain(host, { allowPrivateDomains: true });
  const senderDomain = senderHost && domain(senderHost);
  const destinationDomain = domain(destinationHost);
  const sharedDomain = relationship === 'different' && senderDomain === destinationDomain;
  const short = (host: string | null) => host && host.length <= 48 && !/(?:^|\.)xn--/.test(host) ? host : null;
  return { relationship, senderHost, destinationHost,
    senderSite: short(sharedDomain ? senderHost : senderDomain ?? senderHost),
    destinationSite: short(sharedDomain ? destinationHost : destinationDomain ?? destinationHost) };
}

const listFields = /^(?:list|mailinglist|newsletter|subscription|audience|group|topic|campaign)(?:id|name)?$/;
const broadScope = /^(?:all|every|global|\*)$/i;
const personalFields = /^(?:email(?:address)?|recipient|name|first(?:name)?|last(?:name)?|phone(?:number)?|address|user(?:name)?|password)$/;
const normalizeField = (key: string) => key.toLowerCase().replace(/[-_]/g, '');
const listPath = /\/(?:lists?|newsletters?|subscriptions?|audiences?)\/([^/]+)/i;

function keepsListScope(params: URLSearchParams, initial: URL, listId?: string) {
  const original = new Map([...initial.searchParams].map(([key, value]) => [normalizeField(key), value]));
  const seen = new Set<string>();
  for (const [key, value] of params) {
    const field = normalizeField(key);
    if (field === 'listunsubscribe' || /^(?:all|global|scope|lists|subscriptions|audiences|groups|topics)$/.test(field) ||
      key.includes('[') || key.includes(']') || (/^(?:unsubscribe|optout|action|mode)$/.test(field) && broadScope.test(value)))
      return false;
    if (!listFields.test(field)) continue;
    if (seen.has(field) || broadScope.test(value) ||
      (original.get(field) !== value && !(field === 'listid' && listId && value.toLowerCase() === listId))) return false;
    seen.add(field);
  }
  return true;
}

function keepsPageScope(url: URL, initial: URL, listId?: string) {
  // A path can also name an explicit list or send a visitor to account-wide
  // settings. Opaque unsubscribe tokens continue to be handled by the site.
  let path: string, originalPath: string;
  try {
    path = decodeURIComponent(url.pathname);
    originalPath = decodeURIComponent(initial.pathname);
  } catch { return false; }
  if (/(?:^|\/)(?:login|log-in|signin|sign-in|subscribe|preferences|unsubscribe-all|opt-out-all|all)(?:\/|$)/i.test(path)) return false;
  const listInPath = listPath.exec(path)?.[1];
  return (!listInPath || listInPath === listId || listInPath === listPath.exec(originalPath)?.[1]) &&
    keepsListScope(url.searchParams, initial, listId);
}

function formRequest(form: Form, initial: URL, current: URL, listId?: string) {
  const action = new URL(form.target);
  const fields = [...form.fields];
  if (fields.some(([key]) => personalFields.test(normalizeField(key))) || !keepsPageScope(action, initial, listId) ||
      !keepsListScope(new URLSearchParams(form.method === 'post' ? [...action.searchParams, ...fields] : fields), initial, listId)) return null;
  // Browsers replace the action query when submitting a GET form. Preserve
  // an explicit list selector by refusing any form that would drop it.
  if (form.method === 'get') {
    if ([...action.searchParams].some(([key, value]) => listFields.test(normalizeField(key)) && !form.fields.getAll(key).includes(value)))
      return null;
    action.search = form.fields.toString();
  }
  const url = httpsTarget(action.href);
  if (!url || url.origin !== initial.origin || (form.method === 'get' && url.href === current.href)) return null;
  return { url, body: form.method === 'post' ? form.fields : undefined };
}

function confirmsRemoval(page: WebResponse, inspected: ReturnType<typeof inspectPage>) {
  return page.status >= 200 && page.status < 300 && page.status !== 202 && page.status !== 206 && inspected.kind === 'confirmed';
}

export async function completeReviewedUnsubscribe(initial: URL, listId: string | undefined,
  web: WebRequest, failure: Failure, signal: AbortSignal): Promise<Result> {
  let url = initial;
  const visited = new Set([url.href]);
  let opened = false;
  let submitting = false;
  let submittedRequest = false;
  const confirmed: Result = { status: 'confirmed', method, reason: 'sender_confirmed' };
  function stopped(reason: string, explanation: string, status: Result['status'] = 'unverified'): Result {
    failure(method, reason);
    return { status, method, reason, guidance: `${explanation} ${manualGuidance}` };
  }
  try {
    if (!keepsPageScope(initial, initial, listId))
      return stopped('reviewed_page_scope_unavailable', 'BB couldn’t tell whether this link was for just this list.', 'needs_user');
    let page = await web(url, signal);
    opened = true;
    while (isRedirect(page.status)) {
      const next = sameOriginRedirect(page.location, url);
      if (!next || visited.has(next.href) || visited.size >= 5 || !keepsPageScope(next, initial, listId))
        return stopped('reviewed_page_redirect_stopped', 'The page tried to send BB somewhere it couldn’t use. BB couldn’t confirm the unsubscribe.');
      visited.add(next.href);
      url = next;
      page = await web(url, signal);
    }
    if ([401, 403].includes(page.status))
      return stopped('reviewed_page_blocked', 'The site requires a sign-in or a security check that BB couldn’t complete.');
    if (page.status < 200 || page.status >= 300)
      return stopped('reviewed_page_unavailable', 'The site didn’t return an unsubscribe page.');
    const inspected = inspectPage(page.html, url, undefined, true);
    if (confirmsRemoval(page, inspected)) return confirmed;
    if (inspected.kind === 'blocked')
      return stopped('reviewed_page_blocked', 'The site requires a sign-in or a security check that BB couldn’t complete.');
    if (inspected.kind !== 'form' || page.status !== 200)
      return stopped('reviewed_form_unavailable', 'BB couldn’t find a clear way to unsubscribe from just this list on the page.');
    const form = formRequest(inspected, initial, url, listId);
    if (!form || (form.body === undefined && visited.has(form.url.href)))
      return stopped('reviewed_form_stopped', 'BB couldn’t tell whether the form would unsubscribe you from just this list on this website.');

    submitting = true;
    const submitted = await web(form.url, signal, form.body);
    submittedRequest = true;
    if (confirmsRemoval(submitted, inspectPage(submitted.html, form.url, undefined, true))) return confirmed;
    if (submitted.status === 303) {
      const next = sameOriginRedirect(submitted.location, form.url);
      if (next && next.href !== form.url.href && !visited.has(next.href) && keepsPageScope(next, initial, listId)) {
        const confirmation = await web(next, signal);
        if (confirmsRemoval(confirmation, inspectPage(confirmation.html, next, undefined, true))) return confirmed;
      }
    }
    return stopped('reviewed_form_confirmation_missing', 'BB sent the unsubscribe request. The site didn’t confirm that the list was removed.');
  } catch (error) {
    const reason = error instanceof WebFailure ? error.reason : signal.aborted ? 'cancelled' : 'request_unverified';
    const notSent = error instanceof WebFailure && !error.sent;
    if (submittedRequest)
      return stopped(reason, 'BB sent the unsubscribe request and couldn’t read the confirmation page.');
    if (submitting && !notSent)
      return stopped(reason, 'BB couldn’t tell whether the site received the unsubscribe request.');
    return stopped(reason, submitting ? 'BB couldn’t reach the site to submit the form.' : 'BB couldn’t open the unsubscribe page.',
      !opened && notSent ? 'needs_user' : 'unverified');
  }
}
