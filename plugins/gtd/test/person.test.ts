import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { panelHref, recordDestination, readRoute } from '../app-routes.ts';
import { publicTarget } from '../core/person-profile.ts';
import { plugin } from '../server.ts';

const person = { source: 'one', id: 'Fixture/People/Avery Chen.md' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=';
const email = 'Avery@Example.test';
const version = 'b'.repeat(64);

test('exact People routes preserve vault and note identity', () => {
  const id = 'Fixture/People/Avery 陳 % #.md';
  assert.deepEqual(readRoute('people', recordDestination('people', 'one', id).subPath),
    { kind: 'person', record: { source: 'one', id } });
});

test('People directory and reverse relationships share the configured vault and exact note paths', async () => {
  const area = 'Fixture/Areas/Learning.md';
  const home = 'Fixture/Areas/Home.md';
  const project = 'Fixture/Projects/Done/Build a bench.md';
  const nested = 'Fixture/People/Avery Chen/Meeting notes.md';
  const jo = 'Fixture/People/Jo Example.md';
  const taylor = 'Fixture/People/Taylor Example.md';
  const wrongPath = 'Fixture/Areas/Support/Avery Chen.md';
  const source = { vaultId: 'one', name: 'Synthetic', cloudConnected: false, enabled: false, phase: 'paused', lastSuccess: null, failure: null };
  let refuseProject = false;
  let refusePeople = false;
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Fixture' },
    sdk: { plugins: { async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', name: 'Synthetic', root: 'Fixture' }], incomplete: false };
      assert.equal(input.vaultId, 'one');
      if (method === 'vaultInventory') {
        assert.equal(input.root, 'Fixture');
        if (input.folders && refusePeople) throw new Error('private note sentinel');
        const notes = (input.folders ? [nested, person.id, jo, taylor] : [area, home, project, wrongPath]).map(path => ({
          path, properties: path === person.id ? { name: 'Avery Chen', organisation: 'Workshop', email: 'private@example.test' }
            : path === project ? { area: [area, home] } : {}, malformed: false,
        }));
        if (input.folders) assert.deepEqual(input.folders, ['Fixture/People']);
        return { notes, source, folders: ['Fixture/People', 'Fixture/Areas', 'Fixture/Projects'], incomplete: false };
      }
      if (method === 'readPerson') return { hash: version, properties: {}, avatar: null };
      assert.equal(method, 'readNoteSection');
      assert.ok([area, home, project].includes(input.path));
      assert.equal(input.heading, 'relationships');
      if (input.path === project && refuseProject) throw new Error('private-note-sentinel');
      return { hash: version, text: input.path === home ? '' : '| Person | Role |\n| --- | --- |\n' + (input.path === area
        ? '| [[People/Avery Chen\\|Avery]] | Coordinator |'
        : '| [[People/Jo Example]] | Trainer |\n| [[People/Avery Chen/Meeting notes]] | Member |') };
    } } } });
  await plugin(host.bb);
  try {
    const directory = { source: 'one', complete: true, nextOffset: null,
      people: [{ id: person.id, name: 'Avery Chen', organization: 'Workshop' },
        { id: jo, name: 'Jo Example' }, { id: taylor, name: 'Taylor Example' }] };
    const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
    const tool = async (name: string, input: unknown) => {
      const result = await host.harness.behavior.callAgentTool(name, input, { signal: AbortSignal.timeout(5000) });
      assert.ok(typeof result !== 'string' && !result.isError);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    assert.deepEqual(await call('listPeople', {}), directory);
    assert.deepEqual(await tool('gtd_list_people', {}), directory);
    const learning = { area: { source: person.source, id: area } };
    const filtered = { ...directory, people: directory.people.slice(0, 2) };
    assert.deepEqual(await call('listPeople', learning), filtered);
    assert.deepEqual(await tool('gtd_list_people', learning), filtered);
    assert.deepEqual(await call('listPeople', { ...learning, offset: 1 }), { ...filtered, people: [directory.people[1]] });
    assert.deepEqual(await call('listPeople', { area: { source: person.source, id: home } }),
      { ...directory, people: [directory.people[1]] });
    await assert.rejects(call('listPeople', { area: { source: 'another-vault', id: area } }));
    // Action text People links resolve only to notes directly in the People folder.
    assert.deepEqual(await call('resolvePeople', { links: ['People/Avery Chen', 'People/jo example', 'People/Jo Example', 'People/Avery Chen/Meeting notes', 'People/Nobody', 'Areas/Learning'] }), {
      source: 'one', complete: true, people: [
        { link: 'People/Avery Chen', id: person.id, name: 'Avery Chen', href: panelHref(recordDestination('people', 'one', person.id)) },
        { link: 'People/Jo Example', id: jo, name: 'Jo Example', href: panelHref(recordDestination('people', 'one', jo)) },
      ] });
    for (const method of ['readPerson', 'readPersonPortrait', 'listPersonRelationships'])
      await assert.rejects(call(method, { ...person, id: nested }));
    const areaMatch = { kind: 'area', id: area, title: 'Learning', role: 'Coordinator' };
    const relationships = { complete: true, relationships: [areaMatch] };
    assert.deepEqual(await call('listPersonRelationships', person), relationships);
    assert.deepEqual(await tool('gtd_list_person_relationships', person), relationships);
    assert.deepEqual(await call('listPersonRelationships', { ...person, id: jo }), {
      complete: true, relationships: [{ kind: 'project', id: project, title: 'Build a bench', role: 'Trainer' }],
    });
    await assert.rejects(call('listPersonRelationships', { ...person, id: wrongPath }));
    refuseProject = true;
    assert.deepEqual(await call('listPeople', learning), { ...directory, complete: false, people: [directory.people[0]] });
    assert.deepEqual(await call('listPersonRelationships', person), { complete: false, relationships: [areaMatch] });
    assert.match(JSON.stringify(host.harness.inspection.logEntries), /GTD person_relationships partial/);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /private-note-sentinel/);
    refusePeople = true;
    await assert.rejects(call('resolvePeople', { links: ['People/Avery Chen'] }), /Could not load People/);
    const logs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(logs, /GTD people_resolve source_unavailable/);
    assert.doesNotMatch(logs, /private note sentinel|Avery Chen/);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('UI and agent can review candidates or supply an image using the same exact People note boundary', async () => {
  const requestLog: URL[] = [];
  const changes: Record<string, unknown>[] = [];
  const sentinels = 'provider-api-key-private-sentinel';
  let outcome: 'multiple' | 'none' | 'offline' = 'multiple';
  const contact = { name: 'Avery Chen', organization: 'Example Robotics', email };
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Fixture', braveImageKey: sentinels },
    sdk: { plugins: { async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', name: 'Synthetic', root: 'Fixture' }], incomplete: false };
      assert.equal(input.vaultId, person.source);
      assert.equal(input.path, person.id);
      assert.equal(input.root, 'Fixture');
      if (method === 'readPerson') return { hash: version, properties: contact, avatar: null };
      assert.equal(method, 'savePersonAvatar');
      changes.push(input);
      return { operationId: input.operationId, attachmentOperationId: input.attachmentOperationId, outcome: 'saved_locally_pending_sync' };
    } } } });
  const thumbnail = (id: string) => `https://imgs.search.brave.com/image/${id}`;
  const source = (id: string) => `https://example.org/${id}`;
  const candidate = (id: string, src = thumbnail(id)) => ({ title: 'Avery Chen', url: source(id), thumbnail: { src } });
  await plugin(host.bb, { avatarFetch: async (input, options) => {
    const url = new URL(input.toString());
    requestLog.push(url);
    assert.equal(options?.redirect, 'error');
    if (url.hostname === 'www.gravatar.com') {
      const hash = createHash('sha256').update(email.toLowerCase()).digest('hex');
      assert.equal(url.pathname, '/avatar/' + hash);
      if (outcome !== 'multiple') return new Response(null, { status: 404 });
    } else if (url.hostname === 'api.search.brave.com') {
      assert.equal(url.searchParams.get('q'), 'Avery Chen Example Robotics');
      assert.doesNotMatch(url.href, /avery%40example/i);
      assert.equal(new Headers(options?.headers).get('X-Subscription-Token'), sentinels);
      if (outcome === 'offline') throw new Error(sentinels);
      return Response.json({ results: outcome === 'none' ? [] : [candidate('a'), candidate('b'), candidate('skip', 'https://other.example/image')] });
    } else assert.equal(url.hostname, 'imgs.search.brave.com');
    return new Response(Buffer.from(png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
  } });
  try {
    const call = (method: string, input: unknown = person) => host.harness.behavior.callRpc(method, input) as Promise<any>;
    const details = await call('readPerson');
    assert.equal(details.initials, 'AC');
    assert.equal(details.avatar, null);
    assert.equal(details.bio, undefined);
    assert.match(details.href, /^\/plugins\/gtd\/people\//);
    assert.equal(details.obsidianHref, 'obsidian://open?vault=Synthetic&file=People%2FAvery%20Chen.md');
    assert.equal(requestLog.length, 0);
    await assert.rejects(call('readPerson', { ...person, id: 'Fixture/Other/Avery Chen.md' }));
    assert.equal(changes.length, 0);

    const tool = async (name: string, input: unknown) => {
      const result = await host.harness.behavior.callAgentTool(name, input, { signal: AbortSignal.timeout(5000) });
      assert.ok(typeof result !== 'string' && !result.isError);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    assert.equal((await tool('gtd_read_person', person)).obsidianHref, details.obsidianHref);
    const lookup = await tool('gtd_lookup_person_avatar', { ...person, organization: 'Example Robotics ' + email });
    assert.equal(lookup.candidates.length, 3);
    assert.equal(lookup.candidates[2].source, source('b'));
    assert.equal(changes.length, 0);
    assert.equal(requestLog.length, 2);
    const change = { ...person, expectedHash: version, operationId: randomUUID(), attachmentOperationId: randomUUID(),
      selection: { kind: 'candidate', candidateId: lookup.candidates[2].id } };
    const saved = await call('savePersonAvatar', change);
    assert.equal(saved.outcome, 'saved_locally_pending_sync');
    assert.equal(changes[0]?.base64, png);
    assert.equal(changes[0]?.source, source('b'));
    assert.equal(requestLog.at(-1)?.href, thumbnail('b'));
    assert.equal((await call('savePersonAvatar', { ...change, expectedHash: 'a'.repeat(64) })).reason, 'expired');

    outcome = 'none';
    assert.deepEqual(await call('lookupPersonAvatar'), {
      version, candidates: [], providers: { contacts: 'unsupported', gravatar: 'no_match', brave: 'no_match' },
    });
    outcome = 'offline';
    const offline = await call('lookupPersonAvatar');
    assert.equal(offline.providers.brave, 'unavailable');
    assert.equal(offline.candidates.length, 0);
    const supplied = await tool('gtd_save_person_avatar', { ...change, operationId: randomUUID(), attachmentOperationId: randomUUID(),
      selection: { kind: 'image', base64: png, source: source('supplied') } });
    assert.equal(supplied.outcome, 'saved_locally_pending_sync');
    assert.equal(changes[1]?.source, source('supplied'));
    assert.match(JSON.stringify(host.harness.inspection.logEntries), /GTD avatar_brave transport/);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /provider-api-key-private-sentinel|Avery@Example/);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('profile portraits precede other providers and only the public bio affiliation goes to Brave', async t => {
  const profile = 'https://example.org/board/avery';
  const wrong = 'https://example.org/board/jordan';
  const queried: string[] = [];
  const reads: string[] = [];
  let sparse = false;
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Fixture', braveImageKey: 'fixture' },
    sdk: { plugins: { async callRpc({ method, input }) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', name: 'Synthetic', root: 'Fixture' }], incomplete: false };
      assert.equal(method, 'readPerson');
      const references = !sparse && input && typeof input === 'object' && 'references' in input && input.references
        ? [profile + '?token=synthetic', wrong, 'https://127.0.0.1/profile'] : undefined;
      return { hash: version, properties: sparse ? {} : { bio: 'Avery Chen serves on the North Shore & District Arts Council. Private contact: avery@example.test.' },
        avatar: null, ...(references ? { references } : {}) };
    } } } });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb, {
    publicRead: async (url, kind) => {
      reads.push(url.href);
      if (kind === 'image') {
        assert.equal(url.href, 'https://example.org/avery.png');
        return { url, type: 'image/png', bytes: Buffer.from(png, 'base64') };
      }
      const name = url.href === profile ? 'Avery Chen' : 'Jordan Chen';
      const html = `<title>${name} | Board</title><script type="application/ld+json">${JSON.stringify({
        '@type': 'Person', name, image: name === 'Avery Chen' ? '/avery.png' : '/jordan.png',
      })}</script>`;
      return { url, type: 'text/html', bytes: Buffer.from(html) };
    },
    avatarFetch: async input => {
      queried.push(new URL(input.toString()).searchParams.get('q')!);
      throw new Error('private provider detail');
    },
  });
  const page = await host.harness.behavior.callRpc('readPerson', person) as any;
  assert.match(page.bio, /North Shore & District Arts Council/);
  assert.equal(page.photoContext, 'North Shore & District Arts Council');
  const found = await host.harness.behavior.callRpc('lookupPersonAvatar', person) as any;
  assert.deepEqual(found.candidates.map(({ provider, source }: any) => [provider, source]), [['profile', profile]]);
  assert.equal(found.providers.brave, 'unavailable');
  assert.deepEqual(queried, ['Avery Chen North Shore & District Arts Council']);
  assert.deepEqual(reads.sort(), [profile, wrong, 'https://example.org/avery.png'].sort());
  await host.harness.behavior.callRpc('lookupPersonAvatar', { ...person, organization: '' });
  assert.equal(queried.at(-1), 'Avery Chen');
  sparse = true;
  const sparseResults = await host.harness.behavior.callRpc('lookupPersonAvatar', person) as any;
  assert.deepEqual(sparseResults.candidates, []);
  assert.equal(sparseResults.providers.gravatar, 'no_email');
  assert.equal(queried.at(-1), 'Avery Chen');
  assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /private provider detail|example\.test/);
  for (const url of ['http://example.org', 'https://user@example.org', 'https://localhost', 'https://[::ffff:127.0.0.1]', 'https://example.org:444'])
    assert.equal(publicTarget(url), null);
});

