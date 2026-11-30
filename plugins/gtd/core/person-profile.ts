import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { imageBytes, pageUrl } from '../person-contract.ts';

type HtmlNode = DefaultTreeAdapterMap['node'];
export type PublicRead = (url: URL, kind: 'html' | 'image', signal: AbortSignal) => Promise<{ url: URL; type: string; bytes: Buffer } | null>;

function publicAddress(address: string) {
  if (isIP(address) === 4) {
    return ipaddr.IPv4.parse(address).range() === 'unicast' && !/^(192\.0\.0\.|192\.88\.99\.|192\.0\.170\.)/.test(address);
  }
  if (isIP(address) !== 6 || address.includes('%')) return false;
  const parsed = ipaddr.IPv6.parse(address);
  return parsed.range() === 'unicast' && (parsed.parts[0]! & 0xe000) === 0x2000;
}

export function publicTarget(value: string, base?: URL) {
  if (value.length > 2048 || /[\x00-\x20\x7f\\]/.test(value)) return null;
  try {
    const url = new URL(value, base);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (isIP(host) ? !publicAddress(host) : !host.includes('.') || host.endsWith('.') ||
          /(?:^|\.)(?:localhost|local|internal|test|invalid|onion)$/.test(host))) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}

export function publicReferences(references: string[]) {
  return [...new Set(references.flatMap(value => {
    const url = publicTarget(value);
    if (!url) return [];
    // A note link can carry a session or sharing token in its query string.
    url.search = '';
    return [url.href];
  }))].slice(0, 4);
}

