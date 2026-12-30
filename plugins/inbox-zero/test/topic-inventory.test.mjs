import assert from 'node:assert/strict';
import test from 'node:test';
import { topicInventory } from '../topic-inventory.ts';
import { topicAssociations } from '../topic-associations.ts';
import { assessTopic, conversationKey, coversCorrespondence, newTopic, resolveTopic, savedMatches, topicConversations } from '../topics.ts';

const source = { id: 'fictional' };
const projects = Array.from({ length: 176 }, (_, i) => ({ id: `project-${i}`, title: `Fictional project ${i}` }));
const urls = { active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } };
const original = { id: 'M1', subject: 'Venue conference and renewal', receivedAt: '2026-01-01T17:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/T1.M1' };

function scopedCatalogue(listed = projects) {
  return { source: source.id, areas: [], projects: listed.map(row => ({ ...row, status: 'done', areaIds: [] })) };
}

test('Conversation keys preserve the entire account selector and fragment', () => {
  const path = 'https://app.fastmail.com/mail/Archive/T1';
  const suffix = '?u=fictional.owner#part.one';
  assert.equal(conversationKey(path + '.M1' + suffix), path + suffix);
  assert.equal(conversationKey(path + suffix), path + suffix);
  assert.notEqual(conversationKey(path + '.M1' + suffix), conversationKey(path + '.M1?u=fictional#part.one'));
  assert.equal(conversationKey(path + '.M1#part.one?u=fictional'), path + '#part.one?u=fictional');
});

test('176 Projects keep matching the last filing through edits and filing churn before and during every poll', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const catalogue = scopedCatalogue();
  const last = projects.length - 1;
  const other = last - 1;
  const evidence = { ...original, url: original.url + '?u=1234abcd' };
  const key = 'https://app.fastmail.com/mail/Archive/T1?u=1234abcd';
  const filings = new Map([[last, key], [0, key.replace('1234abcd', '5678abcd')]]);
  const requests = [];
  let revision = 0;
  function editUnrelated() {
    revision++;
    for (let id = 1; id <= 12; id++) filings.set(id, `https://app.fastmail.com/mail/Archive/T${id}-${revision}?u=1234abcd`);
  }
  const bb = { sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    requests.push(method);
    if (method === 'inventoryRevision') return 'b588cf30-6bbe-4da1-b20e-3785b7191a67:' + revision;
    if (method === 'browseInventory') return outputSchema.parse({ projects: { projects, source, complete: true },
      areas: { areas: [], source, complete: true } });
    if (method === 'readCorrespondence') {
      editUnrelated();
      const url = filings.get(projects.findIndex(project => project.id === input.id));
      return { ...urls, archived: { links: url ? [{ url }] : [] } };
    }
    assert.equal(method, 'readTopicEvidence');
    assert.deepEqual(input.keys, [key]);
    const matches = [...filings].flatMap(([project, link]) => link === key ? [[0, project]] : []);
    editUnrelated();
    return outputSchema.parse({ ...catalogue, filings: matches });
  } } } };
  const lifetime = new AbortController().signal;
  const topic = newTopic('Venue');
  const metadata = { accountId: 'synthetic', topics: [topic], originalsFor: () => [evidence] };
  const store = { read: () => metadata, edit: (_id, change) => change(metadata) };
  const connect = () => topicAssociations(store, { inventory: topicInventory(bb, lifetime, () => {}), diagnose: assert.fail }, lifetime);
  let associations = connect();
  async function poll(expected, state = 'automatic') {
    editUnrelated();
    await associations.checkInventory('synthetic');
    assert.equal(topic.association?.id, expected, 'find current filings despite continuous unrelated churn');
    assert.equal(topic.associationState, state);
    assert.deepEqual(requests.splice(0), ['readTopicEvidence']);
    assert.equal(associations.inventoryComplete(), false);
    t.mock.timers.tick(60_000);
  }
  for (let minute = 0; minute < 30; minute++) await poll(projects[last].id);
  filings.set(other, key);
  await poll(undefined, 'ambiguous');
  assert.deepEqual(new Set(topic.shortlist.map(row => row.target.id)), new Set([projects[last].id, projects[other].id]));
  filings.delete(last);
  await poll(projects[other].id);
  associations = connect();
  await poll(projects[other].id);
  filings.delete(other);
  await poll(undefined, 'no_clear_match');
});