test('a bio draft uses exact note evidence, only approval writes, and an intervening edit invalidates approval', async t => {
  const profile = 'https://example.org/board/avery';
  const original = 'Avery serves on the North Shore Arts Council.';
  const proposed = 'Avery Chen is a director on the North Shore Arts Council.';
  const approved = 'Avery Chen is a director of the North Shore Arts Council.';
  let bio = original;
  let hash = version;
  let evidence: 'draft' | 'insufficient_evidence' | 'unavailable' = 'draft';
  let writes = 0;
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Fixture' },
    sdk: { plugins: { async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', name: 'Synthetic', root: 'Fixture' }], incomplete: false };
      assert.equal(input.path, person.id);
      if (method === 'readPerson') return { hash, properties: { bio, email: 'private@example.test' }, avatar: null,
        ...(input.references ? { references: [profile] } : {}) };
      assert.equal(method, 'savePersonBio');
      if (input.expectedHash !== hash) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
      assert.equal(input.bio, approved);
      writes++;
      bio = input.bio;
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    } } } });
  t.after(() => host.harness.lifecycle.dispose());
  await plugin(host.bb, { researchBio: async seed => {
    assert.deepEqual(seed, { name: 'Avery Chen', affiliation: 'North Shore Arts Council', references: [profile] });
    if (evidence === 'unavailable') throw new Error('private account response');
    return evidence === 'draft' ? { outcome: 'draft', text: proposed, sources: [{ title: 'Council board', url: profile }] } : { outcome: evidence };
  } });
  const call = (method: string, input: unknown = person) => host.harness.behavior.callRpc(method, input) as Promise<any>;
  const draft = await call('draftPersonBio');
  assert.equal(draft.text, proposed);
  assert.equal(draft.sources[0].url, profile);
  assert.equal((await call('readPerson')).bio, original);
  assert.equal(writes, 0);
  hash = 'a'.repeat(64);
  const save = { ...person, draftId: draft.draftId, text: approved, operationId: randomUUID() };
  assert.equal((await call('savePersonBio', save)).reason, 'changed');
  assert.equal((await call('savePersonBio', save)).reason, 'expired');
  assert.equal(writes, 0);
  evidence = 'insufficient_evidence';
  assert.deepEqual(await call('draftPersonBio'), { outcome: evidence });
  evidence = 'unavailable';
  assert.deepEqual(await call('draftPersonBio'), { outcome: evidence });
  assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /private account response/);
  evidence = 'draft';
  const review = () => host.harness.behavior.callAgentTool('gtd_draft_person_bio', person, { signal: AbortSignal.timeout(5000) });
  const interaction = async () => {
    for (let tries = 0; tries < 30; tries++) {
      const form = host.harness.inspection.pendingInteractions[0];
      if (form) return form;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Expected an approval form');
  };
  const cancelled = review();
  const form = await interaction();
  assert.deepEqual(form.payload, { text: proposed, sources: [{ title: 'Council board', url: profile }] });
  host.harness.behavior.cancelInteraction(form.id);
  await cancelled;
  assert.equal(writes, 0);
  const confirmed = review();
  host.harness.behavior.submitInteraction((await interaction()).id, approved);
  await confirmed;
  assert.equal(writes, 1);
  assert.equal((await call('readPerson')).bio, approved);
});
