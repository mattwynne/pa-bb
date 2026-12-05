import { Resolver } from 'node:dns/promises';
import { dkimVerify } from 'mailauth';
import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import PostalMime, { addressParser } from 'postal-mime';
import { parse as parseDomain } from 'tldts';
import { z } from 'zod';
import { httpsTarget, maxHttpsTargetLength } from './web.ts';

export const mailboxAddress = z.email().max(320);
const managedKeys = ['list-unsubscribe', 'list-unsubscribe-post'] as const;
const identityKeys = ['from', 'list-id', 'list-unsubscribe'] as const;
type SignedHeaders = ReadonlyMap<string, string>;
const unsubscribeLabel = /^(?:unsubscribe|opt[ -]?out)(?: from (?:this|the) (?:list|newsletter|mailing list))?[.!]?$/i;
const groupUnsubscribeLabel = /^unsubscribe from this list[.!]?$/i;
const broaderLinkLabel = /\b(?:manage (?:email |subscription )?preferences|unsubscribe preferences|unsubscribe from (?:all|everything))\b/i;
const broaderScope = /\b(?:preferences|(?:all|every) (?:mailing )?(?:lists?|emails?|subscriptions?|newsletters?|communications?|messages?)|unsubscribe from (?:all|everything))\b/i;
export const normalizeField = (key: string) => key.toLowerCase().replace(/[-_]/g, '');
export const isWebsiteOperation = (key: string) => normalizeField(key) === 'listunsubscribe';
export const listFields = /^(?:list|mailinglist|newsletter|subscription|audience|group|asmgroup|topic|campaign)(?:id|name)?$/;
const success = /^(?:you (?:have (?:successfully been|been(?: successfully)?)|are now|are already|were successfully) unsubscribed(?: from (?:this|the) (?:list|mailing list|newsletter))?|(?:successfully |already )?unsubscribed|unsubscribe successful|your subscription has been removed)[.!]?$/i;

type Node = Tree.Node;
type Element = Tree.Element;
const hiddenTags = new Set(['script', 'style', 'head', 'noscript', 'template', 'iframe', 'svg']);
const isElement = (node: Node): node is Element => 'tagName' in node;
const attr = (node: Element, name: string) => node.attrs.find(item => item.name === name)?.value;
const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
const messageBlocks = new Set(['address', 'article', 'blockquote', 'div', 'footer', 'h1', 'h2', 'h3', 'header',
  'li', 'main', 'p', 'section', 'table', 'td', 'th', 'tr']);

function visible(node: Node, includeHidden = false, skip?: (element: Element) => boolean): Node[] {
  const pending = [node];
  const nodes: Node[] = [];
  while (pending.length) {
    const next = pending.pop()!;
    if (!includeHidden && isElement(next) && (hiddenTags.has(next.tagName) || attr(next, 'hidden') !== undefined ||
      attr(next, 'aria-hidden')?.toLowerCase() === 'true' ||
      /(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:[;\s!]|$))/i.test(attr(next, 'style') ?? '') ||
      skip?.(next))) continue;
    nodes.push(next);
    if ('childNodes' in next) for (let index = next.childNodes.length - 1; index >= 0; index--) pending.push(next.childNodes[index]!);
  }
  return nodes;
}

export function exactSenderSite(senderHost: string | undefined, destinationHost: string) {
  if (senderHost !== destinationHost || /(?:^|\.)xn--/.test(destinationHost)) return false;
  const domain = parseDomain(destinationHost, { allowPrivateDomains: true });
  return Boolean(domain.domain && domain.isIcann && !domain.isPrivate);
}

function label(node: Node) {
  const snippets = visible(node).filter((item): item is Tree.TextNode => item.nodeName === '#text');
  return clean(snippets.map(item => item.value).join(' '));
}

export function contextualPathBlocked(url: URL) {
  try {
    return /(?:^|\/)(?:checkout|cart|purchase|order|buy|(?:manage[-_])?(?:email[-_])?preferences|(?:unsubscribe|opt[-_]?out)[-_]?all)(?:[./_-]|$)/i
      .test(decodeURIComponent(url.pathname));
  } catch { return true; }
}

