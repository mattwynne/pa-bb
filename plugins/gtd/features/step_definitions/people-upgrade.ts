import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import { Installation } from '../support/installation.ts';
import type { GtdWorld } from '../support/world.ts';

type Snapshot = { notes: string; writes: number };
type PeopleUpgradeWorld = GtdWorld & { installation: Installation; status: any; before: Snapshot; blockPeople: boolean;
  tables: Map<string, [string, string][]> };

const table = (rows: string[]) => `## Relationships\n\n| Person | Role |\n| --- | --- |\n${rows.join('\n')}\n`;
const gate = 'Projects/Fix the gate.md';
const snapshot = (installation: Installation): Snapshot =>
  ({ notes: JSON.stringify([...installation.notes].sort()), writes: installation.writes.length });

/**
 * An installation that imported its Projects and Areas on an earlier version: the People folder could not be read then,
 * as if this version had not yet been installed.
 */
async function earlierInstallation(world: PeopleUpgradeWorld, gateRows: string[] = []) {
  world.blockPeople = true;
  const installation = world.installation = new Installation({ rpc: ({ method, input }) => {
    if (world.blockPeople && method === 'vaultInventory' && input.folders?.includes('People')) throw new Error('People not readable yet');
  } });
  installation.folders.push('People', 'People/Alex Example', 'Areas/Garden');
  for (const name of ['Alex Example', 'Jo Example']) installation.notes.set(`People/${name}.md`, `# ${name}\n`);
  installation.notes.set('People/Sam Example.md', '---\ncontact_id: contact-3\ntags: [friend]\n---\n# Sam Example\n');
  installation.notes.set('People/Alex Example/Meeting.md', '# Notes\n');
  installation.notes.set('Areas/Home.md', table(['| [[People/Sam Example]] | Owner |']) + '\n## TODO\n\n');
  installation.notes.set('Areas/Garden/Plan.md', '# Plan\n');
  installation.project('Projects/Paint the fence.md', table(['| [[People/Alex Example]] | Painter |', '| [[People/Sam Example]] | Helper |']) +
    '\n## TODO\n\n', { area: 'Areas/Home.md' });
  installation.project(gate, (gateRows.length ? table(gateRows) : '') + '## TODO\n\n');
  world.tables = new Map([['Areas/Home.md', [['Sam Example', 'Owner']]],
    ['Projects/Paint the fence.md', [['Alex Example', 'Painter'], ['Sam Example', 'Helper']]], [gate, []]]);
  const status = await installation.startImport();
  assert.equal(status.areas.state, 'imported', JSON.stringify(status));
  assert.deepEqual([status.people.state, status.people.reason], ['waiting', 'unavailable']);
  await installation.projected();
  world.blockPeople = false;
  world.before = snapshot(installation);
  // The new version starts afresh.
  await installation.restart();
}
const target = (path: string) => ({ kind: path.startsWith('Areas/') ? 'area' : 'project', source: 'vault', id: path });

Given('an installation with People notes and Relationships tables whose Projects and Areas are already imported', async function (this: PeopleUpgradeWorld) {
  await earlierInstallation(this);
});
Given('an installation whose Project {string} has the Relationships row {string}', async function (this: PeopleUpgradeWorld, _title: string, row: string) {
  await earlierInstallation(this, [row]);
});
Given('someone deletes the note of the Project {string} in Obsidian', function (this: PeopleUpgradeWorld, title: string) {
  this.installation.notes.delete(`Projects/${title}.md`);
});

