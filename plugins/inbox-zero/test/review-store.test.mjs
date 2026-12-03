import { strict as assert } from 'node:assert';
import test from 'node:test';
import { accountId, folder, consentForm, action, correction, target, fixture } from '../features/support/fixture.mjs';

test('SQLite keeps the reviewed revision and confirms effects after the service reopens', async () => {
  const f = fixture({ durable: true });
  try {
    let review = f.restart();
    f.options.archiveResponseLost = true;
    await review.start({ accountId, mailboxId: folder, order: 'newest' });
    await review.untilIdle();
    assert.equal(review.view().mail[0].emailId, correction.id);
    const { id, revision } = review.view().decisions.find(item => item.summary === consentForm.summary);
    await review.approve({ id, revision, target, action });
    assert.equal(f.captureDispatches, 1);
    await review.close();
    review = f.restart();
    await review.recover();
    assert.equal(review.view().mail[0].archive, 'confirmed');
    assert.equal(review.view().decisions.find(item => item.id === id).outcome, 'confirmed');
    assert.equal(f.archiveDispatches, 1);
    assert.equal(f.captureDispatches, 1);
    await review.close();
  } finally { f.close(); }
});
