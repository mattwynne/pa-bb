import assert from 'node:assert/strict';
import test from 'node:test';
import { topicInventory } from '../topic-inventory.ts';
import { newTopic, resolveTopic } from '../topics.ts';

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
  const topic = newTopic(title);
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
  resolveTopic(candidate, [original], base);
  assert.equal(candidate.association, undefined);
  assert.equal(candidate.associationState, 'unresolved');
});

test('partial GTD and errors with private content cannot establish a miss or log that content', async () => {
  const output = [];
  const read = topicInventory({ sdk: { plugins: { callRpc() { throw new Error('private account secret sentinel'); } } } },
    new AbortController().signal, (...args) => output.push(args));
  assert.equal(await read({ titles: ['Fictional'], indexLinks: true }), undefined);
  assert.deepEqual(output, [['topic_gtd_lookup', 'unavailable']]);
  const topic = newTopic('Uncaptured work', { uncaptured: true });
  resolveTopic(topic, [], { revision: 'fixture', complete: false, linksComplete: true, entries: [], correspondence: [] });
  assert.equal(topic.associationState, 'unresolved');
});
