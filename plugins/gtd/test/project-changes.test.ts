import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Installation } from '../features/support/installation.ts';
import { leadingEmoji, parseProjectEmoji } from '../core/project-emoji.ts';

const source = 'vault';

test('accepts one Unicode emoji, including variation selectors and composite emoji', () => {
  for (const value of ['🅿️', '👩🏽‍🚀', '🇨🇦', '1️⃣']) {
    assert.equal(parseProjectEmoji(` ${value}\n`), value);
    assert.equal(leadingEmoji(`${value}Project`), value);
  }
  for (const value of ['🅿️🚗', 'Parking 🅿️', '`🅿️`', 'A', '1', '🅿️​']) assert.equal(parseProjectEmoji(value), undefined);
});

test('the emoji tool and commands prefix an imported Project, skip prefixed titles and leave deferred titles alone', async t => {
  const calls: string[] = [];
  const installation = new Installation({ dependencies: { chooseEmoji: async title => { calls.push(title); return '🅿️'; } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.notes.set('Areas/Work.md', '## TODO\n\n');
  const example = installation.project('Projects/Example.md');
  installation.project('Projects/🧰 Tune the toolbox.md');
  const second = installation.project('Projects/Second fixture.md');
  installation.project('Projects/Deferred/First fixture.md', '## TODO\n\n', { 'defer-until': '2099-01-01' });
  await installation.imported();
  const title = async (id: string) => (await installation.tool('gtd_list_projects', { status: 'all' }))
    .projects.find((project: { id: string }) => project.id === id)?.title;

  assert.equal((await installation.tool('gtd_prefix_project_emoji', { source, id: 'Areas/Work.md' })).state, 'blocked');
  assert.deepEqual(await installation.cli('prefix-project-emoji', '--source', source, '--id', example, '--json'), { state: 'renamed', id: example });
  assert.equal(await title(example), '🅿️ Example');
  assert.deepEqual(await installation.tool('gtd_prefix_project_emoji', { source, id: example }), { state: 'skipped', id: example });
  assert.deepEqual(calls, ['Example']);

  assert.deepEqual(await installation.cli('prefix-active-projects', '--limit', '1', '--json'), { results: [{ state: 'renamed', id: second }] });
  assert.equal(await title(second), '🅿️ Second fixture');
  assert.equal((await installation.tool('gtd_list_projects', { status: 'all' })).projects
    .filter((project: { title: string }) => !leadingEmoji(project.title)).map((project: { title: string }) => project.title).join(), 'First fixture');
});

test('invalid or unavailable model output leaves a usable project and logs only the failure category', async t => {
  const sentinel = 'PRIVATE_MODEL_RESPONSE';
  const installation = new Installation({ dependencies: { chooseEmoji: async title => {
    if (title === 'Review meter') throw new Error(sentinel);
    return `${sentinel} 🅿️`;
  } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  await installation.imported();
  for (const title of ['Review meter', 'Renew meter']) {
    const result = await installation.tool('gtd_create_project_note', { source, id: `Projects/${title}.md`, text: '', operationId: randomUUID() });
    assert.equal(result.state, 'created');
    assert.equal((await installation.tool('gtd_list_projects', { status: 'all' })).projects
      .find((project: { id: string }) => project.id === result.id)?.title, title);
  }
  const logs = JSON.stringify(installation.host.harness.inspection.logEntries);
  assert.match(logs, /GTD project_emoji model unavailable/);
  assert.doesNotMatch(logs, /PRIVATE_MODEL_RESPONSE|Renew meter|Review meter/);
});

test('Area browsing lists exact note and folder targets one level at a time', async t => {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders.push('Areas/Work');
  installation.notes.set('Areas/Work.md', '## TODO\n\n');
  installation.notes.set('Areas/Work/Example.md', '## TODO\n\n');
  await installation.imported();
  assert.deepEqual((await installation.tool('gtd_browse_area_targets', {})).entries,
    [{ path: 'Areas/Work', kind: 'folder' }, { path: 'Areas/Work.md', kind: 'note' }]);
  assert.deepEqual((await installation.tool('gtd_browse_area_targets', { folder: 'Areas/Work' })).entries,
    [{ path: 'Areas/Work/Example.md', kind: 'note' }]);
  const outside = await installation.host.harness.behavior.callAgentTool('gtd_browse_area_targets', { folder: 'Projects' });
  assert.ok(typeof outside !== 'string' && outside.isError);
  assert.match((outside.content[0] as { text: string }).text, /inside the configured Areas folder/);
});

test('panel completion archives the linked thread and can finish after an archive failure', async t => {
  const threadId = 'thr_000test123';
  const archived = new Set<string>();
  let failArchive = true;
  const installation: Installation = new Installation({ sdk: { threads: {
    async list({ offset, archived: listArchived }: { offset?: number; archived?: boolean } = {}) {
      return offset ? [] : [...installation.links.keys()].filter(id => archived.has(id) === !!listArchived).map(id => ({ id }));
    },
    async experimental_listPluginMetadata({ threadIds }: { threadIds?: string[] } = {}) {
      return { threads: [...installation.links].filter(([id]) => !threadIds || threadIds.includes(id))
        .map(([id, project]) => ({ threadId: id, metadata: { project: { source, id: project } } })) };
    },
    async getPluginMetadata({ threadId: id }: { threadId: string }) { return { project: { source, id: installation.links.get(id)! } }; },
    async archive({ threadId: id }: { threadId: string }) {
      if (failArchive) throw new Error('PRIVATE_ARCHIVE_SENTINEL');
      archived.add(id);
      return { archivedThreadIds: [id] };
    },
    async get({ threadId: id }: { threadId: string }) { return { id, archivedAt: archived.has(id) ? Date.now() : null }; },
  } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const id = installation.project('Projects/Example.md');
  // BB's metadata held the link before GTD imported it.
  installation.links.set(threadId, id);
  await installation.imported();

  let result = await installation.host.harness.behavior.callRpc('changeProject', { source, id, change: { kind: 'done' } }) as { state: string; movedToDone?: true };
  assert.equal(result.state, 'partial');
  assert.equal(result.movedToDone, true);
  assert.equal(archived.has(threadId), false);
  failArchive = false;
  result = await installation.host.harness.behavior.callRpc('changeProject', { source, id, change: { kind: 'done' } }) as typeof result;
  assert.equal(result.state, 'done');
  assert.equal(archived.has(threadId), true);
  assert.equal((await installation.tool('gtd_list_projects', { status: 'done' })).projects[0]?.id, id);
  assert.doesNotMatch(JSON.stringify(installation.host.harness.inspection.logEntries), /PRIVATE_ARCHIVE_SENTINEL/);
});