test('a scoped reply covers its keys only and a late verification samples fresh filings', async () => {
  const sampled = Promise.withResolvers();
  const held = Promise.withResolvers();
  let index = 0;
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    assert.equal(method, 'readTopicEvidence');
    const snapshot = { ...scopedCatalogue(), filings: [[0, index++]] };
    if (index === 1) {
      sampled.resolve();
      await held.promise;
    }
    return outputSchema.parse(snapshot);
  } } } }, new AbortController().signal, assert.fail);
  const keys = [conversationKey(original.url)];
  const hints = { titles: [], indexLinks: true, review: 'verify', keys };
  const early = read(hints);
  await sampled.promise;
  const late = await read(hints);
  held.resolve();
  assert.equal(savedMatches([original], await early)[0].target.id, projects[0].id);
  assert.equal(savedMatches([original], late)[0].target.id, projects[1].id);
  const changed = { ...original, url: original.url.replace('T1', 'T2') };
  assert.equal(coversCorrespondence(late, [changed]), false);
  assert.deepEqual(savedMatches([original, changed], late), []);
  const topic = newTopic('Venue');
  resolveTopic(topic, [original, changed], late);
  assert.equal(topic.associationState, 'unavailable');
});

test('scoped submission revisions follow the matching catalogue and reviewed filings have their own signature', async () => {
  const catalogue = scopedCatalogue(projects.slice(0, 3));
  let filings = [[0, 0]];
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    assert.equal(method, 'readTopicEvidence');
    return outputSchema.parse({ ...catalogue, filings, unrelatedRevision: Math.random() });
  } } } }, new AbortController().signal, assert.fail);
  const hints = { titles: [], indexLinks: true, review: 'prepare', keys: [conversationKey(original.url)] };
  const issued = await read(hints);
  const target = issued.entries[1];
  const review = { id: 'review', originals: [original], saved: savedMatches([original], issued) };
  const match = { state: 'matched', inventoryRevision: issued.revision, target, evidenceIds: [original.id],
    correspondenceReview: review.id, reason: 'The work concerns the second Project.' };
  const topic = newTopic('Venue');
  const unrelatedEdits = await read(hints);
  assessTopic(topic, match, issued.revision, [original], unrelatedEdits, review);
  resolveTopic(topic, [original], unrelatedEdits);
  assert.deepEqual(topic.association, target);
  const changedOriginal = newTopic('Venue');
  assessTopic(changedOriginal, match, issued.revision, [{ ...original, url: original.url.replace('.M1', '.M2') }], unrelatedEdits, review);
  assert.equal(changedOriginal.finding, undefined);
  filings = [[0, 0], [0, 2]];
  const changedFiling = await read(hints);
  assert.equal(changedFiling.revision, issued.revision);
  resolveTopic(topic, [original], changedFiling);
  assert.equal(topic.associationState, 'ambiguous');
  catalogue.projects[2].status = 'active';
  const changedCandidates = await read(hints);
  const freshTopic = newTopic('Venue');
  assert.notEqual(changedCandidates.revision, issued.revision);
  assessTopic(freshTopic, match, issued.revision, [original], changedCandidates, review);
  assert.equal(freshTopic.finding, undefined);
});

