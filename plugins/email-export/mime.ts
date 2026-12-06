import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Splitter, type SplitterChunk } from '@zone-eu/mailsplit';
import libmime from 'libmime';
import { ExportError, MAX_MIME_BYTES } from './errors.ts';

type Node = Extract<SplitterChunk, { type: 'node' }>;
type Part = { node: Node; children: Part[]; encoded: Buffer[] };
type Body = { part: Part; related: Part[] };
type Bodies = { html?: Body; text?: Body };
export const headerNames = ['From', 'To', 'Date', 'Subject', 'Message-ID'] as const;
export type Headers = Record<(typeof headerNames)[number], string>;

export function contentId(value: string) {
  const id = value.trim().replace(/^<([^<>]+)>$/, '$1');
  return /^[^<>\s\p{Cc}]{1,256}$/u.test(id) ? id : undefined;
}

function partId(part: Part) {
  return part.node.headers ? contentId(part.node.headers.getFirst('content-id')) : undefined;
}

function select(part: Part): Bodies {
  const { node, children } = part;
  if (node.disposition === 'attachment' || node.rfc822) return {};
  if (node.multipart === 'related') {
    const { params } = libmime.parseHeaderValue(node.headers ? node.headers.getFirst('content-type') : '', { stripComments: true });
    const start = params.start === undefined ? undefined : contentId(params.start);
    const roots = params.start === undefined ? children.slice(0, 1) : children.filter(child => start !== undefined && partId(child) === start);
    if (roots.length !== 1) throw new ExportError('malformed');
    const bodies = select(roots[0]);
    // Only direct siblings of the selected root are resources. Nested related
    // scopes are searched nearest first. Attachments and other alternatives
    // can neither supply nor shadow a resource in this branch.
    if (bodies.html) bodies.html.related.push(...children.filter(child => child !== roots[0]));
    return bodies;
  }
  if (node.multipart === 'alternative') {
    const choices = children.map(select).reverse();
    return { html: choices.find(body => body.html)?.html, text: choices.find(body => body.text)?.text };
  }
  if (node.multipart) {
    // The first displayable branch of mixed/report/signed is the message body.
    // Later branches often contain files, delivery reports or signatures.
    for (const child of children) {
      const bodies = select(child);
      if (bodies.html || bodies.text) return bodies;
    }
    return {};
  }
  if (node.filename) return {};
  if (node.contentType === 'text/plain') return { text: { part, related: [] } };
  if (node.contentType === 'text/html') return { html: { part, related: [] } };
  return {};
}

async function decode(part: Part, limit: number, signal: AbortSignal) {
  const { encoding } = part.node;
  if (encoding && !['7bit', '8bit', 'binary', 'base64', 'quoted-printable'].includes(encoding))
    throw new ExportError('fidelity_unavailable');
  if (encoding === 'base64') {
    const source = Buffer.concat(part.encoded).toString('latin1').replace(/[\r\n\t ]/g, '');
    const bare = source.replace(/={1,2}$/, '');
    if (/[^A-Za-z0-9+/]/.test(bare) || bare.length % 4 === 1 ||
        (bare !== source && source.length % 4 !== 0)) throw new ExportError('malformed');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  await pipeline(Readable.from(part.encoded), part.node.getDecoder(), async source => {
    for await (const value of source) {
      size += value.length;
      if (size > limit) throw new ExportError('too_large');
      chunks.push(value);
    }
  }, { signal });
  return Buffer.concat(chunks, size);
}

async function decodeBody(body: Body | undefined, signal: AbortSignal) {
  if (!body) return;
  const bytes = await decode(body.part, 768 * 1024, signal);
  const charset = body.part.node.charset;
  try {
    // Accept UTF-8 for unlabeled mail commonly sent as 8-bit MIME. For
    // declared labels, require successful decoding without replacement.
    return new TextDecoder(charset || 'utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
  } catch {
    throw new ExportError('fidelity_unavailable');
  }
}

export async function parseMessage(bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!bytes.length) throw new ExportError('malformed');
  if (bytes.length > MAX_MIME_BYTES) throw new ExportError('too_large');
  if (!/\r?\n\r?\n/.test(bytes.subarray(0, 64 * 1024).toString('latin1'))) throw new ExportError('malformed');
  const parts = new Map<Node, Part>();
  let root: Part | undefined;
  const splitter = new Splitter({ maxHeadSize: 64 * 1024, maxChildNodes: 160, ignoreEmbedded: true });
  // Feed bounded chunks so the splitter cannot queue an entire MIME tree before
  // the consumer can enforce its own depth and cancellation checks.
  function* input() {
    for (let i = 0; i < bytes.length; i += 8192) yield bytes.subarray(i, i + 8192);
  }
  try {
    await pipeline(Readable.from(input()), splitter, async source => {
      for await (const chunk of source as AsyncIterable<SplitterChunk>) {
        signal.throwIfAborted();
        if (chunk.type === 'node') {
          if (chunk.partNr && chunk.partNr.length > 24) throw new ExportError('too_large');
          const part = { node: chunk, children: [], encoded: [] };
          parts.set(chunk, part);
          if (chunk.root) root = part;
          else {
            const parent = chunk.parentNode && parts.get(chunk.parentNode);
            if (!parent) throw new ExportError('malformed');
            parent.children.push(part);
          }
        } else if (chunk.type === 'body') {
          const part = parts.get(chunk.node);
          if (!part) throw new ExportError('malformed');
          part.encoded.push(chunk.value);
        }
      }
    }, { signal });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ExportError) throw error;
    throw new ExportError('malformed');
  }
  if (!root?.node.headers || !root.node.headers.getList().some(line => line.key) ||
      [...parts.values()].some(part => String(part.node.contentType).startsWith('multipart/') && !part.children.length))
    throw new ExportError('malformed');

  const headers = root.node.headers;
  const values = Object.fromEntries(headerNames.map(name => [
    name, headers.getDecoded(name).map(({ value }) => libmime.decodeWords(value)).join(', ').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim(),
  ])) as Headers;
  if (Object.values(values).some(value => value.length > 4096)) throw new ExportError('too_large');
  const bodies = select(root);
  // Decode independently so an unusable HTML alternative can fall back to its
  // original text sibling and a valid HTML view can survive bad fallback text.
  async function readable(body: Body | undefined) {
    try { return { value: await decodeBody(body, signal), failure: undefined }; }
    catch (error) {
      signal.throwIfAborted();
      return { value: undefined, failure: error instanceof ExportError ? error : new ExportError('malformed') };
    }
  }
  const html = await readable(bodies.html);
  const text = await readable(bodies.text);
  if (!html.value?.trim() && !text.value?.trim()) throw html.failure ?? text.failure ?? new ExportError('fidelity_unavailable');

  return {
    headers: values, html: html.value, text: text.value, htmlFailure: html.failure?.status,
    async raster(cid: string): Promise<{ bytes: Buffer; type: 'image/png' | 'image/jpeg' } | undefined> {
      const resources = bodies.html?.related.filter(part => partId(part) === cid) ?? [];
      if (resources.length !== 1) return;
      const [part] = resources;
      const type = part.node.contentType;
      if ((type !== 'image/png' && type !== 'image/jpeg') || part.node.disposition === 'attachment' || part.children.length) return;
      try { return { bytes: await decode(part, 512 * 1024, signal), type }; }
      catch { signal.throwIfAborted(); return; }
    },
  };
}