export const contextStatuses = ['available', 'html_missing', 'html_limit', 'recipient_unverified', 'identity_unavailable',
  'sender_unverified', 'unsubscribe_header_present', 'direct_footer_present', 'no_visible_links',
  'anchor_limit', 'link_length_limit', 'links_filtered', 'redaction_limit', 'text_limit'] as const;
type ContextEvidence = { status: 'available'; text: string; links: Map<number, string> } |
  { status: Exclude<typeof contextStatuses[number], 'available'> };

function contextEvidence(tree: Node, broaderLinks: Set<string>, subject: string | undefined): ContextEvidence {
  const nodes = visible(tree, false, element => attr(element, 'inert') !== undefined ||
    element.tagName === 'details' && attr(element, 'open') === undefined ||
    /(?:mso-hide\s*:\s*all|opacity\s*:\s*0(?:\.0+)?\s*(?:[;!]|$))/i.test(attr(element, 'style') ?? ''));
  const anchors = nodes.filter(isElement).filter(node => node.tagName === 'a' && attr(node, 'href') !== undefined);
  if (!anchors.length) return { status: 'no_visible_links' };
  if (anchors.length > 200) return { status: 'anchor_limit' };
  const hrefs = anchors.map(anchor => attr(anchor, 'href') ?? '');
  const destinations = hrefs.map(href => httpsTarget(href));
  const links = new Map<number, string>();
  const markers = new Map<Node, string>();
  for (const [index, anchor] of anchors.entries()) {
    const url = destinations[index];
    if (!url || contextualPathBlocked(url) || broaderLinks.has(url.href) ||
      destinations.filter(other => other?.href === url.href).length !== 1 || !label(anchor)) continue;
    let block: Node | null = anchor.parentNode;
    while (block && isElement(block) && !messageBlocks.has(block.tagName) && block.tagName !== 'body') block = block.parentNode;
    if (!block || broaderScope.test(label(block))) continue;
    const number = index + 1;
    links.set(number, url.href);
    markers.set(anchor, ` [link ${number}] `);
  }
  if (!links.size) return { status: hrefs.some(href => href.length > maxHttpsTargetLength) ? 'link_length_limit' : 'links_filtered' };
  // Provider URLs come only from href attributes. Also redact URL-like text
  // and make the link markers distinguishable from sender-supplied text.
  const tokenValues = [...new Set(destinations.flatMap(url => url ? [...url.searchParams.values()] : []))]
    .filter(value => value.length >= 8).sort((a, b) => b.length - a.length);
  if (tokenValues.length > 200 || tokenValues.reduce((size, value) => size + value.length, 0) > 8192)
    return { status: 'redaction_limit' };
  const redact = (value: string) => {
    let redacted = value.replace(/(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)\S+/gi, '[address removed]')
      .replace(/\[\s*link\s+\d+\s*\]/gi, '[link marker removed]');
    for (const token of tokenValues) redacted = redacted.replaceAll(token, '[link value removed]');
    return redacted;
  };
  const parts: string[] = [];
  let textRun = '';
  for (const node of nodes) {
    const marker = markers.get(node);
    if (marker) {
      parts.push(redact(textRun), marker);
      textRun = '';
    } else if (node.nodeName === '#text') textRun += (node as Tree.TextNode).value;
    else if (isElement(node) && (messageBlocks.has(node.tagName) || node.tagName === 'br')) textRun += '\n';
  }
  parts.push(redact(textRun));
  const text = ((subject ? redact(subject) + '\n\n' : '') + parts.join('')).trim();
  if (text.length > 48_000) return { status: 'text_limit' };
  return { status: 'available', text, links };
}

function unique<T>(items: T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined;
}