test('the Topic limit counts distinct Conversations and a clipped evidence set cannot establish a match after restart', () => {
  const first = { id: 'first', title: 'Venue renovation', kind: 'project', source: source.id };
  const second = { ...first, id: 'second', title: 'Venue operations' };
  const copies = (thread, count) => Array.from({ length: count }, (_, i) => ({
    ...original, id: `M${thread}-${i}`, url: `https://app.fastmail.com/mail/Archive/T${thread}.M${thread}-${i}`,
  }));
  const originals = [...copies(1, 1), ...copies(2, 50), ...copies(3, 50)];
  const topic = newTopic('Venue');
  const inventory = { revision: 'catalogue', complete: true, linksComplete: false, entries: [first, second],
    correspondenceKeys: new Set(topicConversations(topic, originals).map(row => conversationKey(row.url))),
    correspondence: [{ project: first, urls: ['https://app.fastmail.com/mail/Archive/T1'] },
      { project: second, urls: ['https://app.fastmail.com/mail/Archive/T2'] }] };
  resolveTopic(topic, originals, inventory);
  assert.equal(topic.associationState, 'ambiguous');
  const revision = topic.revision;
  resolveTopic(topic, originals, inventory);
  assert.equal(topic.revision, revision);
  assert.equal(topic.lookupEvidence.length, 3);

  const distinct = Array.from({ length: 101 }, (_, i) => copies(i + 1, 1)[0]);
  const clipped = newTopic('Broad Topic');
  const boundedSnapshot = { ...inventory, correspondenceKeys: new Set(distinct.slice(1).map(row => conversationKey(row.url))) };
  const match = { state: 'matched', target: second, inventoryRevision: inventory.revision, evidenceIds: [distinct[0].id] };
  const review = { id: 'review', saved: [], originals: distinct };
  assessTopic(clipped, match, inventory.revision, distinct.slice(0, 1), boundedSnapshot, review, distinct);
  assert.equal(clipped.finding, undefined);
  resolveTopic(clipped, distinct, boundedSnapshot);
  assert.equal(clipped.associationState, 'unavailable');
  assert.equal(clipped.lookupEvidence.length, 100);
  const restarted = JSON.parse(JSON.stringify(clipped));
  resolveTopic(restarted, [], boundedSnapshot);
  assert.equal(restarted.associationState, 'unavailable');
});

test('only the old BB method refusal permits fallback, and scoped failures keep private details out of diagnostics', async () => {
  const diagnostics = [];
  const requests = [];
  const waiting = { waiting: { reason: 'private import sentinel' } };
  let result = waiting;
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    requests.push(method);
    if (method === 'readTopicEvidence') {
      if (result instanceof Error) throw result;
      return outputSchema.parse(result);
    }
    if (method === 'inventoryRevision') return 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1';
    if (method === 'browseInventory') return outputSchema.parse({ projects: { projects: projects.slice(0, 1), source, complete: true },
      areas: { areas: [], source, complete: true } });
    return urls;
  } } } }, new AbortController().signal, (...args) => diagnostics.push(args));
  const hints = { titles: [], indexLinks: true, keys: [conversationKey(original.url)] };
  assert.equal(await read(hints), undefined);
  result = { ...scopedCatalogue(), filings: null };
  const incomplete = await read(hints);
  assert.equal(coversCorrespondence(incomplete, [original]), false);
  result = { ...scopedCatalogue(), filings: [] };
  assert.equal(coversCorrespondence(await read(hints), [original]), true);
  result = Object.assign(new Error('private token sentinel'), { status: 404, body: { ok: false, error: { code: 'not_found' } } });
  assert.equal(await read(hints), undefined);
  result = { ...scopedCatalogue(), filings: [[1, 0]] };
  assert.equal(await read(hints), undefined);
  assert.deepEqual(requests.splice(0), Array(5).fill('readTopicEvidence'));
  result = Object.assign(new Error('private transport sentinel'), { status: 404, body: { ok: false, error: { code: 'unknown_method' } } });
  assert.equal((await read(hints)).linksComplete, true);
  assert.deepEqual(requests, ['readTopicEvidence', 'inventoryRevision', 'browseInventory', 'readCorrespondence', 'inventoryRevision']);
  assert.deepEqual(diagnostics, [['topic_gtd_lookup', 'incomplete'], ['topic_gtd_lookup', 'unavailable']]);
});

test('a complete catalogue can resolve a confirmed title beyond the first 150 Projects without sweeping correspondence', async () => {
  const requests = [];
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    requests.push({ method, input });
    const data = method === 'inventoryRevision' ? 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1' :
      method === 'browseInventory' ? { projects: { projects, source, complete: true },
        areas: { areas: [], source, complete: true } } : urls;
    return outputSchema.parse(data);
  } } } }, new AbortController().signal, assert.fail);
  const title = projects.at(-1).title;
  const catalog = await read({ titles: [title], indexLinks: true });
  assert.equal(catalog.complete, true);
  assert.equal(catalog.linksComplete, false);
  assert.ok(requests.some(call => call.method === 'readCorrespondence' && call.input.id === projects.at(-1).id));
  assert.equal(requests.filter(call => call.method === 'readCorrespondence').length, 8);
  const topic = newTopic('Studio induction');
  const target = catalog.entries.at(-1);
  assessTopic(topic, { state: 'matched', inventoryRevision: catalog.revision, evidenceIds: [original.id],
    target: { kind: target.kind, source: target.source, id: target.id } }, catalog.revision, [original], catalog);
  resolveTopic(topic, [original], catalog);
  assert.equal(topic.association.id, projects.at(-1).id);
  for (let batch = 0; batch < Math.ceil(projects.length / 8); batch++)
    await read({ titles: [title], indexLinks: true });
  assert.equal((await read({ titles: [title], indexLinks: false })).linksComplete, true);
  assert.equal(requests.filter(call => call.method === 'browseInventory').length, 1);
});

