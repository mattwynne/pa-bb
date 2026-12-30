import assert from 'node:assert/strict';
import test from 'node:test';
import { absorbTopic } from '../plan-revision.ts';
import { adoptTopicAssociation, assessTopic, chooseAssociation, newTopic, resolveTopic, topicAssociationChanged, topicEvidenceAllowed,
  topicEvidence, withdrawExcludedTopicEvidence, withdrawTopicEvidence } from '../topics.ts';

test('either Mailbox can look up the same Topic evidence across its allowed peers', () => {
  const topic = newTopic('Venue');
  const first = { id: 'M1', url: 'https://app.fastmail.com/mail/Archive/T1.M1?u=1234abcd' };
  const second = { id: 'M2', url: 'https://app.fastmail.com/mail/Archive/T2.M2?u=1234abcd' };
  const member = evidence => ({ revision: 'synthetic', topicIds: [topic.id], evidence: [evidence] });
  const a = { T1: member(first), T2: member(second) };
  const b = { T1: member(first) };
  for (const [own, peer] of [[a, b], [b, a]]) {
    assert.deepEqual(new Set(topicEvidence(topic, own, [peer])), new Set([first, second]));
    const allowed = topicEvidenceAllowed(topic.id, [own, peer, { T2: { ...member(second), topicIds: [], corrected: true } }]);
    assert.deepEqual(new Set(topicEvidence(topic, own, [peer]).filter(allowed)), new Set([first]));
  }
  assert.equal(topic.independent, undefined);
});

test('a peer membership withdrawn by the owner cannot make the remaining evidence independent', () => {
  const topic = newTopic('Venue');
  const newTopicId = 'replacement';
  const old = { id: 'M1', url: 'https://app.fastmail.com/mail/Archive/T1.M1?u=1234abcd' };
  const remaining = { id: 'M2', url: 'https://app.fastmail.com/mail/Archive/T2.M2?u=1234abcd' };
  const member = (evidence, topicIds = [topic.id]) => ({ revision: 'synthetic', topicIds, evidence: [evidence] });
  const local = { T1: { ...member(old, [newTopicId]), corrected: true }, T2: member(remaining) };
  const peer = { T1: member(old) };
  for (const [own, other] of [[local, peer], [peer, local]]) {
    const allowed = topicEvidenceAllowed(topic.id, [own, other]);
    assert.deepEqual(topicEvidence(topic, own, [other]).filter(allowed), [remaining]);
    assert.equal(topic.independent, undefined);
  }
  const replacement = { ...newTopic('Other work'), id: newTopicId };
  assert.deepEqual(topicEvidence(replacement, local, [peer]), [old]);
  assert.equal(replacement.independent, undefined);

  const shared = { T2: { ...member(remaining, [topic.id, newTopicId]), corrected: true } };
  topicEvidence(topic, local, [shared]);
  assert.equal(topic.independent, true);
});

test('unchanged Topic evidence keeps the same persisted representative through repeated rechecks', () => {
  const topic = newTopic('Venue');
  const first = { id: 'M1', url: 'https://app.fastmail.com/mail/Archive/T1.M1', receivedAt: '2026-12-01T12:00:00Z' };
  const last = { id: 'M2', url: 'https://app.fastmail.com/mail/Archive/T1.M2', receivedAt: '2026-12-02T12:00:00Z' };
  const inventory = { revision: 'catalogue', complete: true, linksComplete: true, entries: [], correspondence: [] };
  resolveTopic(topic, [first, last], inventory);
  const before = structuredClone(topic);
  for (const originals of [[first, last], [last, first], [first, last]]) {
    resolveTopic(topic, originals, inventory);
    assert.deepEqual(topic, before);
  }
});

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
