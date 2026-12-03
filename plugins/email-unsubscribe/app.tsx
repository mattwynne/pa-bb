import { useState } from 'react';
import { definePluginApp, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { pageReviewPayload, pageReviewRenderer } from './page-review-contract.ts';
import './app.css';

function PageReviewForm({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const review = pageReviewPayload.safeParse(interaction.payload).data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function respond(accept: boolean) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      if (accept) await submit(review?.operation ?? null);
      else await cancel();
    } catch {
      setError(true);
      setBusy(false);
    }
  }

  const confirm = review?.operation === 'confirm';
  return <div className="unsubscribe-page-review">
    {review ? <>
      {confirm ? <p>The page at <strong>{review.destinationHost}</strong> asks you to confirm removal from this mailing list. Do you want BB to confirm?</p> : <>
        <p>{review.from ? <>The email shows <strong>{review.from}</strong> as the sender. </> : <>The email has no single clear sender address. </>}
          {review.couldNotCheck ? 'BB couldn’t check its unsubscribe link. It goes to ' : 'Its unsubscribe link goes to '}
          <strong>{review.destinationHost}</strong>.{review.sharedDomain && <> Both addresses end in <strong>{review.sharedDomain}</strong>.</>}</p>
        <p>Do you recognize this site and want BB to open the page? Opening it may unsubscribe you.</p>
      </>}
    </> : <p role="alert">This unsubscribe review could not be displayed.</p>}
    <div className="unsubscribe-page-actions">
      <button type="button" disabled={busy} onClick={() => void respond(false)}>Skip</button>
      {review && <button type="button" className="unsubscribe-page-primary" disabled={busy}
        onClick={() => void respond(true)}>{confirm ? 'Confirm unsubscribe' : 'Open page'}</button>}
    </div>
    {error && <p role="alert">BB couldn’t submit your choice. Check whether this review is still open before trying again.</p>}
  </div>;
}

export default definePluginApp(app => {
  app.slots.pendingInteraction({ id: pageReviewRenderer, component: PageReviewForm });
});
