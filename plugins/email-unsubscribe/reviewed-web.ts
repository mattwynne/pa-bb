import { getDomain } from 'tldts';
import { formDiagnostics, recipientFields, type FormDiagnostics } from './form-diagnostics.ts';
import { contextualPathBlocked, exactSenderSite, inspectPage, isWebsiteOperation, listFields, normalizeField, type renderMessage } from './message.ts';
import type { PageReview } from './page-review-contract.ts';
import { keepsHostedFields, keepsHostedPath, type HostedRoute } from './provider-web.ts';
import { manualGuidance, type Result } from './unsubscribe.ts';
import { httpsTarget, isRedirect, maxHttpsTargetLength, sameOriginRedirect, WebFailure, type WebRequest, type WebResponse } from './web.ts';

type Message = NonNullable<Awaited<ReturnType<typeof renderMessage>>>;
type Failure = (stage: string, category: string) => void;
type Form = Extract<ReturnType<typeof inspectPage>, { kind: 'form' }>;
type Review = {
  recipient?: string; nativeApproval?: boolean; contextual?: boolean; exactWebsiteFormOnly?: boolean; stillReserved?: () => boolean;
  chooseList?: (choice: NonNullable<Form['choice']>) => Promise<AbortSignal | undefined>;
  recordRedirect?: (destination: URL, previousVisits: number) => void;
  previousVisits?: number;
};
const method = 'reviewed_web';
export const reviewedVisitLimit = 5;
export const redirectPending: Result = { status: 'needs_user', method, reason: 'reviewed_redirect_approval_required',
  guidance: 'BB saved the new destination before visiting it. Ask BB to continue the unsubscribe for this exact message to review that destination.' };

export function reviewTarget(message: Message) {
  const link = message.malformedOneClick ? message.manualListWeb : message.ambiguous ? undefined : message.web;
  return link && !message.broaderLinks.has(link) ? httpsTarget(link) : null;
}

export function pageReview(message: Message, url: URL, step: PageReview['step']): PageReview {
  const senderHost = message.fromHost ?? null;
  const destinationHost = url.hostname;
  const relationship = senderHost && senderHost !== destinationHost ? 'different'
    : exactSenderSite(message.fromHost, destinationHost) ? 'same' : 'unknown';
  const domain = (host: string) => getDomain(host, { allowPrivateDomains: true });
  const senderDomain = senderHost && domain(senderHost);
  const destinationDomain = domain(destinationHost);
  const sharedDomain = relationship === 'different' && senderDomain === destinationDomain;
  const short = (host: string | null) => host && host.length <= 48 && !/(?:^|\.)xn--/.test(host) ? host : null;
  return { relationship, senderHost, destinationHost, ...(step ? { step } : {}),
    senderSite: short(sharedDomain ? senderHost : senderDomain ?? senderHost),
    destinationSite: short(sharedDomain ? destinationHost : destinationDomain ?? destinationHost) };
}

const broadScope = /^(?:all|every|global|\*)$/i;
const personalFields = /^(?:email(?:address)?|recipient|name|first(?:name)?|last(?:name)?|phone(?:number)?|address|user(?:name)?|password)$/;
const listPath = /\/(?:lists?|newsletters?|subscriptions?|audiences?|groups?)\/([^/]+)/i;

function listScopeIssue(params: URLSearchParams, initial: URL, listId?: string, hosted?: HostedRoute) {
  const seen = new Set<string>();
  const scope = params.get('scope');
  let selector: string | undefined;
  for (const [key, value] of params) {
    const field = normalizeField(key);
    if (field === 'listunsubscribe') return 'one_click_field';
    if (/^(?:unsubscribeall|optoutall|globalunsubscribe|all|global|lists|subscriptions|audiences|groups|topics)$/.test(field) ||
      key.includes('[') || key.includes(']') || (/^(?:unsubscribe|optout|action|mode|scope)$/.test(field) && broadScope.test(value.trim())))
      return 'broad_scope';
    if ((listFields.test(field) || field === 'scope') && seen.has(field)) return 'duplicate_scope';
    seen.add(field);
    if (field === 'scope' && key !== 'scope') return 'unproven_scope';
    if (!listFields.test(field)) continue;
    if (selector) return 'ambiguous_scope';
    if (broadScope.test(value.trim())) return 'broad_scope';
    if (!value || (initial.searchParams.get(key) !== value && !(field === 'listid' && listId && value.toLowerCase() === listId)))
      return 'list_selector_changed';
    selector = field;
  }
  if (scope !== null) {
    const group = hosted === 'sendgrid_group' || (selector && /^(?:asm)?group/.test(selector));
    if (scope !== (group ? 'group' : 'list') || (!group && !selector)) return 'unproven_scope';
  }
  return undefined;
}

