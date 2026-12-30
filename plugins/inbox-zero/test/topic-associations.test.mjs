import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { decisionDeck, deckVersion } from '../deck.ts';
import { DeckChanged } from '../deck-errors.ts';
import { reviewDiagnostics } from '../review-diagnostics.ts';
import { topicInventory } from '../topic-inventory.ts';
import { topicAssociations, trackTopicLookups } from '../topic-associations.ts';
import { newTopic } from '../topics.ts';
import { harness, scope } from './folder-fixture.mjs';

const project = { kind: 'project', source: 'synthetic', id: 'venue', title: 'Venue renovation' };
const verified = { revision: 'synthetic', complete: true, linksComplete: true,
  entries: [project], correspondence: [] };

for (const recheckPeer of [false, true]) {
  test('a no-op recheck supersedes an older poll ' + (recheckPeer ? 'across Mailboxes' : 'in the same Mailbox'), async () => {
    const first = { ...project, id: 'first' };
    const second = { ...project, id: 'second', title: 'Venue follow-up' };
    const other = { ...project, id: 'other', title: 'Different Topic' };
    const original = { id: 'Mvenue', url: 'https://app.fastmail.com/mail/Archive/Tvenue.Mvenue?u=1234abcd' };
    const another = { id: 'Mother', url: 'https://app.fastmail.com/mail/Archive/Tother.Mother?u=1234abcd' };
    const keys = new Set([original.url.replace('.Mvenue', ''), another.url.replace('.Mother', '')]);
    const snapshot = { revision: 'catalogue', complete: true, linksComplete: false, entries: [first, second, other], correspondenceKeys: keys,
      correspondence: [
        { project: first, urls: [original.url.replace('.Mvenue', '')] },
        { project: second, urls: [original.url.replace('.Mvenue', '')] },
        { project: other, urls: [another.url.replace('.Mother', '')] },
      ] };
    const shared = newTopic('Venue');
    const unrelated = newTopic('Other');
    const metadata = { accountId: 'synthetic', topics: [shared], originalsFor: topic => [topic.id === shared.id ? original : another] };
    const tracking = trackTopicLookups();
    const pending = Promise.withResolvers();
    const lifetime = new AbortController().signal;
    const box = () => topicAssociations({ read: () => metadata, edit: (_sessionId, change) => change(metadata) }, {
      inventory: ({ review }) => review ? Promise.resolve(snapshot) : pending.promise, diagnose: assert.fail,
    }, lifetime, tracking);
    const a = box();
    const b = box();
    const input = () => ({ sessionId: recheckPeer ? 'peer' : 'first', topicId: shared.id, revision: shared.revision });
    await a.recheckAssociation(input());
    assert.equal(shared.associationState, 'ambiguous');
    const revision = shared.revision;
    metadata.topics.push(unrelated);
    const poll = a.checkInventory('first');
    await (recheckPeer ? b : a).recheckAssociation(input());
    assert.equal(shared.revision, revision, 'the newer verification was a visible no-op');
    pending.resolve({ ...snapshot, correspondence: snapshot.correspondence.slice(1) });
    await poll;
    assert.equal(shared.revision, revision);
    assert.equal(shared.associationState, 'ambiguous');
    assert.equal(unrelated.association?.id, other.id);
  });
}

test('owner choices and independent Topics can use a catalogue-only scoped snapshot during GTD churn', async () => {
  const topic = { ...newTopic('Shared work'), independent: true };
  const metadata = { accountId: 'synthetic', topics: [topic], originalsFor: () => [] };
  const lifetime = new AbortController().signal;
  const inventory = topicInventory({ sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    assert.equal(method, 'readTopicEvidence');
    assert.deepEqual(input.keys, []);
    return outputSchema.parse({ source: project.source,
      projects: [{ id: project.id, title: project.title, status: 'active', areaIds: [] }], areas: [], filings: [] });
  } } } }, lifetime, assert.fail);
  const association = topicAssociations({ read: () => metadata, edit: (_id, change) => change(metadata) },
    { inventory, diagnose: assert.fail }, lifetime);
  const input = { sessionId: 'synthetic', topicId: topic.id, revision: topic.revision };
  assert.deepEqual(await association.associationOptions(input), { choices: [project], shortlist: [], unavailable: false });
  await association.changeAssociation({ ...input, target: project });
  assert.deepEqual(topic.association, project);
  assert.equal(topic.associationState, 'owner');
});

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

