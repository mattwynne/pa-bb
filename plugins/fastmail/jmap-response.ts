export const CORE = 'urn:ietf:params:jmap:core';
export const MAIL = 'urn:ietf:params:jmap:mail';
export const SUBMISSION = 'urn:ietf:params:jmap:submission';
export const SESSION_URL = 'https://api.fastmail.com/jmap/session';
export const API_HOST = /^(?:[a-z0-9-]+\.)?api\.fastmail\.com$/;

export function jmapApiUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x20]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && API_HOST.test(url.hostname) && !url.username && !url.password &&
        !url.port && !url.hash && !url.search && url.pathname.startsWith('/jmap/')) return url.href;
  } catch { /* Unsupported endpoint. */ }
}

export function singleMethodResponse(responses: unknown) {
  if (Array.isArray(responses) && responses.length === 1 && Array.isArray(responses[0]) &&
      responses[0].length === 3) return responses[0];
}

export async function readBoundedBody(reader: ReadableStreamDefaultReader<Uint8Array>,
  capacity: number | Buffer, signal?: AbortSignal): Promise<Buffer | null> {
  const limit = typeof capacity === 'number' ? capacity : capacity.length;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (Buffer.isBuffer(capacity)) signal?.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (value.byteLength > limit - size) {
        if (!signal) await reader.cancel();
        return null;
      }
      if (Buffer.isBuffer(capacity)) capacity.set(value, size);
      else chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (signal) cancel();
    reader.releaseLock();
  }
  return Buffer.isBuffer(capacity) ? capacity.subarray(0, size) : Buffer.concat(chunks, size);
}