function pathScopeIssue(url: URL, initial: URL, listId?: string) {
  // A path can also name an explicit list or send a visitor to account-wide
  // settings. Opaque unsubscribe tokens continue to be handled by the site.
  let path: string, originalPath: string;
  try {
    path = decodeURIComponent(url.pathname);
    originalPath = decodeURIComponent(initial.pathname);
  } catch { return 'invalid_path'; }
  if (/(?:^|\/)(?:login|log-in|signin|sign-in|subscribe|(?:manage[-_])?preferences|(?:unsubscribe|opt[-_]?out)[-_]?all|all|global)(?:\/|$)/i.test(path))
    return 'unsupported_path';
  const listInPath = listPath.exec(path)?.[1];
  if (listInPath && listInPath !== listId && listInPath !== listPath.exec(originalPath)?.[1]) return 'list_path_changed';
  return undefined;
}

export function contextualScopeAllowed(url: URL, listId?: string) {
  return !contextualPathBlocked(url) && !pathScopeIssue(url, url, listId) && !listScopeIssue(url.searchParams, url, listId);
}

function preservedSelectors(expected: URLSearchParams, actual: URLSearchParams) {
  return [...expected].every(([key, value]) =>
    (key !== 'scope' && !listFields.test(normalizeField(key))) || actual.get(key) === value);
}

const opaque = (value: string) => /^[A-Za-z0-9_.~=-]{12,}$/.test(value) &&
  (/[0-9A-Z_~=]/.test(value) || /^[a-f]{16,}$/.test(value));

export function redirectDestinationAllowed(next: URL, initial: URL, listId?: string) {
  if (next.origin === initial.origin || next.href.length > maxHttpsTargetLength || !contextualScopeAllowed(next, listId) ||
      listScopeIssue(next.searchParams, initial, listId) || !preservedSelectors(initial.searchParams, next.searchParams))
    return false;
  if (pathScopeIssue(next, initial, listId)) return false;
  const path = decodeURIComponent(next.pathname);
  const sourceList = listPath.exec(decodeURIComponent(initial.pathname))?.[1];
  if (sourceList && listPath.exec(path)?.[1] !== sourceList) return false;
  const segments = path.split('/');
  const endpoint = /^(?:unsubscribe|opt[-_]?out)(?:\.(?:html?|php|aspx?))?$/i;
  if (!segments.some(part => endpoint.test(part))) return false;
  const seen = new Set<string>();
  for (const key of next.searchParams.keys()) {
    const field = normalizeField(key);
    if (seen.has(field) || personalFields.test(field)) return false;
    seen.add(field);
  }
  const values = [...next.searchParams].filter(([key]) => !listFields.test(normalizeField(key))).map(([, value]) => value);
  return [...segments.filter(part => !endpoint.test(part)), ...values].some(opaque);
}

function websiteOperationIssue(form: Form, initial: URL, current: URL, submitted: URLSearchParams) {
  if (form.method !== 'post' || !form.hiddenWebsiteOperation || form.fields.size !== 1 ||
      [...form.target.searchParams.keys()].some(isWebsiteOperation))
    return 'website_operation_invalid';
  if (current.pathname !== initial.pathname || form.target.pathname !== initial.pathname) return 'website_action_path_changed';
  if (current.href !== initial.href || form.target.href !== initial.href) return 'website_action_query_changed';
  // Match the entire URL above. A nontrivial opaque component can live in
  // either the path or query, without relying on a provider's parameter names.
  if (![...decodeURIComponent(initial.pathname).split('/'), ...initial.searchParams.values()].some(opaque))
    return 'website_target_unbound';
  if (new Set(submitted.keys()).size !== submitted.size) return 'duplicate_scope';
}