Then('every People note is a Person and every role is served from GTD', async function (this: PeopleUpgradeWorld) {
  assert.equal(this.status.people.state, 'imported', JSON.stringify(this.status));
  const roles = [...this.tables.values()].flat().length;
  assert.deepEqual([this.status.people.people, this.status.people.roles], [3, roles]);
  for (const [path, rows] of this.tables) {
    const read = await this.installation.tool('gtd_list_relationships', target(path));
    assert.deepEqual(read.relationships.map((row: { name: string; role: string }) => [row.name, row.role]), rows);
    assert.deepEqual(await this.installation.host.harness.behavior.callRpc('readRelationships', target(path)), read);
  }
  const { people } = await this.installation.tool('gtd_list_people', {});
  assert.deepEqual(people.map((person: { notePath: string }) => person.notePath).sort(),
    ['People/Alex Example.md', 'People/Jo Example.md', 'People/Sam Example.md']);
});
Then('the Area that was only a folder has its note and no roles', async function (this: PeopleUpgradeWorld) {
  const { areas } = await this.installation.tool('gtd_list_areas', {});
  const garden = areas.find((area: { title: string }) => area.title === 'Garden');
  assert.equal(garden.notePath, 'Areas/Garden.md');
  const read = await this.installation.tool('gtd_list_relationships', { kind: 'area', source: 'vault', id: garden.id });
  assert.deepEqual(read.relationships, []);
});
Then('the only change in the vault is one added ID property in each People note, including after another projection pass',
  async function (this: PeopleUpgradeWorld) {
    await this.installation.projected();
    const check = async () => {
      const before = new Map<string, string>(JSON.parse(this.before.notes));
      const { people } = await this.installation.tool('gtd_list_people', {});
      const ids = new Map<string, string>(people.map((person: { id: string; notePath: string }) => [person.notePath, person.id]));
      assert.deepEqual([...this.installation.notes.keys()].sort(), [...before.keys()].sort());
      for (const [path, text] of this.installation.notes) {
        const id = ids.get(path);
        if (!id) { assert.equal(text, before.get(path), path); continue; }
        const was = before.get(path)!;
        const line = `id: ${JSON.stringify(id)}\n`;
        assert.equal(text, was.startsWith('---\n') ? was.replace(/\n---\n/, `\n${line}---\n`) : `---\n${line}---\n${was}`, path);
      }
      assert.equal(this.installation.writes.length - this.before.writes, ids.size);
    };
    await check();
    await this.installation.host.harness.behavior.runSchedule('production-action-delivery');
    await check();
    assert.equal(this.status.people.contacts ?? (await this.installation.cli('catalog', 'status')).people.contacts, 1);
  });
Then('nothing in the vault changed', function (this: PeopleUpgradeWorld) {
  assert.deepEqual(snapshot(this.installation), this.before);
});
Then('no People import runs and the People and roles are the same', function (this: PeopleUpgradeWorld) {
  assert.deepEqual([this.status.people.state, this.status.people.people, this.status.people.roles], ['imported', 3, 3]);
  // This start logs no People import.
  const imports = this.installation.host.harness.inspection.logEntries.filter(entry => JSON.stringify(entry).includes('people_import'));
  assert.equal(imports.length, 0);
});
Then('the People import waits with the category {word} and imports no Person or role', async function (this: PeopleUpgradeWorld, category: string) {
  assert.deepEqual([this.status.people.state, this.status.people.reason, this.status.people.problems.map((row: { reason: string }) => row.reason)],
    ['waiting', 'people', [category]]);
  assert.equal(this.status.people.people, undefined);
});
Then('the panel and the tools show no roles and say the import of People is waiting because of {word}', async function (this: PeopleUpgradeWorld, category: string) {
  const waiting = { state: 'waiting', waiting: { stage: 'people', reason: 'people', categories: [category] } };
  assert.deepEqual(await this.installation.host.harness.behavior.callRpc('readRelationships', target('Projects/Paint the fence.md')), waiting);
  assert.deepEqual(await this.installation.tool('gtd_list_relationships', target('Projects/Paint the fence.md')), waiting);
  const update = await this.installation.tool('gtd_update_relationships', { ...target('Projects/Paint the fence.md'),
    requestId: randomUUID(), changes: [{ operation: 'remove', person: 'People/Alex Example.md' }] });
  assert.deepEqual(update, { outcome: 'not_saved', reason: 'import_waiting' });
});
When('the row is corrected and GTD starts again', async function (this: PeopleUpgradeWorld) {
  this.installation.notes.set(gate, this.installation.notes.get(gate)!.replace(/^\|.*Builder.*\|$/m, '| [[People/Alex Example]] | Builder |'));
  this.tables.set(gate, [['Alex Example', 'Builder']]);
  await this.installation.restart();
  this.status = await this.installation.startImport();
});
