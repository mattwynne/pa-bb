import { useState } from 'react';
import { definePluginApp, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { listChoiceApproval, pageReviewApproval, pageReviewPayload, pageReviewRenderer, recoveryApproval, redirectApproval } from './page-review-contract.ts';
import { Alert } from './components/ui/alert.js';
import { Button } from './components/ui/button.js';
import './app.css';

function PageReviewForm({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const review = pageReviewPayload.safeParse(interaction.payload).data;
  const recovery = review?.step?.kind === 'recovery' ? review.step : undefined;
  const choice = review?.step?.kind === 'list_choice' ? review.step : undefined;
  const redirect = review?.step?.kind === 'redirect' ? review.step : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function respond(accept: boolean) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      if (accept && review) await submit(redirect ? redirectApproval : choice ? listChoiceApproval : recovery ? recoveryApproval : pageReviewApproval);
      else await cancel();
    } catch {
      setError(true);
      setBusy(false);
    }
  }

  return <div className="unsubscribe-page-review">
    {review ? <>
      {redirect ? <p>The approved site sent BB to a different website. Allow BB to visit the new site and unsubscribe from this list if it can?</p>
        : recovery ? <p>BB visited this website and stopped before sending the form.
        {recovery.legacy ? ' The older record can’t tell whether BB skipped one-click or the website rejected it.' : ''}
        {' '}The previous visit may have changed your subscription. Do you want BB to visit again and unsubscribe from this list if it can?</p>
        : choice ? <p>The site asks you to choose a list. BB matched this email to option {choice.position}
          {choice.label ? <> <strong>“{choice.label}”</strong></> : null}. Unsubscribe from that list?</p>
        : <p>{review.relationship === 'different' ? 'This email’s unsubscribe link goes to a different website.'
          : 'BB couldn’t verify this email’s unsubscribe link.'} Do you want BB to use it to unsubscribe you?</p>}
      {redirect ? <dl className="unsubscribe-page-sites">
        <div><dt>Previously approved site</dt><dd>{redirect.sourceHost}</dd></div>
        <div><dt>New unsubscribe site</dt><dd>{review.destinationHost}</dd></div>
      </dl> : <>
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
      </>}
    </> : <Alert variant="destructive">This unsubscribe review could not be displayed.</Alert>}
    <div className="unsubscribe-page-actions">
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void respond(false)}>Skip</Button>
      {review && <Button type="button" size="sm" className="h-auto min-h-8 max-w-full whitespace-normal text-center" disabled={busy}
        onClick={() => void respond(true)}>{redirect ? 'Continue and unsubscribe'
          : choice ? 'Unsubscribe from this list' : recovery ? 'Visit again and unsubscribe' : 'Unsubscribe'}</Button>}
    </div>
    {error && <Alert variant="destructive">BB couldn’t submit your choice. Check whether this review is still open before trying again.</Alert>}
  </div>;
}

export default definePluginApp(app => {
  app.slots.pendingInteraction({ id: pageReviewRenderer, component: PageReviewForm });
});
