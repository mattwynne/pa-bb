// Twilio documents its default link infrastructure and the separate ASM group,
// global, and preference links. The hosted form schema is not public. Require
// positive list evidence in addition to the direct ASM URL shape.
// https://help.twilio.com/articles/50688232632475-Avoiding-URL-blocking-by-Microsoft-Defender
// https://help.twilio.com/articles/47438004361499
const sendGridHosts = new Set(['sendgrid.net', 'eu.sendgrid.net']);
const sendGridAccountHost = /^u([1-9][0-9]*)\.ct\.sendgrid\.net$/;
const asmUnsubscribe = /^\/asm\/unsubscribe\/?$/;
const isGroupSelector = (key: string) => key === 'group_id' || key === 'asm_group_id';

function sendGridUnsubscribe(url: URL) {
  const account = sendGridAccountHost.exec(url.hostname)?.[1];
  if ((!account && !sendGridHosts.has(url.hostname)) || !asmUnsubscribe.test(url.pathname)) return undefined;
  const params = url.searchParams;
  const user = params.get('user_id');
  const data = params.get('data');
  const groups = [...params].filter(([key]) => isGroupSelector(key));
  if (!user || !/^[1-9][0-9]*$/.test(user) || (account && account !== user) ||
      !data || !/^[A-Za-z0-9_-]+={0,2}$/.test(data) ||
      new Set(params.keys()).size !== params.size ||
      [...params.keys()].some(key => key !== 'user_id' && key !== 'data' && !isGroupSelector(key)) ||
      groups.length > 1 || (groups[0] && !/^[1-9][0-9]*$/.test(groups[0][1]))) return undefined;
  return 'sendgrid_group' as const;
}

// Route and scope evidence for each provider lives in provider-coverage.md.
const dnsLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const mailchimpHost = new RegExp(`^${dnsLabel}\\.us[1-9][0-9]*\\.list-manage\\.com$`);
const mailchimpEntry = /^\/unsubscribe\/?$/;
const mailchimpFields: Readonly<Record<string, RegExp>> = {
  u: /^[a-f0-9]{25}$/, id: /^[a-f0-9]{10}$/, e: /^[a-f0-9]{10}$/, c: /^[a-f0-9]{10}$/, t: /^b$/,
};

function mailchimpUnsubscribe(url: URL) {
  const params = url.searchParams;
  if (mailchimpHost.test(url.hostname) && mailchimpEntry.test(url.pathname) &&
      params.has('u') && params.has('id') && params.has('e') &&
      new Set(params.keys()).size === params.size &&
      [...params].every(([key, value]) => Object.hasOwn(mailchimpFields, key) && mailchimpFields[key]!.test(value)))
    return 'mailchimp_audience' as const;
}

const ghostHost = new RegExp(`^${dnsLabel}\\.ghost\\.io$`);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function ghostUnsubscribe(url: URL) {
  const params = url.searchParams;
  if (ghostHost.test(url.hostname) && url.pathname === '/unsubscribe/' && params.size === 3 &&
      uuid.test(params.get('uuid') ?? '') && uuid.test(params.get('newsletter') ?? '') &&
      /^[a-f0-9]{64}$/.test(params.get('key') ?? '')) return 'ghost_newsletter' as const;
}

const hostedRoutes = [sendGridUnsubscribe, mailchimpUnsubscribe, ghostUnsubscribe] as const;
export type HostedRoute = NonNullable<ReturnType<(typeof hostedRoutes)[number]>>;

export function hostedUnsubscribe(url: URL): HostedRoute | undefined {
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
  for (const check of hostedRoutes) {
    const route = check(url);
    if (route) return route;
  }
  return undefined;
}

export function linkCategory(url: URL | null) {
  if (!url) return 'unavailable' as const;
  const hosted = hostedUnsubscribe(url);
  if (hosted) return hosted;
  const numberedSendGridHost = sendGridAccountHost.test(url.hostname);
  if (numberedSendGridHost && /^\/(?:ls|wf)\/click\/?$/.test(url.pathname)) return 'sendgrid_tracking' as const;
  if (numberedSendGridHost && url.pathname === '/wf/unsubscribe') return 'sendgrid_wf_unsubscribe' as const;
  if ((numberedSendGridHost || sendGridHosts.has(url.hostname)) && asmUnsubscribe.test(url.pathname))
    return 'sendgrid_unverified_direct' as const;
  return 'unrecognized' as const;
}

export function keepsHostedPath(route: HostedRoute, initial: URL, next: URL, step: 'redirect' | 'post' | 'get') {
  if (next.origin !== initial.origin) return false;
  if (route === 'sendgrid_group') return asmUnsubscribe.test(next.pathname);
  if (route === 'mailchimp_audience') {
    if (step === 'redirect') return mailchimpEntry.test(next.pathname) || next.pathname === '/unsub_confirm.html';
    return step === 'post' && next.pathname === '/unsubscribe/post';
  }
  return false;
}

export function keepsHostedFields(route: HostedRoute, initial: URL, params: URLSearchParams) {
  if (new Set(params.keys()).size !== params.size) return false;
  return [...initial.searchParams].every(([key, value]) => params.get(key) === value) &&
    [...params].every(([key, value]) => initial.searchParams.has(key) ||
      /^(?:csrf_token|csrfmiddlewaretoken|authenticity_token|_csrf)$/.test(key) ||
      (key === 'action' && value === 'unsubscribe') ||
      (route === 'sendgrid_group' && key === 'scope' && value === 'group'));
}
