import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { plugin as obsidian } from '../plugins/obsidian/server.ts';
import { CatalogFake, FilesFake, MemoryState } from '../plugins/obsidian/test/fakes.ts';
import { plugin as gtd } from '../plugins/gtd/server.ts';

const require = createRequire(new URL('../plugins/gtd/package.json', import.meta.url));
const { createFakePluginHost } = await import(pathToFileURL(require.resolve('@get-bb/plugin-sdk/testing')).href);

// Scripted review decisions. The vault, inventory, link resolution, and write checks
// run through the actual plugin handlers. Neither a model nor an external service runs.
test('synthetic Area review carries distinct identities and evidence to reviewed, versioned writes', async () => {
  const source = 'one';
  const area = { kind: 'area', source, id: 'Areas/Community.md' };
  const project = { kind: 'project', source, id: 'Projects/Workshop.md' };
  const past = { kind: 'project', source, id: 'Projects/Done/Exhibition.md' };
  const avery = 'People/Avery Example.md';
  const robin = 'People/Robin Example.md';
  const archives = [
    { account: 'archive-one', id: 8, sentAt: '2026-01-08', from: 'avery@example.org', subject: 'Workshop introduction',
      body: 'I am Avery Example, the Workshop venue coordinator.' },
    { account: 'archive-two', id: 8, sentAt: '2026-04-02', from: 'avery@studio.example', subject: 'Workshop handoff',
      body: 'Robin Example takes over as Workshop venue coordinator on April 5.' },
  ];
  const aliases = ['People/Library/Sam Example.md', 'People/Museum/Sam Example.md'];
  const files = new FilesFake();
  const fakeInventory = files.vaultInventory.bind(files);
  files.vaultInventory = async (input, revision) => {
    const inventory = await fakeInventory(input, revision);
    if (!input.tags) for (const note of inventory.notes) Reflect.deleteProperty(note, 'tags');
    return inventory;
  };
  const put = (path, text) => files.notes.set(source + '/' + path, text);
  const get = (path) => files.notes.get(source + '/' + path);
  const oldAvery = '# Avery Example\n\n![Avatar](<./avery.png>)\n\n## Notes\n\nRetain this workshop note.\n\n- [[Projects/Done/Exhibition.md]]\n';
  put(avery, oldAvery);
  for (const id of aliases) put(id, '# Sam Example\n');
  put(area.id, '# Community\n');
  put('Areas/Other.md', '# Other\n');
  put(project.id, '---\narea: [Areas/Community.md, Areas/Other.md]\n---\n\n' +
    '## relationships\n\n| Person | Role |\n| --- | --- |\n| [[People/Avery Example.md]] | Venue coordinator |\n');
  put(past.id, '---\narea: Areas/Community.md\n---\n\n# Exhibition\n');
  put('Projects/Other.md', '---\narea: Areas/Other.md\n---\n');
  const transcript = 'Projects/Workshop/2026-04-05.md';
  put(transcript, 'On April 5 the Workshop approved Robin Example as venue coordinator, succeeding Avery Example. Sam Example attended.\n');
  const contact = 'Projects/Workshop/Verified roster.md';
  put(contact, 'Avery Example uses avery@example.org and avery@studio.example.\n');

  const vault = createFakePluginHost({ pluginId: 'obsidian' });
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: source }, sdk: { plugins: {
    callRpc: async ({ pluginId, method, input }) => {
      assert.equal(pluginId, 'obsidian');
      return vault.harness.behavior.callRpc(method, input, { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } });
    },
  } } });
  const call = async (harness, name, input) => {
    const result = await harness.behavior.callAgentTool(name, input);
    assert.notEqual(typeof result, 'string');
    if (typeof result === 'string') throw new Error(result);
    return { error: result.isError === true, value: JSON.parse(result.content[0].text) };
  };
  const review = async (name, input) => {
    const reply = await call(host.harness, 'gtd_' + name, input);
    assert.equal(reply.error, false, JSON.stringify(reply.value));
    return reply.value;
  };
  const notes = async (name, input) => call(vault.harness, 'obsidian_' + name, { vaultId: source, ...input });
  const update = (target, version, person, role) =>
    review('update_relationships', { ...target, version, operationId: randomUUID(), changes: [{ operation: 'set', person, role }] });

  try {
    await obsidian(vault.bb, { catalog: new CatalogFake(), files, repository: new MemoryState() });
    await vault.harness.behavior.callRpc('connect', { vaultId: source });
    await gtd(host.bb);

    const areas = await review('list_areas', {});
    assert.equal(areas.source.id, source);
    assert.ok(areas.areas.some((entry) => entry.id === area.id));
    const inventory = await review('list_projects', { status: 'all' });
    const assigned = inventory.projects.filter((entry) =>
      (entry.areaIds ?? [entry.areaId]).includes(area.id));
    assert.deepEqual(assigned.map((entry) => entry.id).sort(), [past.id, project.id]);
    const baselines = await Promise.all([area, project, past].map(target => review('list_relationships', target)));
    assert.equal(baselines[0].peopleFolder, 'People');
    assert.deepEqual(baselines[1].relationships.map((row) => row.person), [avery]);
    assert.match((await notes('read_note', { path: transcript })).value.text, /approved Robin Example as venue coordinator, succeeding Avery Example/);

    // The scripted reviewer uses the exact archive/ID pairs as leads. Only
    // the corroborating vault records can be cited here because live mail is unavailable.
    const readArchived = (account, id) => archives.find(message => message.account === account && message.id === id);
    const introduction = readArchived('archive-one', 8);
    const handoffEmail = readArchived('archive-two', 8);
    assert.match(introduction.body, /I am Avery Example/);
    assert.match(handoffEmail.body, /Robin Example takes over/);
    assert.ok(introduction.sentAt < handoffEmail.sentAt);
    const roster = (await notes('read_note', { path: contact })).value.text;
    for (const { from } of [introduction, handoffEmail]) assert.ok(roster.includes(from));

    // Reconnaissance hands off the same Avery identity from two sources, one missing
    // note, and one ambiguous name. Provider access gaps accompany the latter decision.
    const handoff = {
      leads: [
        { identity: avery, evidence: project.id },
        { identity: avery, evidence: transcript },
        { identity: robin, evidence: transcript },
        { identity: 'Sam Example', evidence: transcript },
      ],
      sources: [
        { name: 'Transcript', status: 'read', path: transcript },
        { name: 'Saved email', status: 'unavailable' },
        { name: 'Drive minutes', status: 'unavailable' },
        { name: 'Public roster search', status: 'no_match' },
      ],
    };
    const queue = [...new Set(handoff.leads.map(lead => lead.identity))];
    assert.deepEqual(queue, [avery, robin, 'Sam Example']);
    const ambiguous = await notes('resolve_link', { path: project.id, link: '[[Sam Example]]' });
    assert.equal(ambiguous.value.status, 'ambiguous');
    assert.deepEqual(ambiguous.value.candidates.sort(), aliases.sort());
    assert.deepEqual(handoff.sources.filter(result => result.status === 'unavailable').map(result => result.name),
      ['Saved email', 'Drive minutes']);

    const draft = { path: robin, text: '# Robin Example\n\n## Bio\n\nRobin Example coordinates venues for the Example Arts Council.\n' +
      '\n## Projects\n\n- [[Projects/Workshop.md]]\n\n## References\n\n- [Council profile](https://example.org/robin)\n' };
    const searchForMissing = () => notes('search_notes', { folders: [baselines[0].peopleFolder], pathGlob: 'People/**/Robin Example.md' });
    assert.equal((await searchForMissing()).value.results.length, 0);
    assert.equal((await notes('resolve_link', { path: area.id, link: '[[Projects/Workshop.md]]' })).value.target, project.id);
    assert.equal(get(robin), undefined);
    assert.equal(files.saved.length, 0, 'The draft and unresolved identity stay in review');

    // The scripted reviewer makes the corroborated handoff effective on the
    // Workshop only. Sam's name remains unresolved.
    assert.equal((await searchForMissing()).value.results.length, 0);
    assert.equal((await notes('create_note', draft)).value.receipt.outcome, 'saved_locally_pending_sync');
    assert.equal((await notes('create_note', draft)).error, true);
    assert.equal((await notes('resolve_link', { path: robin, link: '[[Projects/Workshop.md]]' })).value.target, project.id);
    const read = (await notes('read_note', { path: avery })).value;
    assert.equal(read.editReady, true);
    assert.equal((await notes('resolve_link', { path: avery, link: '[[Projects/Workshop.md]]' })).value.target, project.id);
    assert.equal((await notes('edit_note', { path: avery, expectedHash: read.hash,
      append: '\n## Projects\n\n- [[Projects/Workshop.md]]\n' })).error, false);

    assert.equal((await update(project, baselines[1].version, robin, 'Venue coordinator')).outcome, 'saved_locally_pending_sync');
    assert.deepEqual(await update(project, baselines[1].version, avery, 'Former venue coordinator'),
      { outcome: 'not_saved', reason: 'changed' });
    const afterRobin = await review('list_relationships', project);
    assert.equal((await update(project, afterRobin.version, avery, 'Former venue coordinator')).outcome, 'saved_locally_pending_sync');
    assert.ok(get(avery)?.startsWith(oldAvery));
    assert.equal(get(robin), draft.text);
    assert.deepEqual((await review('list_relationships', project)).relationships.map(({ person, role }) => [person, role]),
      [[avery, 'Former venue coordinator'], [robin, 'Venue coordinator']]);
    assert.equal(get(area.id)?.includes('relationships'), false);
    assert.equal(get(past.id)?.includes('relationships'), false);
    assert.equal(files.saved.length, 4);
  } finally {
    await host.harness.lifecycle.dispose();
    await vault.harness.lifecycle.dispose();
  }
});