// RFC 2369 allows comments between URLs and tells clients to ignore whitespace
// within angle brackets. Stop at the first element outside that grammar.
function listUris(value: string) {
  let offset = 0;
  function skipComments() {
    let depth = 0;
    for (; offset < value.length; offset++) {
      const char = value[offset];
      if (char === '(') depth++;
      else if (depth && char === ')') depth--;
      else if (depth && char === '\\') offset++;
      else if (!depth && char !== ' ' && char !== '\t') break;
    }
  }
  const uris: string[] = [];
  while (offset < value.length) {
    skipComments();
    if (value[offset] !== '<') break;
    const end = value.indexOf('>', ++offset);
    if (end === -1) break;
    const uri = value.slice(offset, end).replace(/[ \t]/g, '');
    if (!/^[a-z][a-z\d+.-]*:[^<>]+$/i.test(uri)) break;
    uris.push(uri);
    offset = end + 1;
    skipComments();
    if (value[offset++] !== ',') break;
  }
  return uris;
}

export async function renderMessage(mime: string, mailbox: string, contextualRecipient?: string) {
  const raw = Buffer.from(mime, 'base64');
  if (!raw.length || raw.length > 2 * 1024 * 1024) return null;
  const message = await PostalMime.parse(raw, { maxNestingDepth: 12, maxHeadersSize: 64 * 1024 });
  const header = (name: string) => unique(message.headers.filter(item => item.key === name).map(item => item.value));
  const listHeader = header('list-unsubscribe');
  const list = /^(.*?)<([A-Za-z0-9][A-Za-z0-9._-]{0,250}\.[A-Za-z0-9][A-Za-z0-9.-]{0,250})>\s*$/
    .exec(header('list-id')?.trim() ?? '');
  const listId = list?.[2].length && list[2].length <= 253 ? list[2].toLowerCase() : undefined;
  const listName = listId && list ? clean(list[1].replace(/[^\x20-\x7e]/g, ' ')).slice(0, 180) : undefined;
  // RFC 2369 encloses each URI in angle brackets. Commas inside URIs are data.
  const headerLinks = [...(listHeader ?? '').matchAll(/<([^<>]+)>/g)].map(match => match[1]!);
  // Some senders omit brackets. Split off a new URI only when another scheme
  // follows the comma, so commas embedded in tokens stay intact.
  if (listHeader && !/[<>]/.test(listHeader)) headerLinks.push(...listHeader.split(/,[ \t]*(?=[a-z][a-z0-9+.-]*:)/i).map(link => link.trim()));
  const headerWeb = [...new Set(headerLinks.map(link => httpsTarget(link)?.href).filter((link): link is string => Boolean(link)))];
  const mail = unique([...new Set(headerLinks.filter(link => /^mailto:/i.test(link)))]);
  const htmlLinks: string[] = [];
  const groupLinks = new Set<string>();
  const broaderLinks = new Set<string>();
  const textLinks: string[] = [];
  let tree: Tree.Document | undefined;
  if (message.html && message.html.length <= 256 * 1024) {
    tree = parse(message.html);
    for (const link of visible(tree).filter(isElement)) {
      if (link.tagName !== 'a') continue;
      const href = httpsTarget(attr(link, 'href') ?? '');
      if (!href) continue;
      const text = label(link);
      if (unsubscribeLabel.test(text)) htmlLinks.push(href.href);
      if (groupUnsubscribeLabel.test(text)) groupLinks.add(href.href);
      if (broaderLinkLabel.test(text)) broaderLinks.add(href.href);
    }
  }
  if (message.text && message.text.length <= 256 * 1024) {
    for (const match of message.text.matchAll(/^[ \t]*(?:unsubscribe|opt[ -]?out)[ \t]*:?[ \t]*(?:\([ \t]*(https:\/\/[^<>\s)]+)[ \t]*\)|<(https:\/\/[^<>\s]+)>|(https:\/\/[^<>\s]+))[ \t]*\r?$/gim)) {
      const href = httpsTarget((match[1] ?? match[2] ?? match[3])!);
      if (href) textLinks.push(href.href);
    }
    if (!message.html) {
      for (const match of message.text.matchAll(/^[ \t]*(?:[-|][ \t]*)?(unsubscribe from this list|unsubscribe from all (?:emails?|mail)|manage email preferences)[ \t]*:?[ \t]*(?:\([ \t]*(https:\/\/[^<>\s)]+)[ \t]*\)|<(https:\/\/[^<>\s]+)>|(https:\/\/[^<>\s]+))[ \t]*\r?$/gim)) {
        const href = httpsTarget((match[2] ?? match[3] ?? match[4])!);
        if (href) (groupUnsubscribeLabel.test(match[1]!) ? groupLinks : broaderLinks).add(href.href);
      }
    }
  }
  const deliveryHeaders = message.headers.filter(item => item.key === 'delivered-to');
  const delivered = unique(deliveryHeaders)?.value;
  const primary = mailbox.toLowerCase();
  const to = message.to?.flatMap(entry => 'address' in entry ? [entry.address] : entry.group.map(member => member.address)) ?? [];
  const recipient = deliveryHeaders.length
    ? delivered?.trim().toLowerCase() === primary ? mailbox : undefined
    : to.some(address => address?.toLowerCase() === primary) ? mailbox : undefined;
  const contextualAlias = mailboxAddress.safeParse(contextualRecipient).data?.toLowerCase();
  const ownsAlias = contextualAlias && to.length === 1 && to[0]?.toLowerCase() === contextualAlias &&
    (!deliveryHeaders.length || delivered?.trim().toLowerCase() === contextualAlias);
  const countHeader = (key: string) => message.headers.filter(item => item.key.replace(/^[ \t]+|[ \t]+$/g, '') === key).length;
  const postCount = countHeader('list-unsubscribe-post');
  const strictUris = listUris(listHeader ?? '');
  const httpUris = strictUris.filter(link => /^https?:/i.test(link));
  const httpUri = unique(httpUris);
  const oneClickUrl = postCount === 1 && countHeader('list-unsubscribe') === 1 && httpUri &&
    header('list-unsubscribe-post') === 'List-Unsubscribe=One-Click' ? httpsTarget(httpUri)?.href : undefined;
  const signedHeaders = new Map<string, string>();
  for (const key of new Set([...managedKeys, ...identityKeys])) {
    const value = header(key);
    if (value !== undefined) signedHeaders.set(key, value);
  }
  // HTML and text are alternate presentations of the same message. Tracking
  // providers may wrap the same footer in different URLs in each rendition.
  const footerLinks = [...new Set(htmlLinks.length ? htmlLinks : textLinks)];
  const footer = unique(footerLinks);
  const groupLink = unique([...groupLinks].filter(link => !broaderLinks.has(link)));
  const listWeb = oneClickUrl ?? unique(headerWeb);
  const fromHeader = header('from');
  const mailboxFrom = fromHeader && countHeader('from') === 1 ? unique(addressParser(fromHeader)) : undefined;
  const from = mailboxAddress.safeParse(mailboxFrom && 'address' in mailboxFrom ? mailboxFrom.address : undefined).data;
  const fromHost = from ? httpsTarget(`https://${from.split('@')[1]}`)?.hostname : undefined;
  function readContext(): ContextEvidence {
    if (!tree) return { status: message.html ? 'html_limit' : 'html_missing' };
    if (!recipient && !ownsAlias) return { status: contextualRecipient === 'identity_unavailable'
      ? 'identity_unavailable' : 'recipient_unverified' };
    if (!fromHost) return { status: 'sender_unverified' };
    if (postCount || countHeader('list-unsubscribe')) return { status: 'unsubscribe_header_present' };
    if (footerLinks.length) return { status: 'direct_footer_present' };
    return contextEvidence(tree, broaderLinks, message.subject);
  }
  return { raw, web: listWeb ?? (!headerWeb.length ? footer : undefined),
    fromHost, footer, groupLink, broaderLinks, mail, recipient, oneClick: Boolean(oneClickUrl), malformedOneClick: postCount > 0 && !oneClickUrl, signedHeaders,
    // Malformed one-click metadata may still name one unambiguous page for a manual GET.
    manualListWeb: countHeader('list-unsubscribe') === 1 && httpUri && unique(headerWeb) === httpsTarget(httpUri)?.href
      ? unique(headerWeb) : undefined,
    reviewedMail: countHeader('list-unsubscribe') === 1 && countHeader('list-id') === 1
      ? unique(strictUris.filter(link => /^mailto:/i.test(link))) : undefined,
    listId, listName, listWeb, listWebAmbiguous: !oneClickUrl && headerWeb.length > 1,
    contextEvidence: readContext,
    ambiguous: !oneClickUrl && (headerWeb.length > 1 || (!headerWeb.length && footerLinks.length > 1)) };
}

