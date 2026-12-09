import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { panelHref, recordDestination, readRoute } from '../app-routes.ts';
import { publicTarget } from '../core/person-profile.ts';
import { Installation } from '../features/support/installation.ts';

const person = { source: 'vault', id: 'People/Avery Chen.md' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=';
const email = 'Avery@Example.test';
const version = 'b'.repeat(64);
/**
 * An installation that has imported and copied one person, Avery Chen, whose People note Obsidian answers with `rpc`.
 * Every other call goes to the synthetic vault.
 */
async function withAvery(rpc: (method: string, input: any) => unknown, options: ConstructorParameters<typeof Installation>[0] = {}) {
  const installation = new Installation({ ...options, rpc: ({ method, input }) =>
    method === 'vaultLocations' || input?.path === person.id && ['readPerson', 'savePersonAvatar', 'savePersonBio'].includes(method)
      ? rpc(method, input) : undefined });
  installation.folders.push('People');
  installation.notes.set(person.id, '');
  await installation.imported();
  return installation;
}

test('exact People routes preserve vault and note identity', () => {
  const id = 'Fixture/People/Avery 陳 % #.md';
  assert.deepEqual(readRoute('people', recordDestination('people', 'one', id).subPath),
    { kind: 'person', record: { source: 'one', id } });
});

test('People directory and reverse relationships share the configured vault, Person IDs and exact note paths', async t => {
  const person = { source: 'vault', id: 'People/Avery Chen.md' };
  const area = 'Areas/Learning.md';
  const home = 'Areas/Home.md';
  const project = 'Projects/Done/Build a bench.md';
  const nested = 'People/Avery Chen/Meeting notes.md';
  const jo = 'People/Jo Example.md';
  const taylor = 'People/Taylor Example.md';
  const wrongPath = 'Areas/Support/Avery Chen.md';
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  const table = (rows: string) => `## Relationships\n\n| Person | Role |\n| --- | --- |\n${rows}\n`;
  installation.folders.push('People', 'People/Avery Chen', 'Areas/Support');
  installation.notes.set(area, table('| [[People/Avery Chen\\|Avery]] | Coordinator |'));
  installation.notes.set(home, '## Relationships\n\n');
  installation.notes.set(wrongPath, '');
  installation.notes.set(person.id, `---\nname: Avery Chen\norganisation: Workshop\nemail: private@example.test\n---\n`);
  for (const path of [nested, jo, taylor]) installation.notes.set(path, '');
  installation.project(project, table('| [[People/Jo Example]] | Trainer |') + '\n## TODO\n\n', { area: [area, home] });
  await installation.imported();
  const ids = Object.fromEntries((await installation.host.harness.behavior.callRpc('listAreas', {}) as { areas: { id: string; notePath: string }[] })
    .areas.map(row => [row.notePath, row.id]));
  const host = installation.host;
  const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const tool = async (name: string, input: unknown) => {
    const result = await host.harness.behavior.callAgentTool(name, input, { signal: AbortSignal.timeout(5000) });
    assert.ok(typeof result !== 'string' && !result.isError);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  const directory = await call('listPeople', {}) as { people: { id: string; notePath: string }[] };
  const personId = (path: string) => directory.people.find(row => row.notePath === path)!.id;
  assert.deepEqual(directory, { source: 'vault', nextOffset: null, people: [
    { id: personId(person.id), notePath: person.id, name: 'Avery Chen', organization: 'Workshop' },
    { id: personId(jo), notePath: jo, name: 'Jo Example' }, { id: personId(taylor), notePath: taylor, name: 'Taylor Example' }] });
  for (const row of directory.people) assert.match(row.id, /^person-[0-9a-f-]{36}$/);
  assert.deepEqual(await tool('gtd_list_people', {}), directory);
  // An Area is named by its GTD ID; the path it had still finds it. Its people include those on its Projects.
  const learning = { area: { source: person.source, id: ids[area] } };
  const filtered = { ...directory, people: directory.people.slice(0, 2) };
  assert.deepEqual(await call('listPeople', learning), filtered);
  assert.deepEqual(await call('listPeople', { area: { source: person.source, id: area } }), filtered);
  assert.deepEqual(await tool('gtd_list_people', learning), filtered);
  assert.deepEqual(await call('listPeople', { ...learning, offset: 1 }), { ...filtered, people: [directory.people[1]] });
  assert.deepEqual(await call('listPeople', { area: { source: person.source, id: ids[home] } }), { ...directory, people: [directory.people[1]] });
  await assert.rejects(call('listPeople', { area: { source: 'another-vault', id: ids[area] } }));
  // Action text People links resolve only to notes directly in the People folder, to their Person.
  assert.deepEqual(await call('resolvePeople', { links: ['People/Avery Chen', 'People/jo example', 'People/Jo Example', 'People/Avery Chen/Meeting notes', 'People/Nobody', 'Areas/Learning'] }), {
    source: 'vault', people: [
      { link: 'People/Avery Chen', id: personId(person.id), name: 'Avery Chen', href: panelHref(recordDestination('people', 'vault', personId(person.id))) },
      { link: 'People/Jo Example', id: personId(jo), name: 'Jo Example', href: panelHref(recordDestination('people', 'vault', personId(jo))) },
    ] });
  for (const method of ['readPerson', 'readPersonPortrait', 'listPersonRelationships'])
    await assert.rejects(call(method, { ...person, id: nested }));
  // A person is found by ID or by their note path, and the page links by ID.
  assert.equal((await call('readPerson', { ...person, id: personId(person.id) }) as { href: string }).href,
    panelHref(recordDestination('people', 'vault', personId(person.id))));
  assert.deepEqual(await call('readPerson', person), await call('readPerson', { ...person, id: personId(person.id) }));
  const relationships = { relationships: [{ kind: 'area', id: ids[area], title: 'Learning', role: 'Coordinator' }] };
  assert.deepEqual(await call('listPersonRelationships', person), relationships);
  assert.deepEqual(await call('listPersonRelationships', { ...person, id: personId(person.id) }), relationships);
  assert.deepEqual(await tool('gtd_list_person_relationships', person), relationships);
  const { projects } = await installation.tool('gtd_list_projects', { status: 'all' }) as { projects: { id: string; title: string }[] };
  const projectId = projects.find(row => row.title === 'Build a bench')!.id;
  assert.deepEqual(await call('listPersonRelationships', { ...person, id: jo }), {
    relationships: [{ kind: 'project', id: projectId, title: 'Build a bench', role: 'Trainer' }],
  });
  assert.match(projectId, /^project-/);
  assert.deepEqual(await call('listPersonRelationships', { ...person, id: taylor }), { relationships: [] });
  await assert.rejects(call('listPersonRelationships', { ...person, id: wrongPath }));
  // People are shown from GTD's copy, the same with Obsidian offline.
  const shown = await Promise.all([call('listPeople', {}), call('resolvePeople', { links: ['People/Avery Chen'] }), call('readPerson', person),
    call('readPersonPortrait', person), call('listPersonRelationships', person)]);
  installation.offline = true;
  assert.deepEqual(await Promise.all([call('listPeople', {}), call('resolvePeople', { links: ['People/Avery Chen'] }), call('readPerson', person),
    call('readPersonPortrait', person), call('listPersonRelationships', person)]), shown);
  // A person whose note has gone is still shown from their copy, marked in the panel and the tools.
  installation.offline = false;
  installation.notes.delete(taylor);
  await host.harness.behavior.runSchedule('production-action-delivery');
  await installation.projected();
  const gone = { ...person, id: personId(taylor) };
  assert.deepEqual((await call('listPeople', {}) as { people: unknown[] }).people[2],
    { id: personId(taylor), notePath: taylor, name: 'Taylor Example', noteMissing: true });
  const page = await call('readPerson', gone) as { noteMissing?: true; obsidianHref?: string };
  assert.deepEqual([page.noteMissing, page.obsidianHref], [true, undefined]);
  assert.equal((await tool('gtd_read_person', gone)).noteMissing, true);
  assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /Avery Chen|private@example/);
});

test('UI and agent can review candidates or supply an image using the same exact People note boundary', async () => {
  const requestLog: URL[] = [];
  const changes: Record<string, unknown>[] = [];
  const sentinels = 'provider-api-key-private-sentinel';
  let outcome: 'multiple' | 'none' | 'offline' = 'multiple';
  const contact = { name: 'Avery Chen', organization: 'Example Robotics', email };
  let avatar: { path: string; mime: string; base64: string; source?: string } | null = null;
  const thumbnail = (id: string) => `https://imgs.search.brave.com/image/${id}`;
  const source = (id: string) => `https://example.org/${id}`;
  const candidate = (id: string, src = thumbnail(id)) => ({ title: 'Avery Chen', url: source(id), thumbnail: { src } });
  const installation = await withAvery((method, input) => {
    if (method === 'vaultLocations') return { vaults: [{ id: 'vault', name: 'Synthetic', root: '' }], incomplete: false };
    assert.equal(input.vaultId, person.source);
    assert.equal(input.root, '');
    if (method === 'readPerson') return { hash: avatar ? 'c'.repeat(64) : version, properties: contact, avatar };
    assert.equal(method, 'savePersonAvatar');
    changes.push(input);
    avatar = { path: 'People/avatar.png', mime: 'image/png', base64: input.base64, ...(input.source ? { source: input.source } : {}) };
    return { operationId: input.operationId, attachmentOperationId: input.attachmentOperationId, attachmentPath: avatar.path,
      outcome: 'saved_locally_pending_sync' };
  }, { settings: { braveImageKey: sentinels }, dependencies: { avatarFetch: async (input, options) => {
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
  } } });
  const host = installation.host;
  try {
    const call = (method: string, input: unknown = person) => host.harness.behavior.callRpc(method, input) as Promise<any>;
    const details = await call('readPerson');
    assert.equal(details.initials, 'AC');
    assert.equal(details.avatar, null);
    assert.equal(details.bio, undefined);
    assert.match(details.href, /^\/plugins\/gtd\/people\//);
    assert.equal(details.obsidianHref, 'obsidian://open?vault=Synthetic&file=People%2FAvery%20Chen.md');
    assert.equal(requestLog.length, 0);
    await assert.rejects(call('readPerson', { ...person, id: 'Other/Avery Chen.md' }));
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
    // The page shows the saved photo at once, from the copy, with the version the save left the note at.
    installation.offline = true;
    const after = await call('readPerson');
    assert.deepEqual([after.avatar?.base64, after.avatar?.source, after.version], [png, source('b'), 'c'.repeat(64)]);
    assert.deepEqual(await call('readPersonPortrait'), { mime: 'image/png', base64: png });
    installation.offline = false;
    assert.equal(changes[0]?.base64, png);
    assert.equal(changes[0]?.source, source('b'));
    assert.equal(requestLog.at(-1)?.href, thumbnail('b'));
    assert.equal((await call('savePersonAvatar', { ...change, expectedHash: 'a'.repeat(64) })).reason, 'expired');

    outcome = 'none';
    assert.deepEqual(await call('lookupPersonAvatar'), {
      version: 'c'.repeat(64), candidates: [], providers: { contacts: 'unsupported', gravatar: 'no_match', brave: 'no_match' },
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
  const installation = await withAvery((method, input) => {
    if (method === 'vaultLocations') return { vaults: [{ id: 'vault', name: 'Synthetic', root: '' }], incomplete: false };
    assert.equal(method, 'readPerson');
    const references = !sparse && input && typeof input === 'object' && 'references' in input && input.references
      ? [profile + '?token=synthetic', wrong, 'https://127.0.0.1/profile'] : undefined;
    return { hash: version, properties: sparse ? {} : { bio: 'Avery Chen serves on the North Shore & District Arts Council. Private contact: avery@example.test.' },
      avatar: null, ...(references ? { references } : {}) };
  }, { settings: { braveImageKey: 'fixture' }, dependencies: {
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
  } });
  const host = installation.host;
  t.after(() => host.harness.lifecycle.dispose());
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
  const installation = await withAvery((method, input) => {
      if (method === 'vaultLocations') return { vaults: [{ id: 'vault', name: 'Synthetic', root: '' }], incomplete: false };
      if (method === 'readPerson') return { hash, properties: { bio, email: 'private@example.test' }, avatar: null,
        ...(input.references ? { references: [profile] } : {}) };
      assert.equal(method, 'savePersonBio');
      if (input.expectedHash !== hash) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
      assert.equal(input.bio, approved);
      writes++;
      bio = input.bio;
      hash = 'c'.repeat(64);
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }, { dependencies: { researchBio: async seed => {
    assert.deepEqual(seed, { name: 'Avery Chen', affiliation: 'North Shore Arts Council', references: [profile] });
    if (evidence === 'unavailable') throw new Error('private account response');
    return evidence === 'draft' ? { outcome: 'draft', text: proposed, sources: [{ title: 'Council board', url: profile }] } : { outcome: evidence };
  } } });
  let host = installation.host;
  t.after(() => host.harness.lifecycle.dispose());
  const call = (method: string, input: unknown = person) => host.harness.behavior.callRpc(method, input) as Promise<any>;
  const draft = await call('draftPersonBio');
  assert.equal(draft.text, proposed);
  assert.equal(draft.sources[0].url, profile);
  assert.equal((await call('readPerson')).bio, original);
  assert.equal(writes, 0);
  hash = 'a'.repeat(64);
  const save = { ...person, draftId: draft.draftId, text: approved, operationId: randomUUID() };
  assert.equal((await call('savePersonBio', save)).reason, 'changed');
  // A save refused because the note changed brings the copy up to the note.
  assert.equal((await call('readPerson')).version, hash);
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
  // The saved bio shows at once, from the copy, and after a restart with Obsidian offline.
  installation.offline = true;
  assert.deepEqual([(await call('readPerson')).bio, (await call('readPerson')).version], [approved, 'c'.repeat(64)]);
  await installation.restart();
  host = installation.host;
  assert.equal((await host.harness.behavior.callRpc('readPerson', person) as any).bio, approved);
});

test('a vault inside a folder: the scheduled pass follows the People folder and checks note versions', async t => {
  const checked: string[] = [];
  const installation = new Installation({ settings: { vaultId: 'vault/Life', projectsFolder: 'Projects', areasFolder: 'Areas' }, rpc: ({ method, input }) => {
    if (method === 'vaultLocations') return { vaults: [{ id: 'vault', root: 'Life', name: 'Synthetic' }], incomplete: false };
    if (method === 'noteEvidence' && input?.reportMissing && String(input.path).startsWith('Life/People/')) checked.push(input.path);
    return undefined;
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders = ['Life', 'Life/People', 'Life/Projects', 'Life/Areas'];
  installation.notes.set('Life/People/Avery Chen.md', '# Avery Chen\n');
  await installation.imported();
  const names = async () => ((await installation.host.harness.behavior.callRpc('listPeople', {})) as { people: { name: string }[] })
    .people.map(row => row.name);
  assert.deepEqual(await names(), ['Avery Chen']);
  // The first pass after a start checks every followed note's version.
  assert.deepEqual(checked, ['Life/People/Avery Chen.md']);
  installation.notes.set('Life/People/Jo Example.md', '# Jo Example\n');
  await installation.host.harness.behavior.runSchedule('production-action-delivery');
  await installation.projected();
  assert.deepEqual(await names(), ['Avery Chen', 'Jo Example']);
});
