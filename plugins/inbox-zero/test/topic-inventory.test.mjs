import assert from 'node:assert/strict';
import test from 'node:test';
import { topicInventory } from '../topic-inventory.ts';
import { assessTopic, newTopic, resolveTopic } from '../topics.ts';

const source = { id: 'fictional' };
const projects = Array.from({ length: 176 }, (_, i) => ({ id: `project-${i}`, title: `Fictional project ${i}` }));
const urls = { active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } };
const original = { id: 'M1', subject: 'Venue conference and renewal', receivedAt: '2026-01-01T17:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/T1.M1' };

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
  const read = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    return outputSchema.parse(method === 'inventoryRevision' ? `b588cf30-6bbe-4da1-b20e-3785b7191a67:${++calls}` :
      { projects: { projects, source, complete: true }, areas: { areas: [], source, complete: true } });
  } } } }, new AbortController().signal, assert.fail);
  assert.equal(await read({ titles: [], indexLinks: false }), undefined);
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
