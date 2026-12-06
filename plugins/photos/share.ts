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

export async function shareGallery(rpc: Rpc, gallery: Gallery, progress: (value: Progress) => void, signal: AbortSignal) {
  // If the start response is lost, try to recover this same job by ID.
  try {
    const started = await rpc.call('shareGallery', gallery);
    if (!started.ok) return { state: 'failed' as const, message: started.error };
  } catch { signal.throwIfAborted(); }
  for (let misses = 0; ; ) {
    signal.throwIfAborted();
    let result: Progress | undefined;
    try { result = await rpc.call('galleryProgress', { job: gallery.job }); }
    catch { /* Try reading the same operation again. */ }
    signal.throwIfAborted();
    if (!result || result.state === 'missing') {
      if (++misses === 5) return { state: 'uncertain' as const,
        message: 'BB lost contact with the share. Check its status before sharing this gallery again.' };
    } else {
      misses = 0;
      if (result.state === 'shared' || result.state === 'failed' || result.state === 'uncertain' || result.state === 'not_sent' || result.state === 'review') return result;
      progress(result);
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}
