import assert from 'node:assert/strict';
import test from 'node:test';
import { absorbTopic } from '../plan-revision.ts';
import { adoptTopicAssociation, assessTopic, chooseAssociation, newTopic, topicAssociationChanged, topicEvidenceAllowed,
  withdrawExcludedTopicEvidence, withdrawTopicEvidence } from '../topics.ts';

test('a finding-only change travels to peers with their own title and sticky independence', () => {
  const before = newTopic('Venue Renovation');
  const next = { ...before, finding: { state: 'uncaptured', evidenceIds: ['M1'] } };
  const peer = { ...before, title: 'Venue renovation details', independent: true };
  assert.equal(topicAssociationChanged(before, next), true);
  assert.equal(adoptTopicAssociation(peer, next), true);
  assert.deepEqual(peer.finding, next.finding);
  assert.equal(peer.revision, before.revision);
  assert.equal(peer.title, 'Venue renovation details');
  assert.equal(peer.independent, true);
});

test('withdrawal removes cited evidence and respects both forms of owner decision', () => {
  const topic = { ...newTopic('Venue renovation'),
    finding: { state: 'uncaptured', evidenceIds: ['M1'] },
    lookupEvidence: [{ id: 'M2' }, { id: 'M1' }, { id: 'M3' }] };
  const withdrawn = structuredClone(topic);
  withdrawTopicEvidence(withdrawn, new Set(['M1']));
  assert.equal(withdrawn.finding, undefined);
  assert.deepEqual(withdrawn.lookupEvidence.map(row => row.id), ['M2', 'M3']);
  assert.notEqual(withdrawn.revision, topic.revision);
  for (const choice of [{ kind: 'project', source: 'synthetic', id: 'venue', title: 'Venue renovation' }, undefined]) {
    const peer = structuredClone(topic);
    chooseAssociation(peer, choice);
    const decided = structuredClone(peer);
    withdrawTopicEvidence(peer, new Set(['M1']));
    assert.equal(adoptTopicAssociation(peer, withdrawn), false);
    assert.deepEqual(peer, decided);
    const adopted = structuredClone(withdrawn);
    assert.equal(adoptTopicAssociation(adopted, peer), true);
    assert.equal(adopted.associationState, choice ? 'owner' : 'removed');
    withdrawTopicEvidence(adopted, new Set(['M2']));
    assert.deepEqual(adopted.lookupEvidence, topic.lookupEvidence);
  }
});

test('a finding keeps verified Conversation identity after its bounded original is gone', () => {
  const topic = newTopic('Venue');
  const newer = { id: 'Mnew', url: 'https://app.fastmail.com/mail/Archive/Tannex.Mnew?u=1' };
  const inventory = { revision: 'verified', complete: true, entries: [], correspondence: [] };
  assessTopic(topic, { state: 'uncaptured', inventoryRevision: 'verified', evidenceIds: [newer.id] },
    'verified', [newer], inventory);
  const legacy = { ...topic, finding: { state: 'uncaptured', evidenceIds: ['Mold'] } };
  const allowed = topicEvidenceAllowed(topic.id, [{ Tannex: { corrected: true, topicIds: [], evidence: [{ id: 'Mold' }] } }]);
  for (const saved of [topic, legacy]) {
    const stored = JSON.parse(JSON.stringify(saved));
    withdrawExcludedTopicEvidence(stored, allowed);
    assert.equal(stored.finding, undefined);
  }
  assert.equal(allowed({ id: newer.id, url: newer.url.replace('Mnew', 'Mother') }), true);
});

test('peer handoff leaves a corrected Topic membership authoritative', () => {
  const topic = newTopic('Venue');
  const reassigned = newTopic('Annex');
  const owner = { conversationId: 'Tvenue', emailIds: ['Mvenue'], topicId: topic.id, status: 'applying' };
  const source = { conversationId: 'Tannex', emailIds: ['Mnew'], topicId: topic.id };
  const corrected = { revision: 'corrected', corrected: true, topicIds: [reassigned.id], evidence: [] };
  const ownerSession = { id: 'owner', mailbox: { mailboxId: 'screener' },
    topics: { topics: [topic, reassigned], memberships: { Tannex: corrected } } };
  const peerSession = { id: 'peer', mailbox: { mailboxId: 'inbox' },
    topics: { topics: [topic], memberships: { Tannex: { topicIds: [topic.id], evidence: [] } } } };
  absorbTopic(ownerSession, owner, peerSession, source);
  assert.deepEqual(ownerSession.topics.memberships.Tannex, corrected);
  assert.deepEqual(owner.pendingTopicMembers[0].emailIds, ['Mnew']);
});
