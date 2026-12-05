import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { z } from 'zod';

export const bodyFetchLimit = 128 * 1024;
export const evidenceTextLimit = 12_000;
export const bodyPartLimit = 500;
export const bodyUnavailable = z.enum(['no_visible_html', 'incomplete_html', 'body_fetch_limit', 'text_limit', 'body_parts_limit', 'no_readable_body']);

// The count is checked in bodyText so an unusually long body reports a reason instead of being dropped.
export const bodyParts = z.array(z.object({ partId: z.string().min(1).max(128), type: z.string().max(255) })).max(10_000);
export const bodyValues = z.record(z.string().min(1).max(128), z.unknown());
const bodyValue = z.object({ value: z.string().max(bodyFetchLimit), isTruncated: z.boolean(), isEncodingProblem: z.boolean() });

const hiddenTags = new Set(['head', 'script', 'style', 'template', 'noscript', 'iframe', 'object', 'svg', 'canvas', 'select', 'title']);
const lineTags = new Set(['address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section',
  'table', 'td', 'th', 'tr', 'ul']);

function visibleText(html: string) {
  // parse5 has no resource loader or script runtime. Only text nodes are emitted.
  const pending: (Tree.Node | null)[] = [parse(html)];
  const output: string[] = [];
  while (pending.length) {
    const node = pending.pop();
    if (node === null) { output.push('\n'); continue; }
    if (!node) continue;
    if ('value' in node && node.nodeName === '#text') output.push(node.value.replace(/[\t\r\n\f ]+/g, ' '));
    if ('tagName' in node) {
      if (hiddenTags.has(node.tagName) || node.attrs.some(({ name, value }) =>
        name === 'hidden' || name === 'aria-hidden' && value.toLowerCase() === 'true' ||
        name === 'style' && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?|mso-hide\s*:\s*all)\s*(?:!\s*important\s*)?(?:;|$)/i.test(value))) continue;
      if (lineTags.has(node.tagName)) {
        output.push('\n');
        pending.push(null);
      }
    }
    if ('childNodes' in node) for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]);
  }
  return output.join('').replace(/[^\S\n]+/gu, ' ').replace(/ *\n[\s\n]*/gu, '\n').trim();
}

function usable(text: string) { return /[^\s\p{Cc}\p{Cf}\uFFFD]/u.test(text); }

export function bodyText(parts: z.infer<typeof bodyParts> | undefined, values: z.infer<typeof bodyValues>,
  allowHtml: boolean) {
  const text: string[] = [];
  let incomplete = !parts?.length;
  let html = false;
  // Mail clients split text around inline images (Apple Mail signatures, for example). Read every text part.
  if (parts && parts.length > bodyPartLimit) return { text: '', incomplete: true, html, tooManyParts: true };
  for (const { partId, type } of parts ?? []) {
    if (type.startsWith('image/') || type.startsWith('audio/') || type.startsWith('video/')) continue;
    const value = bodyValue.safeParse(values[partId]).data;
    const isHtml = type === 'text/html';
    html ||= isHtml;
    if ((type !== 'text/plain' && !(isHtml && allowHtml)) || !value ||
        value.isEncodingProblem || Buffer.byteLength(value.value) > bodyFetchLimit) {
      incomplete = true;
      continue;
    }
    const content = isHtml ? visibleText(value.value) : value.value;
    if (usable(content)) text.push(content);
    incomplete ||= value.isTruncated;
  }
  const joined = text.join('\n\n');
  return { text: joined, incomplete, html, tooManyParts: false };
}

type BodyText = ReturnType<typeof bodyText>;
export function completeBody(body: BodyText) {
  return !body.incomplete && body.text.length > 0 && body.text.length <= evidenceTextLimit;
}

export function htmlExcerpt(body: BodyText) {
  if (!body.html || !body.text) return;
  const text = body.text.slice(0, evidenceTextLimit).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  if (usable(text)) return { text, partial: true as const };
}