export const readPublic: PublicRead = async (initial, kind, parentSignal) => {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(5500)]);
  const limit = kind === 'image' ? imageBytes : 256 * 1024;
  let url = initial;
  for (let redirects = 0; redirects <= 2; redirects++) {
    const target = publicTarget(url.href);
    if (!target) throw new Error('blocked');
    signal.throwIfAborted();
    const host = target.hostname.replace(/^\[|\]$/g, '');
    // Pin the validated address on the TLS connection. Never resolve it again
    // at connect time, including after redirects.
    let abort = () => {};
    const addresses = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      }),
    ]).finally(() => signal.removeEventListener('abort', abort));
    signal.throwIfAborted();
    if (!addresses.length || addresses.some(row => !publicAddress(row.address))) throw new Error('blocked');
    const pin = addresses.find(row => row.family === 4) ?? addresses[0]!;
    const response = await new Promise<{ type: string; bytes: Buffer } | { location: string } | null>((resolve, reject) => {
      const req = request(target, {
        signal, agent: false, family: pin.family,
        lookup: (_host, _options, done) => done(null, pin.address, pin.family),
        headers: { Accept: kind === 'html' ? 'text/html, application/xhtml+xml' : 'image/png, image/jpeg, image/webp, image/gif',
          'Accept-Encoding': 'identity' },
      }, res => {
        res.on('error', reject);
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          resolve({ location: res.headers.location }); res.destroy(); return;
        }
        if (status !== 200) { res.destroy(); reject(new Error('response')); return; }
        const type = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        const supported = kind === 'html' ? ['text/html', 'application/xhtml+xml'].includes(type)
          : /^image\/(?:png|jpeg|webp|gif)$/.test(type);
        if (!supported) { resolve(null); res.destroy(); return; }
        if (Number(res.headers['content-length']) > limit) { res.destroy(); reject(new Error('limit')); return; }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) { res.destroy(); reject(new Error('limit')); } else chunks.push(chunk);
        });
        res.on('end', () => resolve({ type, bytes: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    if (!response) return null;
    if (!('location' in response)) return { ...response, url: target };
    const next = publicTarget(response.location, target);
    if (!next) throw new Error('blocked');
    url = next;
  }
  throw new Error('redirect limit');
};

const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export function profileEvidence(html: string, name: string) {
  const person = normalize(name);
  const meta = new Map<string, string>();
  const images: string[] = [];
  const namedImages: string[] = [];
  const excerpts: string[] = [];
  let excerptLength = 0;
  let title = '';
  const text = (node: HtmlNode) => 'value' in node ? node.value : '';
  const nodes: HtmlNode[] = [parse(html)];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node && (!('tagName' in node) || !['script', 'style', 'nav', 'footer', 'template'].includes(node.tagName)))
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]!);
    if ('value' in node && excerptLength < 3600) {
      const excerpt = node.value.trim().replace(/\s+/g, ' ').slice(0, 3600 - excerptLength);
      if (excerpt) { excerpts.push(excerpt); excerptLength += excerpt.length + 1; }
    }
    if (!('tagName' in node)) continue;
    const attr = (key: string) => node.attrs.find(item => item.name === key)?.value ?? '';
    if (node.tagName === 'meta') {
      const key = attr('property') || attr('name');
      if (!meta.has(key)) meta.set(key, attr('content'));
    }
    if (node.tagName === 'title') title ||= node.childNodes.map(text).join('');
    if (node.tagName === 'img' && normalize(attr('alt')) === person) namedImages.push(attr('src'));
    if (node.tagName === 'script' && attr('type') === 'application/ld+json') {
      try {
        const data: unknown = JSON.parse(node.childNodes.map(text).join(''));
        const queue = [data];
        while (queue.length) {
          const row = queue.pop();
          if (Array.isArray(row)) { for (const value of row) queue.push(value); continue; }
          if (!row || typeof row !== 'object') continue;
          const entry = row as Record<string, unknown>;
          if ([entry['@type']].flat().includes('Person') && typeof entry.name === 'string' && normalize(entry.name) === person) {
            for (const value of [entry.image].flat()) {
              const item = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
              const url = typeof value === 'string' ? value : item?.contentUrl ?? item?.url;
              if (typeof url === 'string') images.push(url);
            }
          }
          for (const key of ['@graph', 'mainEntity']) if (entry[key]) queue.push(entry[key]);
        }
      } catch { /* Some pages publish non-JSON scripts under this type. */ }
    }
  }
  const profileTitle = meta.get('og:title') || title;
  const namedPage = normalize(profileTitle).split(/\s+[|–—-]\s+/u).includes(person);
  if (namedPage) {
    images.push(...namedImages);
    if (meta.get('og:type') === 'profile' || normalize(meta.get('og:image:alt') ?? '') === person) images.push(meta.get('og:image') ?? '');
  }
  return { images: [...new Set(images.filter(Boolean))].slice(0, 4),
    title: profileTitle.trim().slice(0, 160),
    description: (meta.get('description') || meta.get('og:description') || '').trim().slice(0, 600),
    excerpt: excerpts.join(' ') };
}

export function safeCitation(value: string) {
  const url = publicTarget(value);
  return url && !url.search && pageUrl.safeParse(value).success ? value : null;
}

// Permit short public affiliations and exclude prose, contacts and identifiers.
export function bioAffiliation(bio: string | undefined) {
  if (!bio) return;
  const text = bio.replace(/\S*(?:@|:\/\/)\S*/g, ' ').replace(/\s+/g, ' ');
  const names = text.matchAll(/(?<!\p{L})(?:[\p{Lu}][\p{L}’'-]+\s+(?:(?:of|the|and|for|&)\s+)?){1,6}(?:Council|University|College|Institute|Foundation|Association|Society|Museum|Gallery|Committee|Commission|Corporation|Group|Company|Lab|Bank|Hospital|Robotics|Studio|Partners|Ltd\.?|Inc\.?)(?!\p{L})/gu);
  for (const match of names) {
    const name = match[0].trim();
    if (name.length <= 120) return name.replace(/^(?:The|At)\s+/, '');
  }
  const namedEmployer = /\b(?:works at|founded|leads|(?:director|partner|professor|researcher|founder|CEO) (?:of|at)) (?:the )?([\p{Lu}][\p{L}’'-]*(?: [\p{Lu}][\p{L}’'-]*){0,5})(?![\p{L}’'-])/u.exec(text)?.[1];
  if (namedEmployer && namedEmployer.length <= 120) return namedEmployer;
}