function formRequest(form: Form, initial: URL, current: URL, page: WebResponse, listId?: string, hosted?: HostedRoute, review?: Review) {
  const recipient = review?.chooseList ? review.recipient : undefined;
  const action = new URL(form.target);
  const fields = [...form.fields];
  const isPost = form.method === 'post';
  const submitted = new URLSearchParams(isPost ? [...action.searchParams, ...fields] : fields);
  const operation = [...action.searchParams.keys(), ...form.fields.keys()].some(isWebsiteOperation);
  const pathIssue = pathScopeIssue(action, initial, listId);
  if (pathIssue) return pathIssue;
  if (review?.contextual && contextualPathBlocked(action)) return 'unsupported_path';
  if (review?.exactWebsiteFormOnly && !operation) return 'website_form_changed';
  if (operation) {
    if (!review?.nativeApproval) return 'website_approval_missing';
    if (!page.htmlDocument) return 'website_page_not_html';
    const issue = websiteOperationIssue(form, initial, current, submitted);
    if (issue) return issue;
    // Scope checks below still inspect the entire approved URL. This field
    // has already been validated as the sole body field of the HTML form.
    submitted.delete('List-Unsubscribe');
  }
  const personal = [...action.searchParams, ...fields].filter(([key]) => personalFields.test(normalizeField(key)));
  if (personal.length) {
    const [key, value] = personal[0]!;
    const evidence = formDiagnostics('personal_fields', initial, submitted, form.method, action, listId, recipient, hosted);
    if (personal.length !== 1 || !isPost || action.searchParams.has(key) || !recipientFields.test(normalizeField(key)) || !value ||
        evidence.recipientMatch !== 'matched' || evidence.tokenMatch !== 'matched') return 'personal_fields';
  }
  const issue = listScopeIssue(submitted, initial, listId, hosted) ??
    (!isPost && listScopeIssue(action.searchParams, initial, listId, hosted));
  if (issue) return issue;
  if (![initial.searchParams, current.searchParams, action.searchParams].every(expected => preservedSelectors(expected, submitted)))
    return 'list_selector_dropped';
  const originalList = listPath.exec(decodeURIComponent(initial.pathname))?.[1];
  if (originalList && listPath.exec(decodeURIComponent(action.pathname))?.[1] !== originalList)
    return 'list_path_dropped';
  if (hosted && (!keepsHostedPath(hosted, initial, action, form.method) || !keepsHostedFields(hosted, initial, submitted)))
    return 'provider_scope_changed';
  // A browser replaces the action query for a GET form.
  if (!isPost) action.search = submitted.toString();
  const url = httpsTarget(action.href);
  if (!url || url.origin !== initial.origin) return 'unsafe_action';
  return { url, body: isPost ? form.fields : undefined, websiteOperation: operation };
}

function confirmsRemoval(page: WebResponse, inspected: ReturnType<typeof inspectPage>) {
  return page.status >= 200 && page.status < 300 && page.status !== 202 && page.status !== 206 && inspected.kind === 'confirmed';
}