export const signatureIssues = ['no_dkim_signature', 'insufficient_header_coverage', 'signature_failed',
  'signing_policy_rejected', 'key_not_found', 'ambiguous_key_records', 'verification_unavailable'] as const;
export type SignatureIssue = typeof signatureIssues[number];
type Lookup = (name: string) => Promise<string[][]>;

export function verifyOneClick(raw: Buffer, signal: AbortSignal, lookupTxt?: Lookup, expected?: SignedHeaders) {
  return verifyHeaders(raw, signal, managedKeys, lookupTxt, expected);
}

export async function verifyListIdentity(raw: Buffer, signal: AbortSignal, lookupTxt?: Lookup, expected?: SignedHeaders) {
  const result = await verifyHeaders(raw, signal, identityKeys, lookupTxt, expected);
  if (result === 'verification_unavailable' || result === 'ambiguous_key_records') throw new Error('DKIM verification unavailable');
  return result === 'verified';
}

const transientDnsErrors = new Set(['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED', 'EAI_AGAIN']);
const dnsError = (code: string) => Object.assign(new Error('DKIM key lookup failed'), { code });

async function verifyHeaders(raw: Buffer, signal: AbortSignal, required: readonly string[], lookupTxt?: Lookup,
  expected?: SignedHeaders): Promise<'verified' | SignatureIssue> {
  const resolver = new Resolver({ timeout: 2400, tries: 1 });
  const abort = () => resolver.cancel();
  signal.addEventListener('abort', abort, { once: true });
  let queries = 0;
  async function lookup(name: string) {
    signal.throwIfAborted();
    if (++queries > 12) throw dnsError('EDKIMQUERYLIMIT');
    return lookupTxt ? lookupTxt(name) : resolver.resolveTxt(name);
  }
  try {
    signal.throwIfAborted();
    const results = await dkimVerify(raw, { strict: true, resolver: async (name, rrtype) => {
      if (rrtype !== 'TXT') throw dnsError('EDKIMQUERYTYPE');
      const records = await lookup(name).catch(error => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code && transientDnsErrors.has(code)) return lookup(name);
        throw error;
      });
      // One record may contain several strings. With several records, accepting
      // the first would make authorization depend on DNS answer order.
      if (records.length > 1) throw dnsError('EAMBIGUOUSDKIMKEY');
      if (!records.length) throw dnsError('ENODATA');
      return records;
    } });
    signal.throwIfAborted();
    const signatures = results.results.filter(signature => signature.status.result !== 'none');
    if (!signatures.length) return 'no_dkim_signature';
    const covering = signatures.filter(signature => required.every(key => {
      const signed = unique((signature.signingHeaders?.headers ?? []).filter(line => line.slice(0, line.indexOf(':')).toLowerCase() === key));
      if (!signed) return false;
      const value = signed.slice(signed.indexOf(':') + 1).replace(/\r?\n(?=[ \t])/g, '').replace(/^[ \t]+|[ \t]+$/g, '');
      return !expected || expected.get(key) === value;
    }));
    const aligned = covering.filter(signature => signature.status.aligned);
    if (aligned.some(({ status }) => status.result === 'pass' && !status.testing && !status.underSized)) return 'verified';
    if (aligned.some(({ status }) => status.result === 'temperror' && status.comment !== 'DNS failure: EAMBIGUOUSDKIMKEY'))
      return 'verification_unavailable';
    if (aligned.some(({ status }) => status.result === 'temperror')) return 'ambiguous_key_records';
    if (aligned.some(({ status }) => status.comment === 'no key')) return 'key_not_found';
    if (covering.some(({ status }) => status.result === 'pass' || status.result === 'policy')) return 'signing_policy_rejected';
    if (!covering.length && signatures.some(signature => signature.signingHeaders)) return 'insufficient_header_coverage';
    return 'signature_failed';
  } finally { signal.removeEventListener('abort', abort); }
}

