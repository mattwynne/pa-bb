import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { galleryReviewState, rpcContract } from './contract.ts';
import type { Rendition } from './gallery-pipeline.ts';
import type { GrainSession } from './grain-oauth.ts';
import { failure, PhotosError } from './errors.ts';
import { GALLERY_LIMIT } from './share.ts';

export type ReviewState = z.infer<typeof galleryReviewState>;
type Selection = z.infer<typeof rpcContract.galleryReview.input>;
type ImageRequest = z.infer<typeof rpcContract.galleryReviewImage.input>;
type Input = z.infer<typeof rpcContract.shareGallery.input>;

/** One volatile review, owned by the single active share. No originals or disk cache. */
export function galleryReview(lookup: () => Promise<GrainSession>, { ttlMs = 300_000, now = Date.now } = {}) {
  type Pending = {
    input: { job: string; library: string; ids: string[] }; endpoint: string; actor: string;
    state: ReviewState; images: Map<number, Rendition>; inspected: Set<number>;
    finish(error?: PhotosError): void;
  };
  let pending: Pending | undefined;

  async function checked(input: Omit<Selection, 'action'>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const current = pending;
    if (!current || input.job !== current.input.job || input.review !== current.state.review ||
      input.expectedAccount !== current.actor || input.library !== current.input.library ||
      JSON.stringify(input.ids) !== JSON.stringify(current.input.ids)) throw new PhotosError('review_invalid');
    if (now() >= Date.parse(current.state.expiresAt)) {
      current.finish(new PhotosError('review_expired'));
      throw new PhotosError('review_expired');
    }
    let session: GrainSession;
    try { session = await lookup(); }
    catch { current.finish(new PhotosError('grain_sign_in')); throw new PhotosError('grain_sign_in'); }
    signal?.throwIfAborted();
    if (session.endpoint !== current.endpoint || session.account.did !== current.actor) {
      current.finish(new PhotosError('grain_sign_in'));
      throw new PhotosError('grain_sign_in');
    }
    if (pending !== current) throw new PhotosError('review_invalid');
    if (now() >= Date.parse(current.state.expiresAt)) {
      current.finish(new PhotosError('review_expired'));
      throw new PhotosError('review_expired');
    }
    return current;
  }

  return {
    wait(input: Input, session: GrainSession, photos: Rendition[], signal: AbortSignal,
      present: (state: ReviewState) => void): Promise<void> {
      signal.throwIfAborted();
      if (pending) throw new PhotosError('busy');
      if (photos.length !== input.ids.length || photos.length > GALLERY_LIMIT || photos.some(photo => photo.bytes.length > 1_000_000))
        throw new PhotosError('photo_prepare');
      const images = new Map(photos.flatMap((image, i) => image.source === 'original' ? [[i + 1, image] as const] : []));
      if (!images.size) throw new PhotosError('review_invalid');
      const state: ReviewState = {
        state: 'review', job: input.job, review: randomUUID(), expiresAt: new Date(now() + ttlMs).toISOString(),
        message: 'Review the prepared original images before sharing. They may differ from your edits or crops.',
        photos: [...images].map(([photo, image]) => ({ photo, width: image.width, height: image.height })),
      };
      return new Promise<void>((resolve, reject) => {
        const abort = () => current.finish(failure(signal.reason, 'cancelled'));
        const timer = setTimeout(() => current.finish(new PhotosError('review_expired')), ttlMs);
        timer.unref();
        const current: Pending = {
          input: { job: input.job, library: input.library, ids: [...input.ids] }, endpoint: session.endpoint, actor: session.account.did,
          state, images, inspected: new Set(),
          finish(error) {
            if (pending !== current) return;
            pending = undefined;
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            images.clear();
            current.inspected.clear();
            if (error) reject(error); else resolve();
          },
        };
        pending = current;
        signal.addEventListener('abort', abort, { once: true });
        try { present(state); }
        catch (error) { current.finish(failure(error, 'review_invalid')); }
      });
    },
    async image(input: ImageRequest, signal?: AbortSignal) {
      const current = await checked(input, signal);
      const image = current.images.get(input.photo);
      if (!image) throw new PhotosError('review_invalid');
      current.inspected.add(input.photo);
      return image;
    },
    async decide(input: Selection, signal?: AbortSignal) {
      const current = await checked(input, signal);
      if (input.action === 'cancel') { current.finish(new PhotosError('review_cancelled')); return; }
      if (current.inspected.size !== current.images.size) throw new PhotosError('review_unseen');
      current.finish();
    },
    dispose() { pending?.finish(new PhotosError('cancelled')); },
  };
}
