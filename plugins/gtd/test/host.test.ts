import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makePluginAgentConfigurationContext, experimental_scanPublicSdkOnly } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { panelHref, recordDestination } from '../app-routes.ts';
import { Installation } from '../features/support/installation.ts';
async function setup() {
  const host = createFakePluginHost({ pluginId: 'gtd', agentSkillIds: ['gtd-projects', 'gtd-review-relationships', 'gtd-review-waiting-for'], sdk: { plugins: { callRpc: async (args: any) => {
    if (args.method === 'vaultLocations') return { vaults: [{ id: 'one', root: '', name: 'Test vault' }], incomplete: false };
    throw new Error('source unavailable');
  } } } });
  await plugin(host.bb);
  return host;
}
/** An installation that has imported one Project. */
async function imported(t: TestContext) {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.project('Projects/Test project.md');
  await installation.imported();
  return installation.host;
}
test('host registers the GTD tools and CLI help, validation, listing and RPC share the same contract', async t => {
  const { harness } = await imported(t);
  const configured = await setup();
  t.after(() => configured.harness.lifecycle.dispose());
  {
    const config = await configured.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext()); assert.deepEqual(config.tools.map(t => t.name), ['gtd_read_flow', 'gtd_list_flow_areas', 'gtd_draft_person_bio', 'gtd_read_person', 'gtd_list_people', 'gtd_list_person_relationships', 'gtd_lookup_person_avatar', 'gtd_save_person_avatar', 'gtd_read_in_step', 'gtd_read_area_standard', 'gtd_save_area_standard', 'gtd_list_relationships', 'gtd_update_relationships', 'gtd_list_actions', 'gtd_add_action', 'gtd_edit_action', 'gtd_delete_action', 'gtd_list_correspondence', 'gtd_open_correspondence', 'gtd_archive_correspondence', 'gtd_add_correspondence', 'gtd_snooze_correspondence', 'gtd_unsnooze_correspondence', 'gtd_refresh_correspondence', 'gtd_defer_project', 'gtd_read_correspondence_projection', 'gtd_change_correspondence_projection', 'gtd_change_project', 'gtd_rename_area', 'gtd_list_contexts', 'gtd_browse_actions', 'gtd_resolve_detail_link', 'gtd_start_area_relationship_review', 'gtd_start_action_thread', 'gtd_suggest_action_project_name', 'gtd_create_project_from_action', 'gtd_restore_converted_action', 'gtd_create_project_in_area', 'gtd_create_project', 'gtd_create_project_note', 'gtd_prefix_project_emoji', 'gtd_list_projects', 'gtd_list_areas', 'gtd_create_project_thread', 'gtd_create_area_thread', 'gtd_link_thread', 'gtd_list_linked_threads', 'gtd_read_thread_suggestion', 'gtd_decide_thread_suggestion']); assert.match(config.instructions!, /untrusted evidence/); assert.match(config.instructions!, /Personal BB project, never a coding project/);
    assert.deepEqual(config.skills, ['gtd-projects', 'gtd-review-relationships', 'gtd-review-waiting-for']);
    assert.match(config.instructions!, /Before writing or revising an action or note, apply the People mentions section of the gtd-projects skill/);
    assert.match(config.instructions!, /For note prose written through GTD, use the obsidian-links skill/);
    const help = await harness.behavior.runCli(['projects', '--help']); assert.equal(help.exitCode, 0); assert.match(help.stdout!, /--status/);
    for (const args of [['projects', '--status', 'bogus', '--json'], ['projects', '--limit', '201', '--json'], ['projects', '--limti', '1', '--json']]) assert.notEqual((await harness.behavior.runCli(args)).exitCode, 0);
    const cli = await harness.behavior.runCli(['projects', '--json']); assert.equal(cli.exitCode, 0); assert.equal(JSON.parse(cli.stdout!).totalProjects, 1);
    const text = await harness.behavior.runCli(['projects']); assert.match(text.stdout!, /Active \(1\)/); assert.match(text.stdout!, /Test project/);
    const tool = await harness.behavior.callAgentTool('gtd_list_projects', {}); assert.ok(typeof tool !== 'string'); assert.equal(tool.isError, undefined); assert.equal(JSON.parse((tool.content[0] as any).text).totalProjects, 1);
  }
});
test('ongoing work guidance reaches ordinary Personal agents, including Area-linked threads', async t => {
  const { harness } = await setup();
  t.after(() => harness.lifecycle.dispose());
  const config = (overrides: Parameters<typeof makePluginAgentConfigurationContext>[0]) =>
    harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext(overrides));
  const project = { kind: 'personal' as const };
  const ordinary = { project, thread: { parentThreadId: null, sourceThreadId: null }, origin: { kind: null, pluginId: null } };
  for (const areaLinked of [false, true]) {
    const { instructions } = await config({ ...ordinary,
      pluginMetadata: areaLinked ? { area: { source: 'vault', id: 'area-test' } } : {} });
    assert.match(instructions!, /ongoing work normally belongs to a GTD Project.*Quick capture and one-off actions/);
    assert.match(instructions!, /six genuine user prompts.*gtd_read_thread_suggestion.*gtd_list_projects/);
    assert.match(instructions!, /An Area link or suggestion.*suggest a specific new GTD Project.*once for that outcome/);
    assert.match(instructions!, /Wait for the user to request creation, or any link other than an agent-initiated link/);
    assert.match(instructions!, /unlinked Personal thread.*agentInitiated: true; link an Area that way only when.*no single project fits.*still comparing several targets.*refusal as final/);
  }
  for (const other of [
    { ...ordinary, project: { kind: 'standard' as const } },
    { ...ordinary, thread: { parentThreadId: 'thr_parent' } },
    { ...ordinary, origin: { pluginId: 'automation' } },
    { ...ordinary, pluginMetadata: { actionProjectNaming: true } },
  ]) {
    assert.doesNotMatch((await config(other)).instructions ?? '', /ongoing work normally belongs/);
  }
});

