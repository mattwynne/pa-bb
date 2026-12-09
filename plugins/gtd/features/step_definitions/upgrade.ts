import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { After, Given, Then, When } from '@cucumber/cucumber';
import { Installation } from '../support/installation.ts';
import type { GtdWorld } from '../support/world.ts';

type Expected = { path: string; id: string; title: string; status: string; deferUntil?: string; areaIds?: string[] };
type UpgradeWorld = GtdWorld & { installation: Installation; expected: Expected[]; status: any };
type Listed = { id: string; title: string; status: string; deferUntil?: string; areaIds?: string[]; obsidian?: string };

const projects: Omit<Expected, 'id'>[] = [
  { path: 'Projects/Active/Paint the fence.md', title: 'Paint the fence', status: 'active', areaIds: ['Areas/Home.md'] },
  { path: 'Projects/Fix the gate.md', title: 'Fix the gate', status: 'active', areaIds: ['Areas/Home.md', 'Areas/Work.md'] },
  { path: 'Projects/Deferred/Plan the garden.md', title: 'Plan the garden', status: 'deferred', deferUntil: '2027-03-01' },
  { path: 'Projects/Someday/Learn the cello.md', title: 'Learn the cello', status: 'someday' },
  { path: 'Projects/Done/Clean the gutters.md', title: 'Clean the gutters', status: 'done', areaIds: ['Areas/Home.md'] },
];

function installation(world: UpgradeWorld) {
  const vault = world.installation = new Installation();
  world.expected = projects.map(project => ({ ...project, id: 'project-' + randomUUID() }));
  for (const area of ['Areas/Home.md', 'Areas/Work.md']) vault.notes.set(area, '## TODO\n\n- [ ] Review the Area\n');
  for (const { path, id, areaIds, deferUntil } of world.expected) {
    const area = areaIds ? `area: ${JSON.stringify(areaIds.length === 1 ? areaIds[0] : areaIds)}\n` : '';
    const defer = deferUntil ? `defer-until: ${deferUntil}\n` : '';
    vault.notes.set(path, `---\nid: ${id}\n${area}${defer}---\n\n## TODO\n\n- [ ] Buy paint\n\n## Notes\n\nSynthetic notes.\n`);
  }
  vault.folders.push('Projects/Active/Paint the fence');
  vault.notes.set('Projects/Active/Paint the fence/Sketch.md', '# Sketch\n');
  vault.links.set('thread-1', 'Projects/Active/Paint the fence.md');
}
async function listed(world: UpgradeWorld): Promise<Listed[]> {
  const result = await world.installation.rpcCall('listProjects', { status: 'all' }) as { projects: Listed[] };
  return result.projects;
}
async function imported(world: UpgradeWorld) {
  world.status = await world.installation.startImport();
  assert.equal(world.status.state, 'imported', JSON.stringify(world.status));
  world.status = await world.installation.projected();
}

After(async function (this: UpgradeWorld) {
  await this.installation?.host.harness.lifecycle.dispose();
});

Given('an installation whose Projects live in Obsidian, in every status', function (this: UpgradeWorld) {
  installation(this);
});
Given('an installation that has already imported', async function (this: UpgradeWorld) {
  installation(this);
  await imported(this);
  // A later GTD change, and a note someone adds in Obsidian afterwards.
  const [first] = this.expected;
  const changed = await this.installation.tool('gtd_defer_project', { source: 'vault', id: first.id, deferUntil: '2027-05-01' });
  assert.equal(changed.state, 'deferred', JSON.stringify(changed));
  this.installation.notes.set('Projects/Active/Wash the car.md', `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n`);
});
Given('the vault cannot be read completely', function (this: UpgradeWorld) {
  installation(this);
  this.installation.incomplete = true;
});
Given('GTD stopped during the import', async function (this: UpgradeWorld) {
  installation(this);
  await this.installation.ready;
  let reads = 0;
  let service: ReturnType<Installation['host']['harness']['runService']> | undefined;
  this.installation.gate = () => { if (++reads === 3) service?.controller.abort(); };
  service = this.installation.host.harness.behavior.runService('project-catalog-import');
  for (let attempt = 0; attempt < 400 && (await this.installation.cli('catalog', 'status')).state !== 'waiting'; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  this.installation.gate = undefined;
  const db = this.installation.host.bb.storage.database();
  assert.equal(db.prepare<[], { count: number }>('SELECT count(*) AS count FROM gtd_projects').get()!.count, 0);
  assert.equal(db.prepare('SELECT 1 FROM gtd_project_catalog').get(), undefined);
  await this.installation.restart();
});

When('GTD starts on the new version', async function (this: UpgradeWorld) {
  this.status = await this.installation.startImport();
});
When('GTD starts again', async function (this: UpgradeWorld) {
  await this.installation.restart();
  this.status = await this.installation.startImport();
});

Then('every Project is served from GTD with its previous ID, status, deferral date, Areas, Actions and linked threads', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
  assert.equal(this.status.projects, this.expected.length);
  const served = await listed(this);
  assert.deepEqual(served.map(({ id, title, status, deferUntil, areaIds }) => ({ id, title, status, deferUntil, areaIds }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  this.expected.map(({ id, title, status, deferUntil, areaIds }) => ({ id, title, status, deferUntil, areaIds }))
    .sort((a, b) => a.id.localeCompare(b.id)));
  for (const project of this.expected) {
    const { actions } = await this.installation.tool('gtd_list_actions', { source: 'vault', id: project.id, kind: 'project' });
    assert.deepEqual(actions.map((action: { text: string }) => action.text), ['Buy paint']);
    // Earlier path references resolve to the same Project.
    assert.equal(await this.installation.rpcCall('resolveProjectReference', { source: 'vault', id: project.path }), project.id);
  }
  const links = await this.installation.rpcCall('readThreadLinks', { threadIds: ['thread-1'] }) as Record<string, any>;
  assert.deepEqual(links['thread-1'].project, { source: 'vault', id: this.expected[0].id });
});
Then('the first projection changes nothing in the vault', async function (this: UpgradeWorld) {
  const status = await this.installation.projected();
  assert.deepEqual(status.notUpdated, []);
  assert.deepEqual(this.installation.writes, []);
});
Then('no import runs and later GTD changes are kept', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported');
  const served = await listed(this);
  assert.equal(served.length, this.expected.length);
  assert.ok(!served.some(project => project.title === 'Wash the car'));
  const first = served.find(project => project.id === this.expected[0].id);
  assert.deepEqual([first?.status, first?.deferUntil], ['deferred', '2027-05-01']);
});
Then('GTD works the way it did before the update', async function (this: UpgradeWorld) {
  this.installation.incomplete = false;
  const served = await listed(this);
  // Before the import, Projects are still listed from Obsidian by note path.
  assert.deepEqual(served.map(project => project.id).sort(), this.expected.map(project => project.path).sort());
});
Then('it reports that the import is waiting and why', function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'waiting');
  assert.equal(this.status.reason, 'vault_incomplete');
});
Then('the import runs to completion with no partial catalog', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
  assert.equal(this.status.projects, this.expected.length);
  assert.deepEqual((await listed(this)).map(project => project.id).sort(), this.expected.map(project => project.id).sort());
});