test('a changed GTD revision cannot complete a warm index with an unread ninth Project', async () => {
  const listed = projects.slice(0, 9);
  const ninth = listed.at(-1);
  const calls = [];
  let revision = 1;
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    if (method === 'inventoryRevision') return 'b588cf30-6bbe-4da1-b20e-3785b7191a67:' + revision;
    if (method === 'browseInventory') return outputSchema.parse({
      projects: { projects: listed, source, complete: true }, areas: { areas: [], source, complete: true } });
    calls.push(input.id);
    return input.id === ninth.id && revision === 1 ? { ...urls, active: { links: [{ url: original.url }] } } : urls;
  } } } }, new AbortController().signal, assert.fail);
  assert.equal(savedMatches([original], await read({ titles: [], indexLinks: true, review: 'prepare' }))[0].target.id, ninth.id);
  assert.deepEqual(calls.splice(0), listed.map(project => project.id));

  revision++;
  const hints = { titles: ['Venue renovation'], indexLinks: true };
  const partial = await read(hints);
  assert.deepEqual(calls.splice(0), listed.slice(0, 8).map(project => project.id));
  assert.equal(partial.linksComplete, false);
  assert.equal(partial.linksUnavailable, false);
  assert.deepEqual(savedMatches([original], partial), []);
  assert.equal(partial.correspondence.some(row => row.project.id === ninth.id), false);

  assert.equal((await read({ titles: [], indexLinks: false })).linksComplete, false);
  assert.equal(calls.length, 0);
  const complete = await read(hints);
  assert.equal(calls.length, 8);
  assert.equal(calls[0], ninth.id);
  assert.equal(complete.linksComplete, true);
  assert.deepEqual(savedMatches([original], complete), []);
});

test('cold correspondence preserves a valid filing until current evidence can change it', () => {
  const project = { kind: 'project', source: source.id, id: 'venue', title: 'Venue renovation' };
  const second = { ...project, id: 'annex', title: 'Annex renovation' };
  const area = { kind: 'area', source: source.id, id: 'facilities', title: 'Facilities' };
  const filing = { project, urls: [original.url] };
  const full = { revision: 'full', complete: true, linksComplete: true, entries: [project, second, area],
    correspondence: [filing] };
  const cold = { ...full, revision: 'cold', linksComplete: false, linksUnavailable: false, correspondence: [] };
  for (const finding of [undefined, { state: 'matched', target: area, evidenceIds: [original.id] }]) {
    const topic = { ...newTopic('Venue'), finding };
    resolveTopic(topic, [original], full);
    assert.deepEqual(topic.association, project);
    const previous = structuredClone(topic);
    resolveTopic(topic, [], cold);
    assert.deepEqual(topic, previous);

    const removed = structuredClone(topic);
    resolveTopic(removed, [], { ...cold, entries: [second, area] });
    assert.deepEqual(removed.association, finding?.target);

    const failed = structuredClone(topic);
    resolveTopic(failed, [], { ...cold, linksUnavailable: true });
    assert.equal(failed.associationState, 'unavailable');
    assert.equal(failed.association, undefined);

    const conflicted = structuredClone(topic);
    resolveTopic(conflicted, [], { ...cold, correspondence: [filing, { ...filing, project: second }] });
    assert.equal(conflicted.associationState, 'ambiguous');
    assert.equal(conflicted.association, undefined);

    resolveTopic(topic, [], { ...full, revision: 'verified', correspondence: [] });
    assert.deepEqual(topic.association, finding?.target);
  }
});