export async function completeReviewedUnsubscribe(initial: URL, listId: string | undefined,
  web: WebRequest, failure: Failure, signal: AbortSignal, hosted?: HostedRoute, review?: Review): Promise<Result> {
  let url = initial;
  const visited = new Set([url.href]);
  let opened = false;
  let submitting = false;
  let submittedRequest = false;
  const confirmed: Result = { status: 'confirmed', method, reason: 'sender_confirmed' };
  function stopped(reason: string, explanation: string, status: Result['status'] = 'unverified', detail?: string,
    evidence?: FormDiagnostics): Result {
    failure(method, detail ? `${reason} ${detail}` : reason);
    return { status, method, reason, guidance: `${explanation} ${manualGuidance}`, ...(evidence ? { formDiagnostics: evidence } : {}) };
  }
  try {
    const issue = pathScopeIssue(initial, initial, listId) ?? listScopeIssue(initial.searchParams, initial, listId, hosted);
    if (issue)
      return stopped('reviewed_page_scope_unavailable', 'BB couldn’t tell whether this link was for just this list.', 'needs_user', issue);
    signal.throwIfAborted();
    let page = await web(url, signal);
    opened = true;
    while (isRedirect(page.status)) {
      const next = page.location && httpsTarget(page.location, url);
      const visits = (review?.previousVisits ?? 0) + visited.size;
      if (next && next.origin !== url.origin) {
        if (review?.recordRedirect && !review.exactWebsiteFormOnly && !hosted && visits < reviewedVisitLimit &&
            redirectDestinationAllowed(next, initial, listId) && redirectDestinationAllowed(next, url, listId)) {
          review.recordRedirect(next, visits);
          return redirectPending;
        }
        return stopped('reviewed_page_redirect_stopped',
          'The approved site redirected to a different website. BB stopped before visiting it and couldn’t confirm the unsubscribe.');
      }
      if (review?.exactWebsiteFormOnly || !next || visited.has(next.href) || visits >= reviewedVisitLimit || pathScopeIssue(next, initial, listId) ||
          (review?.contextual && contextualPathBlocked(next)) ||
          listScopeIssue(next.searchParams, initial, listId, hosted) || !preservedSelectors(initial.searchParams, next.searchParams) ||
          (hosted && (!keepsHostedPath(hosted, initial, next, 'redirect') || next.search !== url.search || next.pathname === url.pathname)))
        return stopped('reviewed_page_redirect_stopped', 'The page tried to send BB somewhere it couldn’t use. BB couldn’t confirm the unsubscribe.');
      visited.add(next.href);
      url = next;
      page = await web(url, signal);
    }
    if ([401, 403].includes(page.status))
      return stopped('reviewed_page_blocked', 'The site requires a sign-in or a security check that BB couldn’t complete.');
    if (page.status < 200 || page.status >= 300)
      return stopped('reviewed_page_unavailable', 'The site didn’t return an unsubscribe page.');
    const inspected = inspectPage(page.html, url, undefined, true, review && {
      recipient: review.chooseList ? review.recipient : undefined, listId, initial, chooseList: Boolean(review.chooseList),
    });
    if (confirmsRemoval(page, inspected)) return confirmed;
    if (inspected.kind === 'blocked')
      return stopped('reviewed_page_blocked', 'The site requires a sign-in or a security check that BB couldn’t complete.');
    if (inspected.kind !== 'form' || page.status !== 200) {
      const rule = page.status === 200 && inspected.kind === 'browser' ? inspected.formIssue : 'unexpected_page';
      const evidence = inspected.kind === 'browser' ? inspected.evidence : inspected.kind === 'form' ? inspected : undefined;
      const explanation = 'BB couldn’t find a clear way to unsubscribe from just this list on the page.';
      return stopped('reviewed_form_unavailable', rule === 'active_content' ?
        `${explanation} The page uses active content, and BB couldn’t keep a browser visit limited to this list.` : explanation,
        'unverified', rule, evidenceFor(rule, evidence));
    }
    const form = formRequest(inspected, initial, url, page, listId, hosted, review);
    if (typeof form === 'string' || (form.body === undefined && visited.has(form.url.href))) {
      const rule = typeof form === 'string' ? form : 'repeated_get';
      const explanation = rule === 'website_action_path_changed' || rule === 'website_action_query_changed'
        ? 'The form goes to a different address than the approved unsubscribe link.'
        : rule === 'website_form_changed' ? 'The website no longer shows the same kind of unsubscribe form.'
          : 'BB couldn’t tell whether the form would unsubscribe you from just this list on this website.';
      return stopped('reviewed_form_stopped', explanation,
        'unverified', rule, evidenceFor(rule, inspected));
    }

    if (inspected.choice) {
      const approved = await review?.chooseList?.(inspected.choice);
      if (!approved) return stopped('reviewed_form_choice_skipped', 'BB stopped before submitting the form for that list.');
      signal = approved;
    }

    signal.throwIfAborted();
    if (review?.stillReserved && !review.stillReserved()) return { status: 'unverified', method, reason: 'review_evidence_changed' };
    submitting = true;
    const submitted = await web(form.url, signal, form.body);
    submittedRequest = true;
    if (confirmsRemoval(submitted, inspectPage(submitted.html, form.url, undefined, true)))
      return form.websiteOperation ? { ...confirmed, reason: 'website_form_confirmed' } : confirmed;
    if (submitted.status === 303 && !hosted && !form.websiteOperation) {
      const next = sameOriginRedirect(submitted.location, form.url);
      if (next && next.href !== form.url.href && !visited.has(next.href) &&
          !(review?.contextual && contextualPathBlocked(next)) &&
          !pathScopeIssue(next, initial, listId) && !listScopeIssue(next.searchParams, initial, listId)) {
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

  function evidenceFor(rule: FormDiagnostics['rule'], form?: { method: string; target: URL | null; fields: URLSearchParams }) {
    const fields = new URLSearchParams(form?.method === 'post' ?
      [...(form.target?.searchParams ?? []), ...form.fields] : form?.fields);
    return formDiagnostics(rule, initial, fields, form?.method, form?.target, listId, review?.recipient, hosted);
  }
}

// Ghost exposes a newsletter-specific POST on the same fixed route as its
// footer. The controller's empty 201 only acknowledges the request.
export async function completeGhostUnsubscribe(url: URL, web: WebRequest, failure: Failure, signal: AbortSignal): Promise<Result> {
  try {
    const page = await web(url, signal, new URLSearchParams());
    if (page.status === 201 && !page.html && !page.location)
      return { status: 'request_sent', method, reason: 'hosted_unsubscribe_accepted' };
  } catch (error) {
    if (error instanceof WebFailure && !error.sent) {
      failure(method, error.reason);
      return { status: 'needs_user', method, reason: error.reason, guidance: manualGuidance };
    }
  }
  failure(method, 'hosted_unsubscribe_unverified');
  return { status: 'unverified', method, reason: 'hosted_unsubscribe_unverified',
    guidance: `BB couldn’t confirm whether the site processed the unsubscribe. ${manualGuidance}` };
}
