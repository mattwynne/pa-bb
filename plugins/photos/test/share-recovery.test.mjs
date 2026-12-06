import assert from 'node:assert/strict';
import test from 'node:test';
import { canCancelReview, pendingReviewDecision, receiptCheck, uncertainOutcome } from '../use-gallery-share.ts';

const original = {
  gallery: { job: 'original-job', library: 'generated-library', ids: ['second', 'first'],
    destination: 'profile', expectedAccount: 'did:plc:abcdefghijklmnopqrstuvwx', expectedVisibility: 'public',
    title: 'Original caption', words: 'Original description', checkOnly: false },
  destination: { id: 'profile', kind: 'profile', name: 'My public profile', visibility: 'public' },
  handle: 'person.example.test', photos: [{ id: 'second' }, { id: 'first' }],
};

test('Missing-job receipt checks retain immutable input and uncertainty through auth/read failures', () => {
  const before = JSON.stringify(original);
  let uncertain = true; // Marked before replacing the missing publication with a receipt check.
  let check = receiptCheck(original, 'first-read');
  for (const failure of ['auth', 'expectedAccount', 'transport']) {
    uncertain = uncertainOutcome(uncertain, check.gallery.checkOnly, 'failed');
    assert.equal(uncertain, true, failure);
    const previous = check;
    check = receiptCheck(previous, `retry-${failure}`);
    assert.equal(check.gallery.checkOnly, true);
    assert.equal(check.originalJob, original.gallery.job);
    for (const key of ['library', 'ids', 'destination', 'expectedAccount', 'expectedVisibility', 'title', 'words'])
      assert.deepEqual(check.gallery[key], original.gallery[key]);
    assert.equal(check.destination, original.destination);
    assert.equal(check.photos, original.photos);
  }
  assert.equal(JSON.stringify(original), before);
  assert.equal(uncertainOutcome(false, true, 'failed'), true, 'a generic failed read is never not-posted evidence');
  assert.equal(uncertainOutcome(uncertain, true, 'uncertain'), true);
  for (const definitive of ['shared', 'not_sent']) assert.equal(uncertainOutcome(uncertain, true, definitive), false);
});

test('A same-review status read permits cancellation after lost approval without permitting approval retry', () => {
  let decision = 'approval_unknown';
  assert.equal(canCancelReview(decision), false);
  assert.equal(pendingReviewDecision(decision, false), decision, 'another job/token cannot recover this decision');
  decision = pendingReviewDecision(decision, true);
  assert.equal(decision, 'approval_unknown_pending');
  assert.notEqual(decision, null, 'approval remains blocked even if a status read is stale');
  assert.equal(canCancelReview(decision), true);
  // A failed cancellation still leaves publication unconfirmed; polling grants
  // only another explicit one-use cancellation attempt, never a new approval.
  decision = 'cancel_unknown';
  assert.equal(canCancelReview(decision), true);
  assert.equal(pendingReviewDecision(decision, true), 'cancel_unknown');
  assert.notEqual(decision, null);
  for (const accepted of ['approving', 'approved', 'cancelling', 'cancelled']) {
    assert.equal(pendingReviewDecision(accepted, true), accepted);
    assert.equal(canCancelReview(accepted), false);
  }
});
