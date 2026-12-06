import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { rpcContract } from './contract.ts';
import type { Rpc } from './journal-images.ts';
import type { Selection } from './journal-grid.tsx';
import type { Destination } from './destination.ts';
import { decideGalleryReview, pollGallery, shareGallery } from './share.ts';

export type Review = Extract<z.infer<typeof rpcContract.galleryProgress.output>, { state: 'review' }>;
export type GalleryDraft = {
  gallery: z.infer<typeof rpcContract.shareGallery.input> & { expectedAccount: string };
  destination: Destination; handle: string; photos: Selection[];
  originalJob?: string;
};
type Decision = 'approving' | 'cancelling' | 'approved' | 'cancelled' | 'approval_unknown' | 'cancel_unknown' | null;

export function reviewAccess(draft: GalleryDraft, review: Review) {
  return { job: draft.gallery.job, review: review.review, expectedAccount: draft.gallery.expectedAccount,
    library: draft.gallery.library, ids: draft.gallery.ids };
}

/** The composer owns one immutable draft/job until the server reports its outcome. */
export function useGalleryShare(rpc: Rpc, onShared: (destination: Destination, url: string | null) => void) {
  const [pending, setPending] = useState<GalleryDraft>();
  const current = useRef<GalleryDraft | undefined>(undefined);
  const [last, setLast] = useState<GalleryDraft>();
  const [review, setReview] = useState<Review>();
  const [decision, setDecision] = useState<Decision>(null);
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState('');
  const [note, setNote] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [missing, setMissing] = useState(false);
  const [prepareAgain, setPrepareAgain] = useState(false);
  const [pollAttempt, setPollAttempt] = useState(0);
  const started = useRef<string | undefined>(undefined);
  const operation = useRef<string | undefined>(undefined);
  const reviewRef = useRef(review);
  const decisionRef = useRef(decision);
  const onSharedRef = useRef(onShared);
  reviewRef.current = review; decisionRef.current = decision; onSharedRef.current = onShared;

  useEffect(() => {
    if (!pending) return;
    const draft = pending;
    const controller = new AbortController();
    let hadReview = Boolean(reviewRef.current);
    const update = (value: z.infer<typeof rpcContract.galleryProgress.output>) => {
      if (controller.signal.aborted) return;
      setCheckingStatus(false);
      if (value.state === 'review') {
        hadReview = true;
        setReview(old => old?.review === value.review ? old : value);
        setSending(false);
      } else {
        setReview(undefined);
        setSending(true);
        setProgress(value.state === 'preparing' ? `Preparing photo ${value.current} of ${value.total}…`
          : value.state === 'uploading' ? `Uploading photo ${value.current} of ${value.total}…`
            : value.state === 'posting' ? 'Posting the gallery…' : 'Checking the destination…');
      }
    };
    void (async () => {
      let result;
      if (started.current !== draft.gallery.job) {
        started.current = draft.gallery.job;
        result = await shareGallery(rpc, draft.gallery, update, controller.signal);
        if (result.state === 'review') {
          update(result);
          result = await pollGallery(rpc, draft.gallery.job, update, controller.signal, { watchReview: true });
        }
      } else result = await pollGallery(rpc, draft.gallery.job, update, controller.signal, { watchReview: true });
      if (controller.signal.aborted || current.current?.gallery.job !== draft.gallery.job) return;
      if (result.state === 'review') return;
      setSending(false);
      setCheckingStatus(false);
      if (result.state === 'unreachable') {
        setMissing('missing' in result && result.missing === true);
        setDisconnected(true); setNote(result.message);
        return; // Keep the same draft, review and job for a read-only status check.
      }
      current.current = undefined;
      setPending(undefined); setReview(undefined); setDecision(null); setDisconnected(false); setMissing(false);
      if (operation.current === draft.gallery.job) operation.current = undefined;
      if (result.state === 'shared') { setLast(undefined); onSharedRef.current(draft.destination, result.url); }
      else if (result.state === 'not_sent') {
        setUncertain(false); setLast(undefined);
        setNote('BB found no posting attempt for this gallery. You can share it again.');
      } else {
        setNote(result.message); setLast(draft);
        setUncertain(old => old || result.state === 'uncertain');
        setPrepareAgain(hadReview && result.state === 'failed');
      }
    })().catch(() => {
      if (!controller.signal.aborted) {
        setSending(false); setDisconnected(true); setCheckingStatus(false); setMissing(false);
        setNote('BB couldn’t read this share’s status. Check its status before trying to share again.');
      }
    });
    return () => controller.abort();
  }, [rpc, pending?.gallery.job, pollAttempt]);

  useEffect(() => () => {
    // Navigation before approval can discard a review; after approval, receipt
    // reconciliation owns the publication. Never cancel/retry that publication.
    const draft = current.current, held = reviewRef.current, decided = decisionRef.current;
    if (draft && held && (decided === null || decided === 'cancel_unknown'))
      void rpc.call('galleryReview', { ...reviewAccess(draft, held), action: 'cancel' }).catch(() => {});
  }, [rpc]);

  return {
    pending, last, review, decision, sending, progress, note, setNote, uncertain, disconnected, checkingStatus, prepareAgain,
    start(draft: GalleryDraft) {
      if (current.current) return;
      current.current = draft;
      setPending(draft); setNote(''); setDisconnected(false); setMissing(false); setPrepareAgain(false); setDecision(null);
      setSending(true); setProgress(draft.gallery.checkOnly ? 'Checking the share…' : 'Checking the destination…');
    },
    check() {
      const draft = current.current;
      if (missing && draft) {
        // Only five explicit missing-job replies select this recovery. The user
        // requests a receipt check; checkOnly cannot upload or publish anything.
        const check = { ...draft, originalJob: draft.originalJob ?? draft.gallery.job,
          gallery: { ...draft.gallery, job: crypto.randomUUID(), checkOnly: true } };
        current.current = check; setPending(check); setReview(undefined); setDecision(null);
        setSending(true); setProgress('Checking the saved share receipt…'); setMissing(false);
      } else { setCheckingStatus(true); setPollAttempt(value => value + 1); }
      setDisconnected(false); setNote('');
    },
    async decide(action: 'approve' | 'cancel') {
      const draft = current.current, held = reviewRef.current;
      if (!draft || !held || operation.current) return;
      operation.current = draft.gallery.job;
      setDecision(action === 'approve' ? 'approving' : 'cancelling'); setNote('');
      try {
        const result = await decideGalleryReview(rpc, { ...reviewAccess(draft, held), action }, AbortSignal.timeout(10_000));
        if (current.current?.gallery.job !== draft.gallery.job) return;
        if (result.ok) setDecision(action === 'approve' ? 'approved' : 'cancelled');
        else {
          setDecision(null);
          setNote(action === 'cancel' ? `BB couldn’t confirm cancellation. ${result.error}` : result.error);
        }
      } catch {
        if (current.current?.gallery.job === draft.gallery.job) {
          setDecision(action === 'approve' ? 'approval_unknown' : 'cancel_unknown');
          setNote(action === 'approve'
            ? 'BB couldn’t confirm approval. Check this share’s status before taking another action.'
            : 'BB couldn’t confirm cancellation. Check the status or try cancelling this same review again.');
        }
      } finally { if (operation.current === draft.gallery.job) operation.current = undefined; }
    },
  };
}
