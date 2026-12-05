import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

const maxPageBytes = 256 * 1024;
export const maxHttpsTargetLength = 8192;

export class WebFailure extends Error {
  constructor(readonly reason: 'address_blocked' | 'transport' | 'response_limit', readonly sent: boolean) {
    super(reason);
  }
}

export function httpsTarget(value: string, base?: URL) {
  if (!value || value.length > maxHttpsTargetLength || /[\u0000-\u0020\x7f\\]/.test(value)) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(hostname) ? !isPublicAddress(hostname) :
      !hostname.includes('.') || hostname.endsWith('.') || /(?:^|\.)(?:localhost|local|internal|test|invalid|onion)$/.test(hostname)) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}

export function isPublicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) {
    const ipv4 = ipaddr.IPv4.parse(address);
    return ipv4.range() === 'unicast' && !['192.0.0.', '192.88.99.', '192.0.170.'].some(prefix => address.startsWith(prefix));
  }
  if (family !== 6 || address.includes('%')) return false;
  const ipv6 = ipaddr.IPv6.parse(address);
  return ipv6.range() === 'unicast' && (ipv6.parts[0]! & 0xe000) === 0x2000;
}

export const isRedirect = (status: number) => [301, 302, 303, 307, 308].includes(status);

export function sameOriginRedirect(location: string | undefined, current: URL) {
  const next = location && httpsTarget(location, current);
  return next && next.origin === current.origin ? next : null;
}

export type WebResponse = { status: number; html: string; location?: string; htmlDocument?: boolean };
export type WebRequest = (url: URL, signal: AbortSignal, body?: URLSearchParams) => Promise<WebResponse>;

type HttpsRequest = (url: URL, options: RequestOptions, respond: (response: IncomingMessage) => void) => {
  on(event: 'error', listener: () => void): void;
  end(body?: string): void;
};

export function createWebRequest(send: HttpsRequest = request, resolveAddress = resolvePublic): WebRequest {
  return (url, signal, body) => requestPage(url, signal, body, send, resolveAddress);
}

export const webRequest = createWebRequest();

async function requestPage(url: URL, signal: AbortSignal, body: URLSearchParams | undefined,
  send: HttpsRequest, resolveAddress: typeof resolvePublic): Promise<WebResponse> {
  const target = httpsTarget(url.href);
  if (!target) throw new WebFailure('address_blocked', false);
  signal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const pin = await resolveAddress(target.hostname.replace(/^\[|\]$/g, ''), signal);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const encoded = body?.toString();
    const req = send(target, {
      method: body ? 'POST' : 'GET', signal, agent: false, family: pin.family,
      lookup: (_host, _options, done) => done(null, pin.address, pin.family),
      headers: {
        Accept: 'text/html, application/xhtml+xml, text/plain', 'Accept-Encoding': 'identity',
        ...(encoded === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(encoded) }),
      },
    }, response => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      const type = response.headers['content-type'] ?? '';
      const htmlDocument = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(type);
      const readBody = status >= 200 && status < 300 && (htmlDocument || /^text\/plain(?:;|$)/i.test(type));
      if (!readBody) {
        response.destroy();
        resolve({ status, html: '', location });
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on('error', () => reject(new WebFailure('transport', true)));
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxPageBytes) {
          reject(new WebFailure('response_limit', true));
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on('end', () => resolve({ status, html: Buffer.concat(chunks).toString('utf8'), location, ...(htmlDocument ? { htmlDocument } : {}) }));
    });
    req.on('error', () => reject(new WebFailure('transport', true)));
    req.end(encoded);
  });
}

async function resolvePublic(hostname: string, signal: AbortSignal) {
  let abort = () => {};
  try {
    signal.throwIfAborted();
    const addresses = await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        abort = () => reject(new WebFailure('transport', false));
        signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
    if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new WebFailure('address_blocked', false);
    return addresses.find(item => item.family === 4) ?? addresses[0]!;
  } catch (error) {
    if (error instanceof WebFailure) throw error;
    throw new WebFailure('transport', false);
  } finally { signal.removeEventListener('abort', abort); }
}
