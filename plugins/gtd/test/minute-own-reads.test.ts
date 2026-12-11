// The scheduled minute's record of what it read holds only its own deliveries (Plan 063, fault 2): a projection's rebind
// that lands while the minute is open behaves as a rebind at any other time does.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Installation } from '../features/support/installation.ts';
import { props } from '../features/support/obsidian-stand-in.ts';

type Call = { pluginId: string; method: string; input: any };

test('a projection\'s rebind while the minute is open adds nothing to the minute\'s record: no Area taken in and no Conversations read until the minute\'s own look', async () => {
  let during: ((call: Call) => Promise<void>) | undefined;
  const calls: Call[] = [];
  const installation: Installation = new Installation({
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } },
    rpc: async call => {
      if (call.pluginId !== 'obsidian') return undefined;
      calls.push(call);
      const hook = during;
      if (hook) await hook(call);
      return undefined;
    } });
  for (const area of ['Kitchen', 'Budget']) {
    installation.notes.set(`Areas/${area}.md`, `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n`);
    installation.folders.push(`Areas/${area}`);
  }
  const ids = ['Replace the dishwasher', 'Fix the gate', 'Call the plumber'].map(name =>
    installation.project(`Projects/Active/${name}.md`, '## TODO\n\n- [ ] First step\n', { area: 'Areas/Kitchen.md' }));
  await installation.imported();
  const minute = async () => {
    await installation.host.harness.behavior.runSchedule('production-action-delivery');
    await installation.projected();
  };
  for (let i = 0; i < 3; i++) await minute();
  const db = installation.host.bb.storage.database();
  const areas = (id: string) => (JSON.parse((db.prepare('SELECT area_ids FROM gtd_projects WHERE id = ?').get(id) as { area_ids: string }).area_ids) as string[])
    .map(area => (db.prepare('SELECT title FROM gtd_areas WHERE id = ?').get(area) as { title: string }).title);
  const pathOf = (id: string) => [...installation.notes].find(([, text]) => props(text).id === id)![0];
  // The order in which a quiet minute's own deliveries read the notes: three Projects and two Areas.
  calls.length = 0;
  await minute();
  const delivered = calls.filter(call => call.method === 'noteEvidence' && call.input.requiredSection === 'TODO').map(call => call.input.path as string);
  const order = delivered.filter((path, i) => delivered.indexOf(path) === i);
  assert.equal(order.length, 5);
  // The first Project note the minute delivers is renamed in GTD while the minute delivers its last note, after the owner typed
  // another Area into it: the projection moves the note and rebinds its owner while the minute is open.
  const renamed = ids.find(id => pathOf(id) === order.find(path => path.startsWith('Projects/')))!;
  assert.notEqual(pathOf(renamed), order.at(-1));
  let fired = false;
  during = async call => {
    if (fired || call.method !== 'noteEvidence' || call.input.requiredSection !== 'TODO' || call.input.path !== order.at(-1)) return;
    fired = true;
    const path = pathOf(renamed), text = installation.notes.get(path)!;
    installation.notes.set(path, text.replace('area: Areas/Kitchen.md', 'area: "[[Budget]]"'));
    const answer = await installation.tool('gtd_change_project', { source: 'vault', requestId: randomUUID(), id: renamed, name: 'Replace the old dishwasher' });
    assert.equal(answer.state ?? answer.outcome, 'applied', JSON.stringify(answer));
    await installation.projected();
  };
  calls.length = 0;
  await installation.host.harness.behavior.runSchedule('production-action-delivery');
  during = undefined;
  assert.ok(fired);
  const moved = pathOf(renamed);
  assert.equal(moved, 'Projects/Active/Replace the old dishwasher.md');
  // The rebind's delivery read the note, but the minute did not count that read as its own.
  assert.ok(calls.some(call => call.input?.path === moved && call.input.requiredSection === 'TODO'));
  assert.deepEqual(areas(renamed), ['Kitchen'], 'the Area is not taken in from a rebind');
  assert.equal(calls.filter(call => call.input?.path === moved && call.input.requiredSection && call.input.requiredSection !== 'TODO').length, 0,
    'the Conversations sections are not read for a rebind');
  // The next minute's look finds the Area in the listing and takes it in from its own delivery.
  await installation.projected();
  await minute();
  assert.deepEqual(areas(renamed), ['Budget']);
});
