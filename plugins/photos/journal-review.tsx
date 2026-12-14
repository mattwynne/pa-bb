import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert } from './components/ui/alert.js';
import { Button } from './components/ui/button.js';
import type { z } from 'zod';
import type { rpcContract } from './contract.ts';
import type { Rpc } from './journal-images.ts';
import { readGalleryReviewImage } from './share.ts';
import type { Review } from './use-gallery-share.ts';

type Access = Omit<z.infer<typeof rpcContract.galleryReviewImage.input>, 'photo'>;

function PreparedPhoto({ rpc, access, photo, total, disabled, onReady }: {
  rpc: Rpc; access: Access; photo: number; total: number; disabled: boolean;
  onReady(photo: number, ready: boolean): void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let active = true, objectUrl: string | undefined;
    const controller = new AbortController();
    setUrl(undefined); setFailed(false); setLoaded(false); onReady(photo, false);
    void readGalleryReviewImage(rpc, { ...access, photo }, controller.signal).then(result => {
      if (!active) return;
      if (!result.ok) throw new Error('Prepared image unavailable');
      const bytes = Uint8Array.from(atob(result.jpeg), character => character.charCodeAt(0));
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      setUrl(objectUrl);
    }).catch(() => { if (active) { setFailed(true); onReady(photo, false); } });
    return () => { active = false; controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [rpc, access, photo, attempt, onReady]);
  return <figure className="pa-journal__review-photo">
    <figcaption>Photo {photo} of {total}</figcaption>
    {url && !failed && <img src={url} alt={`Prepared photo ${photo} of ${total}`} decoding="async"
      onLoad={event => {
        if (event.currentTarget.naturalWidth > 0) { setLoaded(true); onReady(photo, true); }
      }}
      onError={() => { setFailed(true); setLoaded(false); onReady(photo, false); }} />}
    {failed ? <Alert variant="destructive" className="pa-journal__read-notice">
      <span>Couldn’t load photo {photo} for review.</span>
      <Button type="button" variant="ghost" disabled={disabled} onClick={() => setAttempt(value => value + 1)}>
        Retry photo {photo}
      </Button>
    </Alert> : !loaded && <Alert role="status">Loading prepared photo {photo}…</Alert>}
  </figure>;
}

export function PreparedReview({ rpc, access, review, total, disabled, decisionPending, onReady }: {
  rpc: Rpc; access: Access; review: Review; total: number; disabled: boolean;
  decisionPending: boolean;
  onReady(token: string, ready: boolean): void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [loaded, setLoaded] = useState<Set<number>>(() => new Set());
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); heading.current?.scrollIntoView({ block: 'start' }); }, []);
  const ready = useCallback((photo: number, present: boolean) => {
    setLoaded(current => {
      if (current.has(photo) === present) return current;
      const next = new Set(current);
      if (present) next.add(photo); else next.delete(photo);
      return next;
    });
  }, []);
  useEffect(() => { onReady(review.review, loaded.size === review.photos.length); }, [loaded, review.review, review.photos.length, onReady]);
  return <section className="pa-journal__review" aria-labelledby="pa-journal-review-heading">
    <h3 ref={heading} id="pa-journal-review-heading" tabIndex={-1} onKeyDown={event => {
      if (event.key !== 'Tab' || event.shiftKey) return;
      // The draft fields and destination are locked. With no image retry
      // buttons, the next controls precede this reading focus in the header.
      const section = event.currentTarget.closest('section');
      const next = section?.querySelector<HTMLButtonElement>('button:not(:disabled)')
        ?? event.currentTarget.closest('dialog')?.querySelector<HTMLButtonElement>('button:not(:disabled)');
      if (next) { event.preventDefault(); next.focus(); }
    }}>Review these images</h3>
    <p>{review.message}</p>
    <p className="pa-journal__destination-detail">{decisionPending
      ? 'These are the prepared JPEGs for this share. Its outcome is not yet confirmed.'
      : 'These are the JPEGs that will be shared. Nothing has been uploaded.'}</p>
    {review.photos.map(item => <PreparedPhoto key={item.photo} rpc={rpc} access={access} photo={item.photo}
      total={total} disabled={disabled} onReady={ready} />)}
    <p className="pa-journal__destination-detail" role="status">
      {loaded.size === review.photos.length ? 'Every image is loaded. Review them before sharing.'
        : `${loaded.size} of ${review.photos.length} review images loaded.`}
    </p>
  </section>;
}
