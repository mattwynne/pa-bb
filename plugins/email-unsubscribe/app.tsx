import { useState } from 'react';
import { definePluginApp, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { pageReviewApproval, pageReviewPayload, pageReviewRenderer } from './page-review-contract.ts';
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
      if (accept) await submit(pageReviewApproval);
      else await cancel();
    } catch {
      setError(true);
      setBusy(false);
    }
  }

  return <div className="unsubscribe-page-review">
    {review ? <>
      <p>{review.relationship === 'different' ? 'This email’s unsubscribe link goes to a different website.'
        : 'BB couldn’t verify this email’s unsubscribe link.'} Do you want BB to use it to unsubscribe you?</p>
      {(review.senderSite || review.destinationSite) && <dl className="unsubscribe-page-sites">
        {review.senderSite && review.senderSite !== review.destinationSite && <div><dt>Sender’s site</dt><dd>{review.senderSite}</dd></div>}
        {review.destinationSite && <div><dt>Unsubscribe site</dt><dd>{review.destinationSite}</dd></div>}
      </dl>}
      <details>
        <summary>Website details</summary>
        <dl className="unsubscribe-page-sites">
          <div><dt>Sender’s website address</dt><dd>{review.senderHost ?? 'Unavailable'}</dd></div>
          <div><dt>Unsubscribe website address</dt><dd>{review.destinationHost}</dd></div>
        </dl>
      </details>
    </> : <p role="alert">This unsubscribe review could not be displayed.</p>}
    <div className="unsubscribe-page-actions">
      <button type="button" disabled={busy} onClick={() => void respond(false)}>Skip</button>
      {review && <button type="button" className="unsubscribe-page-primary" disabled={busy}
        onClick={() => void respond(true)}>Unsubscribe</button>}
    </div>
    {error && <p role="alert">BB couldn’t submit your choice. Check whether this review is still open before trying again.</p>}
  </div>;
}

export default definePluginApp(app => {
  app.slots.pendingInteraction({ id: pageReviewRenderer, component: PageReviewForm });
});
