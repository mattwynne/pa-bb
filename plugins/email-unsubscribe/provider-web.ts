// Twilio documents its default link infrastructure and the separate ASM group,
// global, and preference links. The hosted form schema is not public. Require
// positive list evidence in addition to the direct ASM URL shape.
// https://help.twilio.com/articles/50688232632475-Avoiding-URL-blocking-by-Microsoft-Defender
// https://help.twilio.com/articles/47438004361499
const sendGridHosts = new Set(['sendgrid.net', 'eu.sendgrid.net']);
const sendGridAccountHost = /^u([1-9][0-9]*)\.ct\.sendgrid\.net$/;
const asmUnsubscribe = /^\/asm\/unsubscribe\/?$/;
const isGroupSelector = (key: string) => key === 'group_id' || key === 'asm_group_id';

function sendGridUnsubscribe(url: URL, groupLink: string | undefined) {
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
      groups.length > 1 || (groups[0] && !/^[1-9][0-9]*$/.test(groups[0][1])) ||
      groupLink !== url.href) return undefined;
  return 'sendgrid_group' as const;
}

const hostedRoutes = [sendGridUnsubscribe];
export type HostedRoute = NonNullable<ReturnType<typeof sendGridUnsubscribe>>;

export function hostedUnsubscribe(url: URL, groupLink: string | undefined): HostedRoute | undefined {
  for (const check of hostedRoutes) {
    const route = check(url, groupLink);
    if (route) return route;
  }
  return undefined;
}

export function keepsHostedPath(route: HostedRoute, initial: URL, next: URL) {
  return route === 'sendgrid_group' && next.origin === initial.origin && asmUnsubscribe.test(next.pathname);
}

export function keepsHostedFields(route: HostedRoute, initial: URL, params: URLSearchParams) {
  if (route !== 'sendgrid_group' || new Set(params.keys()).size !== params.size) return false;
  return [...initial.searchParams].every(([key, value]) => params.get(key) === value) &&
    [...params].every(([key, value]) => initial.searchParams.has(key) ||
      /^(?:csrf_token|csrfmiddlewaretoken|authenticity_token|_csrf)$/.test(key) ||
      (key === 'action' && value === 'unsubscribe') ||
      (key === 'scope' && value === 'group'));
}