export function mailtoRequest(value: string, recipient: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'mailto:' || url.hash || url.host) return null;
    const address = mailboxAddress.safeParse(decodeURIComponent(url.pathname));
    if (!address.success) return null;
    const params = new Map<string, string>();
    for (const [key, content] of url.searchParams) {
      const name = key.toLowerCase();
      if (!['subject', 'body'].includes(name) || params.has(name)) return null;
      params.set(name, content);
    }
    const subject = params.get('subject') ?? 'unsubscribe';
    const body = params.get('body') ?? '';
    if (subject.length > 256 || !/^[\x20-\x7e]*$/.test(subject) ||
      body.length > 2048 || !/^[\x20-\x7e\r\n]*$/.test(body)) return null;
    return { from: recipient, to: address.data, subject, body };
  } catch { return null; }
}

type ReviewedFormOptions = { recipient?: string; listId?: string; initial: URL; chooseList: boolean };

export function inspectPage(html: string, url: URL, recipient?: string, explicitForm = false, reviewed?: ReviewedFormOptions) {
  const tree = parse(html);
  const elements = visible(tree).filter(isElement);
  const allElements = visible(tree, true).filter(isElement);
  const structural = explicitForm ? allElements : elements;
  const forms = structural.filter(el => el.tagName === 'form');
  const websiteOperation = allElements.some(el => {
    if (['input', 'button', 'select', 'textarea'].includes(el.tagName)) return isWebsiteOperation(attr(el, 'name') ?? '');
    if (el.tagName !== 'form') return false;
    const action = httpsTarget(attr(el, 'action') ?? '', url);
    return action && [...action.searchParams.keys()].some(isWebsiteOperation);
  });
  const text = label(tree);
  const blocked = structural.some(el => attr(el, 'type')?.toLowerCase() === 'password' ||
    /(?:recaptcha|hcaptcha|turnstile)/i.test(`${attr(el, 'class') ?? ''} ${attr(el, 'id') ?? ''}`));
  if (blocked) return { kind: 'blocked' } as const;
  const shortConfirmation = elements.some(el => /^(?:p|h1|h2|h3)$/.test(el.tagName) && success.test(label(el)));
  const conflictingConfirmation = /if you (?:have|are)|(?:un)?successfully subscribed|could not|were not|failed|error/i;
  if ((!explicitForm || (!forms.length && !broaderScope.test(text))) &&
      (success.test(text) || (shortConfirmation && !forms.length && !conflictingConfirmation.test(text))))
    return { kind: 'confirmed' } as const;
  const form = unique(forms);
  const method = form ? (attr(form, 'method') ?? 'get').trim().toLowerCase() : '';
  const formAction = form && attr(form, 'action');
  const target = formAction ? httpsTarget(formAction, url) : url;
  const unsupported = (formIssue: 'missing_form' | 'ambiguous_form' | 'broad_scope' | 'unsupported_encoding' |
    'unsafe_action' | 'unsupported_controls' | 'ambiguous_submit' | 'active_content' | 'payload_limit') => {
    // This evidence stays inside the plugin. The caller reduces it to closed
    // categories before returning anything to the agent or saving a receipt.
    const evidence = explicitForm && form ? {
      method, target, fields: new URLSearchParams(visible(form, true).filter(isElement).flatMap(control => {
        const name = attr(control, 'name');
        return name && ['input', 'select', 'button', 'textarea'].includes(control.tagName)
          ? [[name, attr(control, 'value') ?? '']] : [];
      })),
    } : undefined;
    return { kind: 'browser', formIssue, evidence, websiteOperation } as const;
  };
  if (explicitForm ? broaderScope.test(text) : form && /preferences|unsubscribe from all|all (?:lists|emails|subscriptions)/i.test(label(form)))
    return unsupported('broad_scope');
  if (!forms.length) return unsupported('missing_form');
  if (!form || (explicitForm && !elements.includes(form))) return unsupported('ambiguous_form');
  if ((method !== 'post' && method !== 'get') || attr(form, 'enctype') && attr(form, 'enctype') !== 'application/x-www-form-urlencoded')
    return unsupported('unsupported_encoding');
  if (!target || target.origin !== url.origin || structural.some(el => attr(el, 'form') !== undefined) || /<base\b/i.test(html))
    return unsupported('unsafe_action');
  if (/<(?:script|iframe)\b|\sonsubmit\s*=/i.test(html) || (explicitForm && form.attrs.some(item => /^on/.test(item.name))))
    return unsupported('active_content');
  const fields = new URLSearchParams();
  const descendants = visible(form, explicitForm).filter(isElement);
  const controls = descendants.filter(el => ['button', 'input', 'select', 'textarea', 'fieldset'].includes(el.tagName) ||
    (explicitForm && el.tagName === 'object'));
  let submit = false;
  let hiddenWebsiteOperation = false;
  let filled = false;
  let choice: { label: string; position: number } | undefined;
  for (const control of controls) {
    const type = attr(control, 'type')?.toLowerCase() ?? (control.tagName === 'button' ? 'submit' : 'text');
    const name = attr(control, 'name');
    const value = attr(control, 'value') ?? '';
    if (!explicitForm && ['input', 'button'].includes(control.tagName) && type === 'button') continue;
    if (control.attrs.some(item => /^form|^on|^disabled$/.test(item.name))) return unsupported('unsupported_controls');
    if (explicitForm && control.tagName === 'select' && name && listFields.test(normalizeField(name))) {
      const options = visible(control, true).filter(isElement).filter(item => item.tagName === 'option');
      let option = unique(options);
      if (!option && reviewed?.chooseList && !choice) {
        const expected = reviewed.initial.searchParams.getAll(name);
        const matches = options.filter(item => {
          const value = attr(item, 'value');
          return value && (expected.length === 1 && value === expected[0] ||
            expected.length === 0 && normalizeField(name) === 'listid' && value.toLowerCase() === reviewed.listId);
        });
        option = unique(matches);
        if (option) choice = { label: label(option).replace(/[\p{C}]/gu, '').slice(0, 100), position: options.indexOf(option) + 1 };
      }
      if (!option || attr(option, 'value') === undefined ||
          attr(control, 'multiple') !== undefined || option.parentNode !== control ||
          attr(option, 'disabled') !== undefined || !elements.includes(control) || !elements.includes(option))
        return unsupported('unsupported_controls');
      fields.append(name, attr(option, 'value')!);
      continue;
    }
    const buttonLabel = control.tagName === 'button' && websiteOperation ? label(control) : label(control) || value;
    const clearlyUnsubscribes = unsubscribeLabel.test(buttonLabel) || /^confirm unsubscribe$/i.test(buttonLabel) ||
      (!explicitForm && /^confirm$/i.test(buttonLabel) && /\bunsubscribe\b/i.test(text));
    if (['input', 'button'].includes(control.tagName) && type === 'submit') {
      if (!clearlyUnsubscribes || submit || (explicitForm && !elements.includes(control))) return unsupported('ambiguous_submit');
      submit = true;
    }
    else if (explicitForm && control.tagName === 'input' && type === 'email' && name && value &&
        reviewed?.recipient && value.toLowerCase() === reviewed.recipient.toLowerCase() &&
        /^(?:email(?:address)?|recipient)$/.test(normalizeField(name))) {
      fields.append(name, value);
      continue;
    } else if (!explicitForm && control.tagName === 'input' && type === 'email' && name && recipient && !filled && (!value || value.toLowerCase() === recipient.toLowerCase())) {
      fields.append(name, value || recipient);
      filled = true;
      continue;
    } else if (control.tagName !== 'input' || type !== 'hidden') return unsupported('unsupported_controls');
    else if (name === 'List-Unsubscribe' && value === 'One-Click') hiddenWebsiteOperation = true;
    if (name) fields.append(name, value);
  }
  if (!submit) return unsupported('ambiguous_submit');
  if (explicitForm && websiteOperation && controls.some(control => {
    for (let node: Node | null = control; node && isElement(node); node = node.parentNode) {
      if (attr(node, 'inert') !== undefined || (node.tagName === 'details' && attr(node, 'open') === undefined)) return true;
    }
    return false;
  })) return unsupported('ambiguous_submit');
  if (fields.toString().length > 8192) return unsupported('payload_limit');
  return { kind: 'form', method, target, fields, choice, websiteOperation, hiddenWebsiteOperation } as const;
}