test('shared Conversation links do not select a Project for an independent renewal, and conflicting evidence stays unresolved', () => {
  const layout = { kind: 'project', id: 'p-layout', source: source.id, title: 'Conference layout' };
  const renewal = newTopic('Membership renewal');
  renewal.independent = true;
  const other = { ...layout, id: 'p-other', title: 'Conference follow-up' };
  const base = { revision: 'fixture', complete: true, linksComplete: true, entries: [layout, other],
    correspondence: [{ project: layout, urls: [original.url.replace('M1', 'M2')] }] };
  resolveTopic(renewal, [original], base);
  assert.equal(renewal.association, undefined);
  const candidate = newTopic(other.title);
  assessTopic(candidate, { state: 'matched', target: other, inventoryRevision: 'fixture', evidenceIds: [original.id] },
    'fixture', [original], base);
  resolveTopic(candidate, [original], base);
  assert.equal(candidate.association, undefined);
  assert.equal(candidate.associationState, 'ambiguous');
});

test('partial GTD and errors with private content cannot establish a miss or log that content', async () => {
  const output = [];
  const read = topicInventory({ sdk: { plugins: { callRpc() { throw new Error('private account secret sentinel'); } } } },
    new AbortController().signal, (...args) => output.push(args));
  assert.equal(await read({ titles: ['Fictional'], indexLinks: true }), undefined);
  assert.deepEqual(output, [['topic_gtd_lookup', 'unavailable']]);
  const topic = newTopic('Uncaptured work', { uncaptured: true });
  resolveTopic(topic, [], { revision: 'fixture', complete: false, linksComplete: true, entries: [], correspondence: [] });
  assert.equal(topic.associationState, 'unavailable');
});

test('semantic findings require current inventory and exact cited originals, and carry no title-only fallback', () => {
  const project = { kind: 'project', source: 'fixture', id: 'lantern', title: '🚀 Onboard with Lantern Arts' };
  const area = { kind: 'area', source: 'fixture', id: 'studio', title: 'Studio operations' };
  const inventory = { revision: 'current', entries: [project, area], complete: true, linksComplete: true, correspondence: [] };
  const state = (topic, current = inventory) => {
    resolveTopic(topic, [original], current);
    return topic.associationState;
  };
  const finding = { state: 'matched', inventoryRevision: 'current', evidenceIds: [original.id], target: project };
  const topic = newTopic('Studio induction');
  for (const [submitted, issued] of [[finding, undefined], [{ ...finding, inventoryRevision: 'old' }, 'current'],
    [{ ...finding, evidenceIds: ['unread'] }, 'current'], [{ ...finding, target: { ...project, source: 'other' } }, 'current']]) {
    assessTopic(topic, submitted, issued, [original], inventory);
    assert.equal(state(topic), 'no_clear_match');
  }
  assert.equal(state(newTopic(project.title)), 'no_clear_match');

  assessTopic(topic, { ...finding, target: area }, 'current', [original], inventory);
  assert.equal(state(topic), 'automatic');
  assert.equal(topic.association.id, area.id);
  assessTopic(topic, finding, 'current', [original], inventory);
  assessTopic(topic, { ...finding, target: area }, 'current', [original], inventory);
  assert.equal(state(topic), 'automatic');
  assert.equal(topic.association.id, project.id, 'prefer a specific Project over Area context');

  assert.equal(state(topic, { ...inventory, complete: false }), 'unavailable');
  assert.equal(state(topic, { ...inventory, revision: 'next', entries: [{ ...project, title: 'Lantern Arts induction' }] }), 'automatic');
  assert.equal(topic.association.title, 'Lantern Arts induction');
  assert.equal(state(topic, { ...inventory, entries: [area] }), 'no_clear_match');
  assert.equal(state(topic, { ...inventory, entries: [...inventory.entries, { ...project, id: 'duplicate' }] }), 'ambiguous');

  const context = newTopic('A new studio', { areaContext: area.title });
  assessTopic(context, { state: 'uncaptured', inventoryRevision: 'current', evidenceIds: [original.id] }, 'current', [original], inventory);
  assert.equal(state(context), 'uncaptured');
  assert.equal(context.areaContext, area.title);
  assert.equal(context.association, undefined);
  assert.equal(state(context, { ...inventory, linksComplete: false }), 'no_clear_match');

  const oneOff = newTopic('Print one form');
  assessTopic(oneOff, { ...finding, state: 'no_clear_match' }, 'current', [original], inventory);
  assert.equal(state(oneOff), 'no_clear_match');
  const ambiguous = newTopic('Studio induction');
  assessTopic(ambiguous, { ...finding, state: 'ambiguous' }, 'current', [original], inventory);
  assert.equal(state(ambiguous), 'ambiguous');
});

