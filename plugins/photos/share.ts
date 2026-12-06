import type { Rpc } from './journal-images.ts';
import type { rpcContract } from './contract.ts';
import type { z } from 'zod';

// Grain limits, enforced in the compose sheet.
export const GALLERY_LIMIT = 20;
export const TITLE_LIMIT = 100;
export const WORDS_LIMIT = 1000;
export const byteLength = (value: string) => new TextEncoder().encode(value).length;
/** Trim text to at most `limit` UTF-8 bytes without splitting a character. */
export function clampBytes(value: string, limit: number) {
  if (byteLength(value) <= limit) return value;
  let result = '';
  for (const character of value) {
    if (byteLength(result + character) > limit) break;
    result += character;
  }
  return result;
}

type Gallery = z.infer<typeof rpcContract.shareGallery.input>;
type Progress = z.infer<typeof rpcContract.galleryProgress.output>;

// Client waits are bounded even when the connection disappears without a reply.
// A timed-out mutation is checked by its existing job, never started again.
async function reply<T>(work: Promise<T>, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout>;
  let abort = () => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Photos response timed out')), 10_000);
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([work, deadline]); }
  finally { clearTimeout(timer!); signal.removeEventListener('abort', abort); }
}

export function readGalleryReviewImage(rpc: Rpc, input: z.infer<typeof rpcContract.galleryReviewImage.input>, signal: AbortSignal) {
  signal.throwIfAborted();
  return reply(rpc.call('galleryReviewImage', input), signal);
}
export function decideGalleryReview(rpc: Rpc, input: z.infer<typeof rpcContract.galleryReview.input>, signal: AbortSignal) {
  signal.throwIfAborted();
  return reply(rpc.call('galleryReview', input), signal);
}

/** Poll the existing job, including while its exact prepared images await review. */
export async function pollGallery(rpc: Rpc, job: string, progress: (value: Progress) => void, signal: AbortSignal,
  { watchReview = false } = {}) {
  const began = Date.now();
  let missing = 0;
  for (let misses = 0; ; ) {
    signal.throwIfAborted();
    if (Date.now() - began > 12 * 60_000) return { state: 'unreachable' as const,
      message: 'BB is still waiting for this share’s outcome. Check this same share’s status before sharing again.' };
    let result: Progress | undefined;
    try { result = await reply(rpc.call('galleryProgress', { job }), signal); }
    catch { /* Try reading the same operation again. */ }
    signal.throwIfAborted();
    if (!result || result.state === 'missing') {
      missing = result?.state === 'missing' ? missing + 1 : 0;
      if (++misses === 5) return { state: 'unreachable' as const,
        missing: missing === 5,
        message: 'BB lost contact with the share. Check its status before sharing this gallery again.' };
    } else {
      misses = 0; missing = 0;
      if (result.state === 'shared' || result.state === 'failed' || result.state === 'uncertain' || result.state === 'not_sent' ||
        (result.state === 'review' && !watchReview)) return result;
      progress(result);
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 1000);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
}

export async function shareGallery(rpc: Rpc, gallery: Gallery, progress: (value: Progress) => void, signal: AbortSignal) {
  signal.throwIfAborted();
  // A lost start response is recovered with this same job ID, never a new start.
  try {
    const started = await reply(rpc.call('shareGallery', gallery), signal);
    if (!started.ok) return { state: 'failed' as const, message: started.error };
  } catch { signal.throwIfAborted(); }
  return pollGallery(rpc, gallery.job, progress, signal);
}
