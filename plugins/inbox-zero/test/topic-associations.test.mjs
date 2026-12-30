import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { decisionDeck, deckVersion } from '../deck.ts';
import { newTopic } from '../topics.ts';
import { harness, scope } from './folder-fixture.mjs';

const project = { kind: 'project', source: 'synthetic', id: 'venue', title: 'Venue renovation' };
const verified = { revision: 'synthetic', complete: true, linksComplete: true,
  entries: [project], correspondence: [] };

function mailbox(t, topics) {
  const h = harness(undefined, { inventoryRows: [] });
  h.store.save({ revision: 1, session: { version: deckVersion, id: 'mailbox', mailbox: scope,
    folder: 'Screener', projectId: 'personal', inbox: false, conversations: [],
    discovery: { before: new Date().toISOString(), total: 0, slots: [] },
    nextDiscoveryAt: Date.now() + 3_600_000,
    cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 },
    topics: { topics, memberships: {}, related: [] } } });
  let peerReads = 0;
  const deck = decisionDeck(h.store, h.ports, { accountPeers() { peerReads++; return []; } });
  t.after(async () => { await deck.dispose(); await h.deck.dispose(); });
  return { deck, ports: h.ports, store: h.store, peerReads: () => peerReads,
    topics: () => h.store.read().session.topics.topics, async poll() { await deck.wake(); await setImmediate(); } };
}

test('saved Topic polling rotates 32 per minute and shares one peer read per batch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const topics = Array.from({ length: 34 }, (_, index) => newTopic('Venue ' + index));
  const f = mailbox(t, topics);
  const calls = [];
  // The port can become available after the deck was created.
  f.ports.inventory = async hints => {
    calls.push(hints);
    return verified;
  };
  await f.poll();
  assert.deepEqual(calls, [{ titles: topics.slice(0, 32).map(row => row.title), indexLinks: true, review: undefined }]);
  assert.equal(f.peerReads(), 1);
  assert.equal(f.topics()[32].associationState, 'unresolved');
  t.mock.timers.tick(59_999);
  await f.poll();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await f.poll();
  assert.deepEqual(calls[1].titles, [...topics.slice(32), ...topics.slice(0, 30)].map(row => row.title));
  assert.equal(f.peerReads(), 2);
  assert.equal(f.topics()[33].associationState, 'no_clear_match');
});

test('a poll keeps saved choices while an index fills and respects revisions and finding-only edits in flight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const linked = () => ({ ...newTopic('Venue'), associationState: 'automatic', association: project });
  const f = mailbox(t, [linked(), linked(), linked()]);
  f.ports.inventory = async () => ({ ...verified, linksComplete: false });
  const initial = f.store.read();
  await f.poll();
  assert.deepEqual(f.store.read(), initial);
  assert.equal(f.peerReads(), 0);

  t.mock.timers.tick(60_000);
  const lookup = Promise.withResolvers();
  f.ports.inventory = () => lookup.promise;
  await f.poll();
  const state = f.store.read();
  const [removed, changed, untouched] = state.session.topics.topics;
  await f.deck.changeAssociation({ sessionId: 'mailbox', topicId: removed.id, revision: removed.revision, target: null });
  const withRemoval = f.store.read();
  const finding = { state: 'uncaptured', evidenceIds: ['M1'] };
  withRemoval.session.topics.topics[1].finding = finding;
  f.store.save(withRemoval);
  lookup.resolve({ ...verified, linksComplete: false, linksUnavailable: true });
  await f.poll();
  const [actualRemoved, actualChanged, actualUntouched] = f.topics();
  assert.deepEqual(actualRemoved, withRemoval.session.topics.topics[0]);
  assert.deepEqual(actualChanged, { ...changed, finding });
  assert.notEqual(actualUntouched.revision, untouched.revision);
  assert.equal(actualUntouched.associationState, 'unavailable');
  assert.equal(f.peerReads(), 1);
});
