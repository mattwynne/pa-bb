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
test('synthetic Area review carries distinct identities and evidence to role changes saved in GTD and shown in Obsidian', async () => {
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
  // Project notes carry the stable IDs GTD's one-time import requires.
  put(project.id, '---\nid: project-00000000-0000-4000-8000-000000000001\narea: [Areas/Community.md, Areas/Other.md]\n---\n\n' +
    '## relationships\n\n| Person | Role |\n| --- | --- |\n| [[People/Avery Example.md]] | Venue coordinator |\n');
  put(past.id, '---\nid: project-00000000-0000-4000-8000-000000000002\narea: Areas/Community.md\n---\n\n# Exhibition\n');
  put('Projects/Other.md', '---\nid: project-00000000-0000-4000-8000-000000000003\narea: Areas/Other.md\n---\n');
  const transcript = 'Projects/Workshop/2026-04-05.md';
  put(transcript, 'On April 5 the Workshop approved Robin Example as venue coordinator, succeeding Avery Example. Sam Example attended.\n');
  const contact = 'Projects/Workshop/Verified roster.md';
  put(contact, 'Avery Example uses avery@example.org and avery@studio.example.\n');

  const fingerprint = 'f'.repeat(64);
  const grant = {
    vaultDirectoryEvidence: () => ({ fingerprint, legacyPending: false }),
    gtdOwnershipScope: () => ({ state: 'granted', fingerprint }),
    gtdOwnershipEvidence: input => ({ fingerprint, pending: false, ...(input.requireAreaIdentityExclusions && { areaIdentityExclusions: true }) }),
  };
  const vault = createFakePluginHost({ pluginId: 'obsidian' });
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: source }, sdk: { plugins: {
    callRpc: async ({ pluginId, method, input }) => {
      assert.equal(pluginId, 'obsidian');
      // The directory grant behind GTD's one-time import needs a desktop vault; these fakes have none.
      if (grant[method]) return grant[method](input);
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
  const update = (target, person, role, requestId = randomUUID()) =>
    review('update_relationships', { ...target, requestId, changes: [{ operation: 'set', person, role }] });
  const cli = async (...argv) => JSON.parse((await host.harness.behavior.runCli(argv)).stdout);
  /** Wait until the one-time import has settled, then until nothing awaits Obsidian. */
  const settle = async (done) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const status = await cli('catalog', 'status');
      if (done(status)) return status;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('GTD did not settle: ' + JSON.stringify(await cli('catalog', 'status')));
  };

  try {
    await obsidian(vault.bb, { catalog: new CatalogFake(), files, repository: new MemoryState() });
    await vault.harness.behavior.callRpc('connect', { vaultId: source });
    await gtd(host.bb);
    host.harness.behavior.runService('project-catalog-import');
    const imported = await settle(status => status.people?.state === 'imported' || status.people?.state === 'waiting' || status.areas?.state === 'waiting');
    assert.equal(imported.people.state, 'imported', JSON.stringify(imported));
    // The first projection after the import writes each People note's Person ID through Obsidian, and nothing else.
    await settle(status => status.people.awaitingObsidian === 0);
    const { people } = await review('list_people', {});
    const declared = (path) => `---\nid: "${people.find(person => person.notePath === path).id}"\n---\n`;
    assert.equal(get(avery), declared(avery) + oldAvery);
    for (const id of aliases) assert.equal(get(id), '# Sam Example\n');
    assert.deepEqual(files.saved.map(receipt => receipt.path), [avery]);
    const withId = get(avery);

    const areas = await review('list_areas', {});
    assert.equal(areas.source.id, source);
    const community = areas.areas.find((entry) => entry.notePath === area.id);
    const inventory = await review('list_projects', { status: 'all' });
    const assigned = inventory.projects.filter((entry) => entry.areaIds?.includes(community.id));
    assert.deepEqual(assigned.map((entry) => entry.notePath).sort(), [past.id, project.id]);
    const baselines = await Promise.all([area, project, past].map(target => review('list_relationships', target)));
    assert.equal(baselines[0].peopleFolder, 'People');
    assert.deepEqual(baselines[1].relationships.map((row) => row.notePath), [avery]);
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
    assert.equal(files.saved.length, 1, 'The draft and unresolved identity stay in review');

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

    // The new People note becomes a Person when given its role. Avery is named by Person ID.
    const handover = randomUUID();
    const applied = await update(project, robin, 'Venue coordinator', handover);
    assert.equal(applied.outcome, 'applied');
    assert.deepEqual(await update(project, robin, 'Venue coordinator', handover), applied);
    assert.equal((await update(project, baselines[1].relationships[0].person, 'Former venue coordinator')).outcome, 'applied');
    assert.ok(get(avery)?.startsWith(withId));
    assert.equal(get(robin), draft.text);
    assert.deepEqual((await review('list_relationships', project)).relationships.map(({ notePath, role }) => [notePath, role]),
      [[avery, 'Former venue coordinator'], [robin, 'Venue coordinator']]);
    // Obsidian shows what GTD decided, keeping Avery's link as written.
    await host.harness.behavior.runSchedule('production-action-delivery');
    await settle(status => status.people.awaitingObsidian === 0);
    assert.match(get(project.id), /## relationships\n\n\| Person \| Role \|\n\| --- \| --- \|\n\| \[\[People\/Avery Example\.md\]\] \| Former venue coordinator \|\n\| \[\[People\/Robin Example\]\] \| Venue coordinator \|\n/);
    // Robin's note, which GTD saw for the first time, now declares their Person ID too.
    const robinId = (await review('list_relationships', project)).relationships.find(row => row.notePath === robin).person;
    assert.equal(get(robin), `---\nid: "${robinId}"\n---\n` + draft.text);
    assert.equal(get(area.id)?.includes('relationships'), false);
    assert.equal(get(past.id)?.includes('relationships'), false);
  } finally {
    await host.harness.lifecycle.dispose();
    await vault.harness.lifecycle.dispose();
  }
});
