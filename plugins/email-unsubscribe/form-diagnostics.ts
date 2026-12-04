import { z } from 'zod';
import { listFields, normalizeField } from './message.ts';
import { linkCategory, type HostedRoute } from './provider-web.ts';

export const formRules = [
  'missing_form', 'ambiguous_form', 'broad_scope', 'unsupported_encoding', 'unsafe_action', 'unsupported_controls',
  'ambiguous_submit', 'active_content', 'payload_limit', 'unexpected_page', 'personal_fields', 'one_click_field',
  'duplicate_scope', 'unproven_scope', 'ambiguous_scope', 'list_selector_changed', 'unsupported_path', 'invalid_path',
  'list_path_changed', 'list_selector_dropped', 'list_path_dropped', 'provider_scope_changed', 'repeated_get',
  'website_approval_missing', 'website_operation_invalid', 'website_action_path_changed', 'website_action_query_changed',
  'website_target_unbound', 'website_form_changed', 'website_page_not_html',
] as const;
export const recipientFields = /^(?:email(?:address)?|recipient)$/;
const csrfFields = /^(?:csrftoken|csrfmiddlewaretoken|authenticitytoken|csrf)$/;
const tokenFields = /^(?:key|token|code|data|hash|unsubscribetoken|optouttoken)$/;
const categories = ['list_selector', 'scope', 'token', 'recipient', 'csrf', 'operation', 'provider_account', 'other'] as const;
const matches = z.enum(['matched', 'different', 'missing', 'unverified', 'absent']);
export const formDiagnosticsSchema = z.strictObject({
  route: z.enum(['generic', 'sendgrid_group', 'mailchimp_audience', 'ghost_newsletter',
    'sendgrid_tracking', 'sendgrid_wf_unsubscribe', 'sendgrid_unverified_direct']),
  rule: z.enum(formRules),
  formMethod: z.enum(['get', 'post', 'unknown']),
  sameSite: z.enum(['same_origin', 'different_origin', 'unknown']),
  fieldCategories: z.array(z.enum(categories)).max(categories.length),
  listMatch: matches,
  tokenMatch: matches,
  recipientMatch: matches,
});
export type FormDiagnostics = z.infer<typeof formDiagnosticsSchema>;

function fieldCategory(key: string, hosted?: HostedRoute): typeof categories[number] {
  const field = normalizeField(key);
  if (listFields.test(field) || (hosted === 'mailchimp_audience' && key === 'id')) return 'list_selector';
  if (tokenFields.test(field) || (hosted === 'mailchimp_audience' && key === 'e')) return 'token';
  if (recipientFields.test(field)) return 'recipient';
  if (csrfFields.test(field)) return 'csrf';
  if (field === 'scope') return 'scope';
  if (/^(?:action|mode|unsubscribe|optout|listunsubscribe)$/.test(field)) return 'operation';
  if (hosted === 'sendgrid_group' && key === 'user_id' || hosted === 'mailchimp_audience' && key === 'u') return 'provider_account';
  return 'other';
}

export function formDiagnostics(rule: FormDiagnostics['rule'], initial: URL, fields: URLSearchParams, formMethod?: string,
  target?: URL | null, listId?: string, recipient?: string, hosted?: HostedRoute): FormDiagnostics {
  const category = (key: string) => fieldCategory(key, hosted);
  const seen = new Set([...fields.keys()].map(category));
  function match(kind: 'list_selector' | 'token'): z.infer<typeof matches> {
    const expected = [...initial.searchParams].filter(([key]) => category(key) === kind);
    const actual = [...fields].filter(([key]) => category(key) === kind);
    if (!actual.length) return expected.length ? 'missing' : 'absent';
    const expectedListId = kind === 'list_selector' ? listId : undefined;
    if ((!expected.length || expected.some(([, value]) => !value)) && !expectedListId) return 'unverified';
    if (expected.some(([key, value]) => fields.getAll(key).length !== 1 || fields.get(key) !== value)) return 'different';
    return actual.every(([key, value]) => expected.some(([name, original]) => name === key && original === value) ||
      (expectedListId && normalizeField(key) === 'listid' && value.toLowerCase() === expectedListId && fields.getAll(key).length === 1))
      ? 'matched' : 'different';
  }
  const addresses = [...fields].filter(([key]) => category(key) === 'recipient');
  const route = linkCategory(initial);
  return { route: route === 'unrecognized' || route === 'unavailable' ? 'generic' : route,
    rule, formMethod: formMethod === 'get' || formMethod === 'post' ? formMethod : 'unknown',
    sameSite: !target ? 'unknown' : target.origin === initial.origin ? 'same_origin' : 'different_origin',
    fieldCategories: categories.filter(field => seen.has(field)), listMatch: match('list_selector'), tokenMatch: match('token'),
    recipientMatch: !addresses.length ? 'absent' : !recipient ? 'unverified'
      : addresses.length === 1 && addresses[0]![1].toLowerCase() === recipient.toLowerCase() ? 'matched' : 'different' };
}