test('saved Topic polling rotates 32 per minute and batches peer evidence before lookup and save', async t => {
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
  assert.deepEqual(calls, [{ titles: topics.slice(0, 32).map(row => row.title), indexLinks: true, review: undefined, keys: [] }]);
  assert.equal(f.peerReads(), 2);
  assert.equal(f.topics()[32].associationState, 'unresolved');
  t.mock.timers.tick(59_999);
  await f.poll();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await f.poll();
  assert.deepEqual(calls[1].titles, [...topics.slice(32), ...topics.slice(0, 30)].map(row => row.title));
  assert.equal(f.peerReads(), 4);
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
  assert.equal(f.peerReads(), 1);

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
  assert.equal(f.peerReads(), 3);
});

test('verified catalogue changes reach saved Topics even when GTD revisions keep the index cold', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const projects = Array.from({ length: 176 }, (_, index) => ({ id: 'P' + index, title: 'Project ' + index }));
  const [kept, deleted, renamed] = projects.slice(-3);
  const topics = [kept, deleted, renamed].map(entry =>
    ({ ...newTopic('Supporting work'), associationState: 'automatic', association: { ...project, ...entry } }));
  const f = mailbox(t, topics);
  let revision = 1;
  let reads = 0;
  f.ports.inventory = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    if (method === 'readTopicEvidence') throw { status: 404, body: { ok: false, error: { code: 'unknown_method' } } };
    if (method === 'inventoryRevision') return 'b588cf30-6bbe-4da1-b20e-3785b7191a67:' + revision;
    if (method === 'browseInventory') {
      const rows = revision === 1 ? projects : projects.filter(row => row !== deleted)
        .map(row => row === renamed ? { ...row, title: 'New Project name' } : row);
      return outputSchema.parse({ projects: { projects: rows, source: { id: project.source }, complete: true },
        areas: { areas: [], source: { id: project.source }, complete: true } });
    }
    reads++;
    return { active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } };
  } } } }, new AbortController().signal, assert.fail);
  for (; revision <= 4; revision++) {
    await f.poll();
    assert.equal(reads, revision * 8);
    t.mock.timers.tick(60_000);
  }
  const [stillKept, nowDeleted, nowRenamed] = f.topics();
  assert.deepEqual(stillKept, topics[0]);
  assert.equal(nowDeleted.association, undefined);
  assert.notEqual(nowDeleted.revision, topics[1].revision);
  assert.deepEqual(nowRenamed.association, { ...topics[2].association, title: 'New Project name' });
  assert.equal(f.peerReads(), 5);
});

for (const operation of ['changeAssociation', 'recheckAssociation']) {
  test(operation + ' refuses to report a save when shutdown interrupts its lookup', async t => {
    const topic = newTopic('Venue');
    const f = mailbox(t, [topic]);
    const lookup = Promise.withResolvers();
    const started = Promise.withResolvers();
    f.ports.inventory = () => { started.resolve(); return lookup.promise; };
    const input = { sessionId: 'mailbox', topicId: topic.id, revision: topic.revision };
    const pending = f.deck[operation](operation === 'changeAssociation' ? { ...input, target: project } : input);
    const refused = assert.rejects(pending, /Inbox Zero is reloading/);
    await Promise.race([started.promise, pending]);
    await f.deck.dispose();
    lookup.resolve(verified);
    await refused;
    assert.deepEqual(f.topics(), [topic]);
  });
}

test('background Topic save conflicts have a local diagnostic without account content', async t => {
  const topic = newTopic('Venue');
  const f = mailbox(t, [topic]);
  const diagnostics = [];
  f.ports.diagnose = reviewDiagnostics(message => diagnostics.push(message));
  f.ports.inventory = async () => verified;
  const save = f.store.save;
  f.store.save = (state, topicsOnly) => {
    if (topicsOnly) throw new DeckChanged('synthetic private email', { cause: 'synthetic credential' });
    save(state);
  };
  await f.poll();
  assert.deepEqual(diagnostics, ['Inbox Zero stage=topic_metadata_save reason=conflict']);
  assert.deepEqual(f.topics(), [topic]);
});