test('inventory changed during inspection returns no verifiable candidate snapshot', async () => {
  let calls = 0;
  const output = [];
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    return outputSchema.parse(method === 'inventoryRevision' ? `b588cf30-6bbe-4da1-b20e-3785b7191a67:${++calls}` :
      { projects: { projects, source, complete: true }, areas: { areas: [], source, complete: true } });
  } } } }, new AbortController().signal, (...args) => output.push(args));
  assert.equal(await read({ titles: [], indexLinks: false }), undefined);
  assert.deepEqual(output, [['topic_gtd_lookup', 'incomplete']]);
});

test('a recheck after revision confirmation starts reads a fresh filing', async () => {
  const listed = projects.slice(0, 9);
  const held = Promise.withResolvers();
  const sampled = Promise.withResolvers();
  let revision = 1;
  let revisionReads = 0;
  const correspondenceReads = [];
  const lifetime = new AbortController().signal;
  const inventory = topicInventory({ sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    if (method === 'readTopicEvidence') throw { status: 404, body: { ok: false, error: { code: 'unknown_method' } } };
    if (method === 'inventoryRevision') {
      const captured = 'b588cf30-6bbe-4da1-b20e-3785b7191a67:' + revision;
      if (++revisionReads === 2) {
        sampled.resolve();
        await held.promise;
      }
      return captured;
    }
    if (method === 'browseInventory') return outputSchema.parse({
      projects: { projects: listed, source, complete: true }, areas: { areas: [], source, complete: true } });
    correspondenceReads.push([revision, input.id]);
    const filed = revision === 1 ? listed.at(-1) : listed[0];
    return input.id === filed.id ? { ...urls, active: { links: [{ url: original.url }] } } : urls;
  } } } }, lifetime, assert.fail);
  const topic = newTopic('Venue');
  const metadata = { accountId: 'synthetic', topics: [topic], originalsFor: () => [original] };
  const associations = topicAssociations({ read: () => metadata, edit: (_id, change) => change(metadata) },
    { inventory, diagnose: assert.fail }, lifetime);
  const input = { sessionId: 'synthetic', topicId: topic.id, revision: topic.revision };
  const early = associations.associationOptions(input);
  const joined = associations.associationOptions(input);
  await Promise.race([sampled.promise, early]);
  revision = 2;
  const late = associations.recheckAssociation(input);
  const queued = inventory({ titles: [], indexLinks: true, review: 'verify' });
  held.resolve();
  const [first, second, , next] = await Promise.all([early, joined, late, queued]);
  assert.deepEqual(first, second);
  assert.equal(topic.association.id, listed[0].id);
  assert.equal(savedMatches([original], next)[0].target.id, listed[0].id);
  assert.equal(revisionReads, 4);
  assert.deepEqual(correspondenceReads, [1, 2].flatMap(version => listed.map(project => [version, project.id])));
});

test('a catalog-only read retains indexed correspondence and its conflicts', async () => {
  const revision = 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1';
  const linked = { id: 'project-bookings', title: 'Manage studio bookings' };
  const competing = { id: 'project-renewal', title: 'Renew the venue membership' };
  const shared = { ...original, id: 'Mdual', url: 'https://app.fastmail.com/mail/Archive/Tdual.Mdual' };
  const savedUrls = new Map([[linked.id, [original.url, shared.url]], [competing.id, [shared.url]]]);
  const methods = [];
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    methods.push(method);
    const result = method === 'inventoryRevision' ? revision : method === 'browseInventory' ?
      { projects: { source, projects: [linked, competing], complete: true },
        areas: { source, areas: [], complete: true } } :
      { ...urls, active: { links: (savedUrls.get(input.id) ?? []).map(url => ({ url })) } };
    return outputSchema.parse(result);
  } } } }, new AbortController().signal, assert.fail);
  const initial = await read({ titles: ['Room booking'], indexLinks: true });
  methods.length = 0;
  const revalidated = await read({ titles: [], indexLinks: false });
  assert.deepEqual(methods, ['inventoryRevision', 'inventoryRevision']);
  assert.equal(revalidated.linksComplete, true);
  assert.deepEqual(revalidated.correspondence, initial.correspondence);
  const other = newTopic('Room booking');
  resolveTopic(other, [original], revalidated);
  assert.equal(other.association.id, linked.id);
  const uncertain = newTopic('Long-term venue arrangement');
  resolveTopic(uncertain, [shared], revalidated);
  assert.equal(uncertain.associationState, 'ambiguous');
  assert.equal(uncertain.association, undefined);
});

