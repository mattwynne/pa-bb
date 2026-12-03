import { strict as assert } from 'node:assert';
import test from 'node:test';
import { reviewService } from '../review.ts';
import { fixture, accountId, folder, bulletin, correction, consentForm, target } from '../features/support/fixture.mjs';

const scope = { accountId, mailboxId: folder, order: 'oldest' };
const decision = review => review.view().decisions.find(item => item.summary === consentForm.summary);
const approve = (review, item = decision(review)) =>
  review.approve({ id: item.id, revision: item.revision, target, action: item.action ?? 'Write a revised action' });
const start = async review => { await review.start(scope); await review.untilIdle(); };

test('a changed conversation and split cannot approve a second capture while the original attempt is unresolved', async () => {
  const f = fixture();
  const review = f.restart();
  try {
    await start(review);
    f.options.captureResponseLost = true;
    await approve(review);
    const [interrupted] = review.view().recovery;
    f.options.version = 'd'.repeat(64);
    await start(review);
    const reopened = decision(review);
    assert.equal(reopened.state, 'open');
    assert.equal(reopened.outcome, 'uncertain');
    await assert.rejects(approve(review, reopened), /awaiting verification/);
    await review.split({ id: reopened.id, revision: reopened.revision, items: [
      { summary: 'Return the form', sourceIds: [bulletin.id], action: 'Return the form' },
      { summary: 'Confirm the correction', sourceIds: [correction.id], action: 'Confirm the correction' },
    ] });
    const children = review.view().decisions.filter(item => /Return the form|Confirm the correction/.test(item.summary));
    assert.equal(children.length, 2);
    for (const item of children) {
      assert.equal(item.recoveryBlocked, true);
      await assert.rejects(approve(review, item), /awaiting verification/);
    }
    assert.equal(f.captureDispatches, 1);
    assert.deepEqual(f.archives, []);
    assert.deepEqual(review.view().recovery, [interrupted]);
    f.options.restarted = true;
    await review.recheck();
    assert.deepEqual(review.view().recovery, []);
    assert.ok(review.view().decisions.filter(item => children.some(child => child.id === item.id)).every(item => item.state === 'open'));
    assert.deepEqual(f.archives, []);
  } finally { await review.close(); }
});

for (const stage of ['capture', 'archive']) {
  test('a crash before entering the ' + stage + ' dispatch resumes the queued intent once', async () => {
    const f = fixture();
    let review = reviewService({
      read: f.store.read,
      save(data) {
        const capturePending = Object.values(data.captures).some(item => item.status === 'pending');
        const archivePending = Object.values(data.sources).some(entries =>
          Object.values(entries).some(entry => entry.archive?.status === 'pending'));
        if (stage === 'capture' ? capturePending : archivePending) throw new Error('synthetic stop before dispatch');
        f.store.save(data);
      },
    }, f.ports);
    try {
      await start(review);
      await assert.rejects(approve(review), /synthetic stop before dispatch/);
      assert.equal(f.captureDispatches, stage === 'capture' ? 0 : 1);
      assert.equal(f.archiveDispatches, 0);
      await review.close();
      review = f.restart();
      await review.recover();
      await review.recheck();
      assert.equal(f.captureDispatches, 1);
      assert.equal(f.archiveDispatches, 1);
      assert.deepEqual(f.archives, [correction.id]);
    } finally { await review.close(); }
  });
}

test('a crash after recording dispatch leaves an archive uncertain even when no request went out', async () => {
  const f = fixture();
  let review = reviewService({
    read: f.store.read,
    save(data) {
      f.store.save(data);
      if (Object.values(data.sources).some(entries => Object.values(entries).some(entry => entry.archive?.status === 'pending')))
        throw new Error('synthetic stop after recording dispatch');
    },
  }, f.ports);
  try {
    await start(review);
    await assert.rejects(approve(review), /synthetic stop after recording dispatch/);
    assert.equal(f.archiveDispatches, 0);
    await review.close();
    review = f.restart();
    await review.recover();
    const [{ operationId }] = review.view().recovery;
    const current = await review.inspectRecovery(operationId);
    await review.closeRecovery({ operationId, evidence: current.evidence });
    await review.recheck();
    assert.equal(f.archiveDispatches, 0);
    assert.equal(review.view().mail.find(mail => mail.emailId === correction.id).archive, 'retained');
  } finally { await review.close(); }
});

test('a previously archived email moved back to its original folder remains ambiguous and can be left there', async () => {
  const f = fixture();
  const review = f.restart();
  try {
    await start(review);
    f.options.archiveResponseLost = true;
    await approve(review);
    f.mail.set(correction.id, [folder, 'Schools']);
    await review.recheck();
    const [{ operationId, kind }] = review.view().recovery;
    assert.equal(kind, 'archive');
    const prior = await review.inspectRecovery(operationId);
    assert.deepEqual(prior.currentMailboxIds, [folder, 'Schools']);
    f.mail.set(correction.id, [folder, 'Schools', 'Other']);
    await assert.rejects(review.closeRecovery({ operationId, evidence: prior.evidence }), /evidence changed/);
    const current = await review.inspectRecovery(operationId);
    await review.closeRecovery({ operationId, evidence: current.evidence });
    await review.recheck();
    assert.equal(f.archiveDispatches, 1);
    assert.deepEqual(f.mail.get(correction.id), [folder, 'Schools', 'Other']);
    assert.equal(review.view().mail.find(mail => mail.emailId === correction.id).archive, 'retained');
    assert.deepEqual(review.view().recovery, []);
  } finally { await review.close(); }
});

test('a user can close a capture with a missing receipt and absent action, without replay or auto-archive', async () => {
  const f = fixture();
  const review = f.restart();
  try {
    await start(review);
    f.options.captureResponseLost = true;
    await approve(review);
    f.options.actionRemoved = true;
    const [{ operationId }] = review.view().recovery;
    const prior = await review.inspectRecovery(operationId);
    assert.equal(prior.observed, 'action_absent');
    f.options.noteVersion = 'e'.repeat(64);
    await assert.rejects(review.closeRecovery({ operationId, evidence: prior.evidence }), /evidence changed/);
    const current = await review.inspectRecovery(operationId);
    await review.closeRecovery({ operationId, evidence: current.evidence });
    assert.equal(f.captureDispatches, 1);
    assert.equal(decision(review).state, 'open');
    assert.equal(decision(review).outcome, 'retained');
    assert.deepEqual(review.view().recovery, []);
    f.options.captureResponseLost = false;
    await approve(review);
    assert.equal(f.captureDispatches, 2);
    assert.equal(decision(review).outcome, 'confirmed');
    assert.deepEqual(f.archives, []);
  } finally { await review.close(); }
});