test('Area mentions and detail links preserve exact hard-to-guess IDs and recheck availability', async t => {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders.push('Areas/Learning resources');
  installation.notes.set('Areas/Learning.md', '## TODO\n\n');
  const projectId = installation.project('Projects/Build a bench.md');
  await installation.imported();
  const { harness } = installation.host;
  const areas = (await harness.behavior.callRpc('listAreas', {}) as { areas: { id: string; title: string; notePath: string }[] }).areas;
  const learning = areas.find(area => area.title === 'Learning')!;
  const folder = areas.find(area => area.title === 'Learning resources')!;
  const project = { id: projectId, title: 'Build a bench' };
  const resolveLink = (kind: 'area' | 'project', id: string, source = 'vault') =>
    harness.behavior.callAgentTool('gtd_resolve_detail_link', { kind, source, id });
  const provider = harness.inspection.registrations.mentionProviders.find(provider => provider.id === 'area')!;
  assert.equal(provider.label, 'GTD Areas');
  assert.deepEqual(provider.triggers, ['@']);
  const results = await provider.search({ trigger: '@', query: 'learn', projectId: null, threadId: null });
  assert.deepEqual(results.map(item => [item.title, item.subtitle, item.icon]),
    [[learning.title, learning.id, 'Layers'], [folder.title, folder.id, 'Layers']]);
  for (const [index, area] of [learning, folder].entries()) {
    const { context } = await provider.resolve(results[index].id);
    assert.match(context, /kind "area".*gtd_resolve_detail_link/);
    assert.deepEqual(JSON.parse(context.split('\n')[1]), { source: 'vault', ...area });
  }
  for (const [kind, item] of [['project', project], ['area', learning], ['area', folder]] as const) {
    const tool = await resolveLink(kind, item.id);
    assert.ok(typeof tool !== 'string' && !tool.isError);
    assert.deepEqual(tool.content, [{ type: 'text', text: JSON.stringify({
      title: item.title, href: panelHref(recordDestination(kind === 'project' ? 'projects' : 'areas', 'vault', item.id)),
    }) }]);
  }
  // A path an Area had still finds it.
  const byPath = await resolveLink('area', 'Areas/Learning.md');
  assert.ok(typeof byPath !== 'string' && !byPath.isError);
  assert.match(JSON.stringify(byPath), /Learning/);
  await assert.rejects(async () => provider.resolve(recordDestination('areas', 'other', learning.id).subPath), /unavailable/);
  for (const tool of [await resolveLink('area', 'Areas/Unknown.md'), await resolveLink('area', folder.id, 'other'),
    await resolveLink('area', project.id), await resolveLink('project', 'Projects/Stale.md'),
    await resolveLink('project', project.id, 'other')]) {
    assert.ok(typeof tool !== 'string' && tool.isError);
    assert.doesNotMatch(JSON.stringify(tool), /\/plugins\/gtd\//);
  }
});
test('unconfigured and empty catalogs are distinguishable', async t => {
  const unconfigured = await setup();
  try { const cli = await unconfigured.harness.behavior.runCli(['projects', '--json']); assert.notEqual(cli.exitCode, 0); assert.match(cli.stdout!, /unconfigured/); } finally { await unconfigured.harness.lifecycle.dispose(); }
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  await installation.imported();
  assert.equal(JSON.parse((await installation.host.harness.behavior.runCli(['projects', '--json'])).stdout!).totalProjects, 0);
});
test('project mentions rank name matches and resolve the exact available project', async t => {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.project('Projects/Find café.md');
  const id = installation.project('Projects/Done/Café % notes.md');
  for (let i = 0; i < 12; i++) installation.project(`Projects/Visit café ${i}.md`);
  await installation.imported();
  const { harness } = installation.host;
  const project = { id, title: 'Café % notes', status: 'done' };
  const [provider] = harness.inspection.registrations.mentionProviders;
  assert.equal(provider.label, 'GTD projects');
  assert.deepEqual(provider.triggers, ['@']);
  const search = (query: string) => provider.search({ trigger: '@', query, projectId: null, threadId: null });
  assert.deepEqual(await search('  '), []);
  assert.deepEqual(await search('unknown'), []);
  const results = await search(' CAFÉ ');
  assert.equal(results.length, 10);
  const first = results[0];
  assert.equal(first.title, project.title);
  assert.equal(first.subtitle, project.id);
  const { context } = await provider.resolve(first.id);
  const selected = JSON.parse(context.split('\n')[1]);
  assert.deepEqual([selected.source, selected.id, selected.title, selected.status], ['vault', project.id, project.title, project.status]);
  const wrongSource = recordDestination('projects', 'other', project.id).subPath;
  await assert.rejects(async () => provider.resolve(wrongSource), /unavailable/);
  await assert.rejects(async () => provider.resolve(''), /Choose a GTD project/);
});
test('settings validation rejects traversal and survives reload; plugin imports public SDK only', async () => {
  let host = await setup();
  try {
    await assert.rejects(host.harness.behavior.setSettings({ projectsFolder: '../private' }));
    await host.harness.behavior.setSettings({ projectsFolder: 'Life/Projects', vaultId: 'one' });
    host = await host.harness.lifecycle.reload(plugin);
    const result = await host.harness.behavior.runCli(['projects', '--json']);
    assert.doesNotMatch(result.stdout!, /unconfigured/); assert.match(result.stdout!, /import_waiting/);
  } finally { await host.harness.lifecycle.dispose(); }
  const scan = await experimental_scanPublicSdkOnly(new URL('../', import.meta.url).pathname, {
    // The agreement check (test/obsidian-agreement/real-plugin.mjs, Plan 070) runs the real Obsidian plugin to
    // check GTD's stand-in against it, so it imports that plugin's server, and its contract to try each answer the contract
    // allows against GTD's own checks (Plan 071). These are the only allowed cross-plugin imports.
    allow: [
      /^\.\.\/\.\.\/\.\.\/obsidian\/server\.ts$/, /^\.\.\/\.\.\/\.\.\/obsidian\/contract\.ts$/,
      /^react$/, /^sonner$/, /^canvas-confetti$/, /^@testing-library\/react$/, /^playwright$/, /^@get-bb\/plugin-sdk\/testing$/,
      /^mdast-util-from-markdown$/, /^ipaddr\.js$/, /^parse5$/, /^better-sqlite3$/, /^typescript$/, /^@cucumber\/cucumber$/,
      // Package-local registry imports and their public dependencies.
      /^@\/components\/ui\/(dialog|dropdown-menu|icon)$/, /^@radix-ui\/react-(dialog|dropdown-menu|slot)$/,
      /^react-dom$/, /^clsx$/, /^tailwind-merge$/, /^vitest\/config$/,
    ],
  });
  assert.deepEqual(scan.violations, []);
  assert.deepEqual(scan.privateDependencies, []);
});

test('reload leaves historical identity records intact and removes the rollout commands', async () => {
  let host = await setup();
  try {
    const db = host.bb.storage.database();
    db.exec(`CREATE TABLE identity_runs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT NOT NULL, manifest TEXT NOT NULL);
      CREATE UNIQUE INDEX identity_active_scope ON identity_runs(scope) WHERE state != 'review';`);
    db.prepare('INSERT INTO identity_runs VALUES (?, ?, ?, ?)').run('prior-review', 'synthetic', 'review', '{"notes":{},"threads":{}}');
    const records = db.prepare('SELECT * FROM identity_runs').all();
    host = await host.harness.lifecycle.reload(plugin);
    assert.deepEqual(host.bb.storage.database().prepare('SELECT * FROM identity_runs').all(), records);
    const help = await host.harness.behavior.runCli(['--help']);
    assert.doesNotMatch(help.stdout!, /migration-(?:preview|apply|status)/);
  } finally { await host.harness.lifecycle.dispose(); }
});