test('Project matches use all applicable Areas, including legacy membership, without guessing from a title', async () => {
  const areas = ['family', 'work', 'sport'].map(id => ({ id, title: id }));
  const projects = [
    { id: 'office', title: 'Pool waivers', areaId: 'work', status: 'active' },
    { id: 'course', title: 'Pool waivers', areaIds: ['sport', 'family'], status: 'done' },
    { id: 'trip', title: 'Lakeside trip', status: 'done' },
  ];
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    return outputSchema.parse(method === 'inventoryRevision' ? 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1' :
      method === 'browseInventory' ? { projects: { projects, source, complete: true },
        areas: { areas, source, complete: true } } : urls);
  } } } }, new AbortController().signal, assert.fail);
  const inventory = await read({ titles: [], indexLinks: true });
  assert.deepEqual(inventory.projectDetails, {
    office: { status: 'active', areaIds: ['work'] }, course: { status: 'done', areaIds: ['sport', 'family'] },
    trip: { status: 'done', areaIds: [] },
  });
  const assess = (id, applicableAreaIds) => {
    const topic = newTopic('Parent consent');
    const waiver = { ...original, subject: 'Parent waiver for last summer’s swimming course' };
    assessTopic(topic, { state: 'matched', inventoryRevision: inventory.revision, applicableAreaIds,
      evidenceIds: [waiver.id], target: { kind: 'project', source: source.id, id } }, inventory.revision, [waiver], inventory);
    resolveTopic(topic, [waiver], inventory);
    return topic;
  };
  assert.equal(assess('course', ['family']).association.id, 'course');
  assert.equal(assess('office', ['family']).associationState, 'ambiguous');
  assert.equal(assess('course', ['family', 'work']).associationState, 'ambiguous');
  assert.equal(assess('trip', []).association.id, 'trip');
  assert.equal(assess('course', ['gone']).association, undefined);
  assert.equal(assess('office', undefined).association, undefined);
  assert.equal(assess('office', []).association, undefined);
});

test('a cold foreground lookup finds late filings before judging and never presents partial results as a miss', async () => {
  const diagnostics = [];
  let failed = false;
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    if (method === 'inventoryRevision') return 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1';
    if (method === 'browseInventory') return outputSchema.parse({
      projects: { projects, source, complete: true }, areas: { areas: [], source, complete: true } });
    if (failed && input.id === projects.at(-1).id) throw new Error('private filing sentinel');
    const links = [{ url: original.url }];
    if (input.id === projects.at(-1).id) return { ...urls, snoozed: { links } };
    if (input.id === projects.at(-2).id) return { ...urls, archived: { links } };
    return urls;
  } } } }, new AbortController().signal, (...args) => diagnostics.push(args));
  const request = { titles: [], indexLinks: true, review: 'prepare' };
  const [, inventory] = await Promise.all([read({ titles: [], indexLinks: false }), read(request)]);
  const topic = newTopic('Loans');
  resolveTopic(topic, [original], inventory);
  assert.deepEqual(topic.shortlist.map(row => row.target.id), projects.slice(-2).map(row => row.id));
  failed = true;
  resolveTopic(topic, [original], await read({ ...request, review: 'verify' }));
  assert.equal(topic.associationState, 'unavailable');
  assert.equal(topic.shortlist, undefined);
  assert.deepEqual(diagnostics, [['topic_gtd_lookup', 'incomplete']]);
});

