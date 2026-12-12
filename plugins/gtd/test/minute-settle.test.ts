// A read in the minute's batch that leaves a changed TODO section to settle still takes in the note's Area and defer date
// (Plan 068): they are properties, read with the note, and the minute's record hands them to the same take-in as before.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Installation } from '../features/support/installation.ts';
import { props } from '../features/support/obsidian-stand-in.ts';

type Call = { pluginId: string; method: string; input: any };

test('a note whose TODO section is half made has its Area taken in at the minute\'s read, and its TODO edit once it settles', async () => {
  const calls: Call[] = [];
  const installation = new Installation({
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } },
    rpc: async call => { if (call.pluginId === 'obsidian') calls.push(call); return undefined; } });
  for (const area of ['Kitchen', 'Budget']) {
    installation.notes.set(`Areas/${area}.md`, `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n`);
    installation.folders.push(`Areas/${area}`);
  }
  const ids = ['Replace the dishwasher', 'Fix the gate'].map(name =>
    installation.project(`Projects/Active/${name}.md`, '## TODO\n\n- [ ] First step\n', { area: 'Areas/Kitchen.md' }));
  await installation.imported();
  const minute = async () => { await installation.nextMinute(); await installation.projected(); };
  for (let i = 0; i < 3; i++) await minute();
  const db = installation.host.bb.storage.database();
  const areas = (id: string) => (JSON.parse((db.prepare('SELECT area_ids FROM gtd_projects WHERE id = ?').get(id) as { area_ids: string }).area_ids) as string[])
    .map(area => (db.prepare('SELECT title FROM gtd_areas WHERE id = ?').get(area) as { title: string }).title);
  const id = ids[0]!, path = [...installation.notes].find(([, text]) => props(text).id === id)![0];
  const actions = async () => ((await installation.rpcCall('readNoteActions', { kind: 'project', source: 'vault', id })) as
    { actions: { text: string }[] }).actions.map(action => action.text);
  // He is half-way through typing a line under TODO, and has typed another Area into the note.
  const text = installation.notes.get(path)!;
  installation.notes.set(path, text.replace('area: Areas/Kitchen.md', 'area: "[[Budget]]"') + '- [ ] Measure the ga\n');
  calls.length = 0;
  await minute();
  // The minute read the note, took its Area in, and left the TODO section to settle: nothing taken in or written.
  assert.ok(calls.some(call => call.method === 'noteEvidence' && call.input.path === path && call.input.requiredSection === 'TODO'));
  assert.deepEqual(areas(id), ['Budget']);
  assert.deepEqual(await actions(), ['First step']);
  assert.deepEqual(calls.filter(call => call.method === 'readSectionTask' || call.method === 'writeNoteSection'), []);
  // He finishes the line; it settles and is taken in, and the Area stays.
  installation.notes.set(path, installation.notes.get(path)!.replace('- [ ] Measure the ga\n', '- [ ] Measure the gap\n'));
  await minute();
  await minute();
  assert.deepEqual(await actions(), ['First step', 'Measure the gap']);
  assert.deepEqual(areas(id), ['Budget']);
});

test('a note as GTD last read or wrote it, byte for byte, is not an edit: its section is refilled and GTD\'s change written', async () => {
  const installation = new Installation({ dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } } });
  installation.notes.set('Areas/Kitchen.md', `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n`);
  installation.folders.push('Areas/Kitchen');
  const id = installation.project('Projects/Active/Fix the gate.md', '## TODO\n\n- [ ] First step\n', { area: 'Areas/Kitchen.md' });
  await installation.imported();
  const minute = async () => { await installation.nextMinute(); await installation.projected(); };
  for (let i = 0; i < 3; i++) await minute();
  const db = installation.host.bb.storage.database();
  const path = [...installation.notes].find(([, text]) => props(text).id === id)![0];
  const baseline = () => (JSON.parse((db.prepare('SELECT checkpoint FROM gtd_production_owners WHERE active = 1 AND path = ?')
    .get(path) as { checkpoint: string }).checkpoint) as { baseline: { newline?: string } }).baseline;
  assert.ok(baseline().newline);
  // GTD's record of the section lacks how its lines end, as an older save left it; the note is unchanged.
  db.prepare("UPDATE gtd_production_owners SET checkpoint = json_remove(checkpoint, '$.baseline.newline') WHERE active = 1 AND path = ?").run(path);
  await installation.tool('gtd_add_action', { kind: 'project', source: 'vault', id, text: 'Oil the hinge' });
  await minute();
  assert.ok(baseline().newline);
  assert.match(installation.notes.get(path)!, /- \[ \] Oil the hinge/);
});
