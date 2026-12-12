import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import { Installation } from '../support/installation.ts';
import type { GtdWorld } from '../support/world.ts';

type ContextsWorld = GtdWorld & { installation?: Installation; listedBefore?: unknown; projectId?: string };
const orange = '#EA580C', purple = '#7C3AED';
const context = (color?: string) => color ? `---\ncolor: "${color}"\n---\n\n` : '# Context\n';
const read = async (world: ContextsWorld) => {
  const installation = world.installation!;
  return {
    panel: await installation.host.harness.behavior.callRpc('listContexts', null),
    contexts: await installation.tool('gtd_list_contexts', {}),
    picker: await installation.tool('gtd_browse_area_targets', {}),
    nested: await installation.tool('gtd_browse_area_targets', { folder: 'Areas/Home' }),
  };
};
const contexts = async (world: ContextsWorld) => {
  const listed = await world.installation!.host.harness.behavior.callRpc('listContexts', null) as { names: string[]; colors: Record<string, string> };
  return { names: listed.names, colors: listed.colors };
};
const offers = async (world: ContextsWorld, path: string) => {
  const folder = path.split('/').slice(0, -1).join('/');
  const result = await world.installation!.host.harness.behavior.callAgentTool('gtd_browse_area_targets', { folder }, { threadId: 'operator' });
  if (typeof result === 'string' || result.isError) return false;
  const { entries } = JSON.parse((result.content as { text: string }[])[0]!.text) as { entries: { path: string }[] };
  return entries.some(entry => entry.path === path);
};

Given('an installation with the Contexts {string} in orange and {string} with no colour, and the Area {string} with a folder',
  async function (this: ContextsWorld, coloured: string, plain: string, area: string) {
    const installation = this.installation = new Installation();
    installation.folders.push('Contexts', `Areas/${area}`);
    installation.notes.set(`Contexts/${coloured}.md`, context(orange));
    installation.notes.set(`Contexts/${plain}.md`, context());
    installation.notes.set(`Areas/${area}.md`, `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Review the Area\n`);
    installation.notes.set(`Areas/${area}/plan.md`, '# Plan\n');
    this.projectId = installation.project('Projects/Active/Paint the fence.md', '## TODO\n\n', { area: `Areas/${area}.md` });
    await installation.imported();
  });
Given('the panel and the agent have listed the Contexts and the Area picker', async function (this: ContextsWorld) {
  this.listedBefore = await read(this);
});
Then('the panel and the agent list the same Contexts and Area picker', async function (this: ContextsWorld) {
  const now = await read(this);
  assert.deepEqual(now, this.listedBefore);
  assert.deepEqual((now.panel as { names: string[] }).names, ['Deep Work', 'Errands']);
  assert.deepEqual((now.contexts as { names: string[] }).names, ['Deep Work', 'Errands']);
  assert.ok(await offers(this, 'Areas/Home/plan.md'));
});
When('someone adds the Context {string}, colours {string} purple and removes {string} in Obsidian',
  function (this: ContextsWorld, added: string, recoloured: string, removed: string) {
    const notes = this.installation!.notes;
    notes.set(`Contexts/${added}.md`, context());
    notes.set(`Contexts/${recoloured}.md`, context(purple));
    notes.delete(`Contexts/${removed}.md`);
  });
Then('the Contexts are still {string} and {string}', async function (this: ContextsWorld, first: string, second: string) {
  assert.deepEqual(await contexts(this), { names: [first, second], colors: { Errands: orange } });
});
When('the scheduled pass runs', async function (this: ContextsWorld) {
  await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
});
Then('the Contexts are {string} in purple and {string}', async function (this: ContextsWorld, recoloured: string, added: string) {
  assert.deepEqual(await contexts(this), { names: [recoloured, added], colors: { [recoloured]: purple } });
});
Given('the vault cannot be listed completely', function (this: ContextsWorld) {
  this.installation!.incomplete = true;
});
When('someone adds the note {string} in Obsidian', function (this: ContextsWorld, path: string) {
  this.installation!.notes.set(path, '## TODO\n\n- [ ] Water the beds\n');
});
Then('the Area picker does not offer {string}', async function (this: ContextsWorld, path: string) {
  assert.equal(await offers(this, path), false);
});
Then('the Area picker offers {string}', async function (this: ContextsWorld, path: string) {
  assert.equal(await offers(this, path), true);
});
const file = (world: ContextsWorld, path: string) =>
  world.installation!.tool('gtd_change_project', { source: 'vault', id: world.projectId, areaPath: path });
Then('filing the Project {string} in {string} is refused', async function (this: ContextsWorld, _title: string, path: string) {
  const outcome = await file(this, path).catch((error: Error) => ({ refused: error.message }));
  assert.notEqual(outcome.state, 'applied', JSON.stringify(outcome));
  const { areas } = await this.installation!.tool('gtd_list_areas', {}) as { areas: { title: string }[] };
  assert.ok(!areas.some(area => area.title === 'Garden'));
});
When('an agent files the Project {string} in {string}', async function (this: ContextsWorld, _title: string, path: string) {
  const outcome = await file(this, path);
  assert.equal(outcome.state, 'applied', JSON.stringify(outcome));
});
Then('{string} is a child Area of {string} with {string} filed in it', async function (this: ContextsWorld, child: string, parent: string, title: string) {
  const { areas } = await this.installation!.tool('gtd_list_areas', {}) as { areas: { id: string; title: string; parentId?: string | null }[] };
  const found = areas.find(area => area.title === child), home = areas.find(area => area.title === parent);
  assert.ok(found && home);
  assert.equal(found.parentId, home.id);
  const { projects } = await this.installation!.tool('gtd_list_projects', { status: 'all' }) as { projects: { title: string; areaIds: string[] }[] };
  assert.deepEqual(projects.find(project => project.title === title)?.areaIds, [found.id]);
});
const area = async (world: ContextsWorld, title: string) => {
  const { areas } = await world.installation!.tool('gtd_list_areas', {}) as { areas: { id: string; title: string }[] };
  const found = areas.find(row => row.title === title);
  assert.ok(found, `No Area ${title}`);
  return { source: 'vault', id: found.id };
};
Then('the Area {string} lists {string} in GTD', async function (this: ContextsWorld, title: string, action: string) {
  const { actions } = await this.installation!.tool('gtd_list_actions', { ...await area(this, title), kind: 'area' });
  assert.ok(actions.some((row: { text: string }) => row.text === action), JSON.stringify(actions.length));
});
const standard = async (world: ContextsWorld, title: string) => {
  const ref = await area(world, title);
  const page = await world.installation!.host.harness.behavior.callRpc('readAreaStandard', ref);
  assert.deepEqual(await world.installation!.tool('gtd_read_area_standard', ref), page);
  return page as { text?: string; waiting?: { stage: string; reason: string } };
};
Then('the Standard of {string} says GTD has not read its note yet, on the page and to the agent', async function (this: ContextsWorld, title: string) {
  assert.deepEqual((await standard(this, title)).waiting, { stage: 'standards', reason: 'not_read', categories: [] });
});
Then('the Standard of {string} is empty on the page and to the agent', async function (this: ContextsWorld, title: string) {
  assert.equal((await standard(this, title)).text, '');
});