test('unissued, stale and uncited reviews cannot break a tie, and unrelated mail offers no guesses', () => {
  const launch = { kind: 'project', id: 'launch', source: 'synthetic', title: 'Arts centre launch' };
  const financing = { ...launch, id: 'loan', title: 'Arts centre financing' };
  const entries = [launch, financing];
  const inventory = { revision: 'v1', complete: true, linksComplete: true, entries,
    correspondence: entries.map(project => ({ project, urls: [original.url] })) };
  const review = { id: 'issued', originals: [original], saved: entries.map(target => ({ target, evidenceIds: [original.id] })) };
  const match = { state: 'matched', inventoryRevision: 'v1', target: financing, evidenceIds: [original.id],
    correspondenceReview: review.id, reason: 'The question concerns repayment.' };
  for (const [change, issued] of [[{}, undefined], [{ reason: undefined }, review], [{ correspondenceReview: 'old' }, review],
    [{ inventoryRevision: 'old' }, review], [{ evidenceIds: ['unread'] }, review], [{}, { ...review, saved: review.saved.slice(0, 1) }]]) {
    const topic = newTopic('Loan terms');
    assessTopic(topic, { ...match, ...change }, 'v1', [original], inventory, issued);
    resolveTopic(topic, [original], inventory);
    assert.equal(topic.associationState, 'ambiguous');
    assert.equal(topic.association, undefined);
  }
  const unrelated = { ...original, url: original.url.replace('T1.', 'T2.') };
  const topic = newTopic('Newspaper delivery');
  assessTopic(topic, { state: 'no_clear_match', inventoryRevision: 'v1', evidenceIds: [unrelated.id] }, 'v1', [unrelated], inventory);
  resolveTopic(topic, [unrelated], inventory);
  assert.equal(topic.associationState, 'no_clear_match');
  assert.equal(topic.shortlist, undefined);
});

test('a reviewed choice over a single different filing survives unrelated revisions until that filing changes', () => {
  const project = { kind: 'project', id: 'launch', source: source.id, title: 'Launch the arts centre' };
  const choice = { ...project, id: 'loan', title: 'Finance the arts centre' };
  const inventory = { revision: 'v1', complete: true, linksComplete: true, entries: [project, choice],
    correspondence: [{ project, urls: [original.url] }] };
  const evidenceIds = [original.id];
  const review = { id: 'issued', originals: [original], saved: [{ target: project, evidenceIds }] };
  const topic = newTopic('Repayment dates');
  assessTopic(topic, { state: 'matched', inventoryRevision: 'v1', evidenceIds, target: choice,
    correspondenceReview: review.id, reason: 'Repayment dates belong to financing.' }, 'v1', [original], inventory, review);
  resolveTopic(topic, [original], inventory);
  assert.deepEqual(topic.association, choice);
  const revision = topic.revision;
  resolveTopic(topic, [original], { ...inventory, revision: 'people-changed' });
  assert.deepEqual(topic.association, choice);
  assert.equal(topic.revision, revision);
  resolveTopic(topic, [original], { ...inventory, revision: 'filing-removed', correspondence: [] });
  assert.equal(topic.association, undefined);
  assert.equal(topic.associationState, 'ambiguous');
  assert.notEqual(topic.revision, revision);
});

test('semantic alternatives use current verified names, Area scope and distinct exact identities even on shared mail', () => {
  const project = { kind: 'project', id: 'launch', source: 'synthetic', title: 'Launch' };
  const area = { ...project, kind: 'area', id: 'arts', title: 'Launch' };
  const other = { ...project, id: 'other', title: 'Sports' };
  const inventory = { revision: 'v1', complete: true, linksComplete: true, entries: [project, area, other],
    projectDetails: { launch: { areaIds: ['arts'] }, other: { areaIds: ['sport'] } },
    correspondence: [{ project: other, urls: [original.url] }] };
  const topic = newTopic('Arts');
  topic.independent = true;
  const alternatives = [project, area, project, other, { ...area, source: 'wrong' }]
    .map(({ kind, source, id }, i) => ({ target: { kind, source, id }, reason: 'Reason ' + i }));
  assessTopic(topic, { state: 'ambiguous', inventoryRevision: 'v1', evidenceIds: [original.id],
    applicableAreaIds: ['arts'], alternatives }, 'v1', [original], inventory);
  resolveTopic(topic, [original], inventory);
  assert.deepEqual(topic.shortlist, [{ target: project, reason: 'Reason 0' }, { target: area, reason: 'Reason 1' }]);
  const before = topic.revision;
  resolveTopic(topic, [original], { ...inventory, entries: [{ ...project, title: 'Opening' }, area] });
  assert.notEqual(topic.revision, before);
  assert.equal(topic.shortlist[0].target.title, 'Opening');
  resolveTopic(topic, [original], { ...inventory, complete: false });
  assert.equal(topic.shortlist, undefined);
});
