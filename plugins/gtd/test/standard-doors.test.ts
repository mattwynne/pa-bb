// Every answer of the Area Standard doors, the panel's readAreaStandard and saveAreaStandard and the agent's
// gtd_read_area_standard and gtd_save_area_standard, on synthetic data: read and save through both doors, each refusal,
// before the import, while the Standard import waits, a save changed underneath, during shutdown, and the note text that
// reaches Obsidian. Generated IDs and versions are named, never compared by value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { doors, source, type Doors } from './doors.ts';

function vault(i: Doors['installation']) {
  i.folders.push('Areas/Work', 'Areas/Garden');
  // The folder Area stays only a folder: Obsidian refuses the landing note GTD would make for it.
  i.refuseNotes = true;
  i.notes.set('Areas/Home.md', '## Standard\n\nKeep it tidy.\n\n## TODO\n\n- [ ] Sweep\n');
  i.notes.set('Areas/Work.md', '## TODO\n\n');
  i.notes.set('Areas/Work/Child.md', '# Child\n');
  i.project('Projects/Fix the gate.md', '## TODO\n\n');
}
/** Both doors' answers, with the log lines each wrote. */
const both = async (d: Doors, rpc: string, tool: string, input: object) => ({
  rpc: { answer: await d.rpc(rpc, input), logs: d.logs() },
  tool: { answer: await d.tool(tool, input), logs: d.logs() },
});
const read = (d: Doors, input: object) => both(d, 'readAreaStandard', 'gtd_read_area_standard', input);
const save = (d: Doors, input: object) => both(d, 'saveAreaStandard', 'gtd_save_area_standard', input);
const same = (answer: unknown, logs: string[] = []) => ({ rpc: { answer, logs }, tool: { answer, logs } });
const hex = /^[0-9a-f]{64}$/;
async function ids(d: Doors) {
  const areas = (await d.tool('gtd_list_areas', {})).areas as { id: string; title: string }[];
  const area = (title: string) => areas.find(row => row.title === title)?.id;
  return { home: area('Home')!, work: area('Work')!, garden: area('Garden')! };
}

test('reading a Standard: the text and its version, an Area with no Standard yet, a folder Area, an unknown Area', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const { home, work, garden } = await ids(d);
  const home1 = await read(d, { source, id: home });
  const homeHash: string = home1.rpc.answer.hash;
  assert.match(homeHash, hex);
  assert.deepEqual(home1, same({ text: 'Keep it tidy.', hash: home1.rpc.answer.hash }));
  // By the note's path, as the panel's links may name it.
  assert.deepEqual(await read(d, { source, id: 'Areas/Home.md' }), home1);
  const work1 = await read(d, { source, id: work });
  assert.deepEqual(work1, same({ text: '', hash: work1.rpc.answer.hash }));
  const none = 'This Area has no Standard. Add an Area note in Obsidian to set one.';
  assert.deepEqual(await read(d, { source, id: garden }),
    { rpc: { answer: { thrown: none }, logs: [] }, tool: { answer: { isError: true, answer: 'No Area with a note has this ID. Use the exact source and Area ID from gtd_list_areas.' }, logs: [] } });
  assert.deepEqual(await read(d, { source, id: 'area-nope' }),
    { rpc: { answer: { thrown: none }, logs: [] }, tool: { answer: { isError: true, answer: 'No Area with a note has this ID. Use the exact source and Area ID from gtd_list_areas.' }, logs: [] } });
  assert.deepEqual(await read(d, { source: 'other', id: home }),
    { rpc: { answer: { thrown: none }, logs: [] }, tool: { answer: { isError: true, answer: 'No Area with a note has this ID. Use the exact source and Area ID from gtd_list_areas.' }, logs: [] } });
  // A child Area made after the import waits until GTD has read its note.
  const gate = (await d.tool('gtd_list_projects', {})).projects[0].id;
  assert.equal((await d.tool('gtd_change_project', { source, id: gate, areaPaths: ['Areas/Work/Child.md'] })).state, 'applied');
  d.logs();
  const child = (await d.tool('gtd_list_areas', {})).areas.find((area: { title: string }) => area.title === 'Child').id;
  assert.deepEqual(await read(d, { source, id: child }), same({ waiting: { stage: 'standards', reason: 'not_read', categories: [] } }));
  assert.deepEqual(await save(d, { source, id: child, text: 'Grow.', expectedHash: homeHash, operationId: randomUUID() })
    .then(({ rpc, tool }) => ({ rpc: { ...rpc, answer: { ...rpc.answer, operationId: 'op' } }, tool: { ...tool, answer: { ...tool.answer, operationId: 'op' } } })),
  same({ operationId: 'op', outcome: 'not_saved', reason: 'import_waiting' }));
});

test('saving a Standard through either door, and every refusal', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const { home, work, garden } = await ids(d);
  const version = async (id: string) => (await d.rpc('readAreaStandard', { source, id })).hash as string;
  const call = async (door: 'rpc' | 'tool', input: object) => {
    const answer = door === 'rpc' ? await d.rpc('saveAreaStandard', input) : await d.tool('gtd_save_area_standard', input);
    return { answer, logs: d.logs() };
  };
  for (const door of ['rpc', 'tool'] as const) {
    const operationId = randomUUID();
    const before = await version(home);
    const saved = { answer: { operationId, outcome: 'saved_in_gtd' }, logs: [] };
    assert.deepEqual(await call(door, { source, id: home, text: `Keep it tidy, ${door}.`, expectedHash: before, operationId }), saved);
    // The same operation answers its first outcome; the same ID for another change is refused.
    assert.deepEqual(await call(door, { source, id: home, text: `Keep it tidy, ${door}.`, expectedHash: before, operationId }), saved);
    assert.deepEqual(await call(door, { source, id: home, text: 'Something else.', expectedHash: before, operationId }),
      { answer: { operationId, outcome: 'not_saved' }, logs: [] });
    const after = await version(home);
    assert.notEqual(after, before);
    assert.deepEqual(await d.rpc('readAreaStandard', { source, id: home }), { text: `Keep it tidy, ${door}.`, hash: after });
    // Saving the text it has is saved, unchanged.
    const again = randomUUID();
    assert.deepEqual(await call(door, { source, id: home, text: `Keep it tidy, ${door}.\n`, expectedHash: after, operationId: again }),
      { answer: { operationId: again, outcome: 'saved_in_gtd' }, logs: [] });
    assert.equal(await version(home), after);
    const refused = async (input: object, reason?: string) => {
      const operationId = randomUUID();
      assert.deepEqual(await call(door, { source, id: home, text: 'Changed.', expectedHash: after, operationId, ...input }),
        { answer: { operationId, outcome: 'not_saved', ...(reason && { reason }) }, logs: [] });
    };
    await refused({ expectedHash: before }, 'changed');
    await refused({ text: 'Sweep.\n\n## Notes' }, 'invalid_section');
    await refused({ text: '#### TODO' }, 'invalid_section');
    await refused({ id: garden }, 'no_standard');
    await refused({ id: 'area-nope' }, 'no_standard');
    await refused({ source: 'other' }, 'no_standard');
    assert.equal(await version(home), after);
    // Work has an empty Standard: a save gives it one.
    const workOp = randomUUID();
    assert.deepEqual(await call(door, { source, id: work, text: `Ship it, ${door}.`, expectedHash: await version(work), operationId: workOp }),
      { answer: { operationId: workOp, outcome: 'saved_in_gtd' }, logs: [] });
  }
  // Invalid input is refused by each door's schema, before GTD sees it.
  assert.deepEqual(await call('rpc', { source, id: home, text: 'X', expectedHash: 'nope', operationId: randomUUID() }),
    { answer: { thrown: 'rpc input validation failed' }, logs: [] });
  assert.deepEqual(await call('tool', { source, id: home, text: 'X', expectedHash: 'nope', operationId: 'not-a-uuid' }),
    { answer: { thrown: 'tool "gtd_save_area_standard" arguments are invalid: expectedHash: Invalid string: must match pattern /^[0-9a-f]{64}$/; operationId: Invalid UUID' }, logs: [] });
  assert.deepEqual(await read(d, { source, id: '' }), { rpc: { answer: { thrown: 'rpc input validation failed' }, logs: [] },
    tool: { answer: { thrown: 'tool "gtd_read_area_standard" arguments are invalid: id: Too small: expected string to have >=1 characters' }, logs: [] } });
});

test('what reaches Obsidian: the Standard section and nothing else, and a refusal the Area page shows', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const { home } = await ids(d);
  const hash = (await d.rpc('readAreaStandard', { source, id: home })).hash;
  d.installation.writes.length = 0;
  assert.equal((await d.rpc('saveAreaStandard', { source, id: home, text: '### Daily\n\nSweep the porch.', expectedHash: hash, operationId: randomUUID() })).outcome, 'saved_in_gtd');
  await d.installation.projected();
  assert.equal(d.installation.notes.get('Areas/Home.md'), '## Standard\n\n### Daily\n\nSweep the porch.\n\n## TODO\n\n- [ ] Sweep\n');
  assert.deepEqual(d.installation.writes, ['writeNoteSection']);
  // Obsidian's section writer refuses: GTD keeps the Standard and both doors say the note is not updated.
  d.installation.refuseSections = true;
  const current = (await d.rpc('readAreaStandard', { source, id: home })).hash;
  assert.equal((await d.tool('gtd_save_area_standard', { source, id: home, text: 'Sweep daily.', expectedHash: current, operationId: randomUUID() })).outcome, 'saved_in_gtd');
  await d.installation.host.harness.behavior.runSchedule('production-action-delivery');
  d.logs();
  const held = await read(d, { source, id: home });
  assert.deepEqual(held, same({ text: 'Sweep daily.', hash: held.rpc.answer.hash, notUpdated: { id: home, reason: 'section_refused' } }));
  assert.equal(d.installation.notes.get('Areas/Home.md'), '## Standard\n\n### Daily\n\nSweep the porch.\n\n## TODO\n\n- [ ] Sweep\n');
  // Reads never call Obsidian.
  d.installation.offline = true;
  d.installation.vaultCalls.length = 0;
  assert.deepEqual(await read(d, { source, id: home }), held);
  assert.deepEqual(d.installation.vaultCalls, []);
});

test('before the import, and while the Standard import waits, both doors say why', async t => {
  const before = await doors(vault, {}, false);
  t.after(() => before.dispose());
  const waitingProjects = { waiting: { stage: 'projects', reason: 'not_started', categories: [] } };
  assert.deepEqual(await read(before, { source, id: 'Areas/Home.md' }), same(waitingProjects));
  const op = randomUUID();
  assert.deepEqual(await save(before, { source, id: 'Areas/Home.md', text: 'X', expectedHash: '0'.repeat(64), operationId: op }),
    same({ operationId: op, outcome: 'not_saved', reason: 'import_waiting' }));
  // Two Standard sections in one note: the Standard import waits for the owner.
  const waiting = await doors(i => { vault(i); i.notes.set('Areas/Work.md', '## Standard\n\nOne.\n\n## Standard\n\nTwo.\n\n## TODO\n\n'); }, {}, false);
  t.after(() => waiting.dispose());
  await waiting.installation.startImport();
  waiting.logs();
  const { home } = await ids(waiting);
  assert.deepEqual(await read(waiting, { source, id: home }), same({ waiting: { stage: 'standards', reason: 'standards', categories: ['standard_unreadable'] } }));
  const op2 = randomUUID();
  assert.deepEqual(await save(waiting, { source, id: home, text: 'X', expectedHash: '0'.repeat(64), operationId: op2 }),
    same({ operationId: op2, outcome: 'not_saved', reason: 'import_waiting' }));
});

test('after shutdown begins, reads answer and saves are still taken: a save does not wait for write admission', async t => {
  const d = await doors(vault);
  const { home } = await ids(d);
  const gate = (await d.tool('gtd_list_projects', {})).projects[0].id;
  const hash = (await d.rpc('readAreaStandard', { source, id: home })).hash;
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onSpawn = async () => { reached(); await held; };
  const holding = d.rpc('newThread', { source, id: gate, requestId: randomUUID() });
  await arrived;
  d.threads.onSpawn = undefined;
  const disposing = d.dispose();
  await setImmediate();
  d.logs();
  assert.deepEqual(await read(d, { source, id: home }), same({ text: 'Keep it tidy.', hash }));
  const op = randomUUID();
  const saved = await save(d, { source, id: home, text: 'Tidy after shutdown.', expectedHash: hash, operationId: op });
  release();
  await holding;
  await disposing;
  assert.deepEqual(saved, { rpc: { answer: { operationId: op, outcome: 'saved_in_gtd' }, logs: [] }, tool: { answer: { operationId: op, outcome: 'saved_in_gtd' }, logs: [] } });
});

test('a Standard saved while GTD stops is in its database before it answers, and reaches the note after the next start', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const { home } = await ids(d);
  const gate = (await d.tool('gtd_list_projects', {})).projects[0].id;
  const hash = (await d.rpc('readAreaStandard', { source, id: home })).hash;
  const db = d.installation.host.bb.storage.database();
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onSpawn = async () => { reached(); await held; };
  const holding = d.rpc('newThread', { source, id: gate, requestId: randomUUID() });
  await arrived;
  d.threads.onSpawn = undefined;
  const restarting = d.installation.restart();
  await setImmediate();
  // GTD is stopping: a write that needs admission is refused.
  assert.deepEqual(await d.tool('gtd_add_action', { kind: 'project', source, id: gate, text: 'Oil the hinge' }), { isError: true, answer: 'GTD is shutting down, so the action was not changed. Try again once GTD is running.' });
  const operationId = randomUUID();
  assert.deepEqual(await d.tool('gtd_save_area_standard', { source, id: home, text: 'Tidy after a restart.', expectedHash: hash, operationId }),
    { operationId, outcome: 'saved_in_gtd' });
  // In GTD's database when it answers; the note does not have it yet.
  assert.deepEqual(db.prepare('SELECT text FROM gtd_area_standards WHERE area_id = ?').get(home), { text: 'Tidy after a restart.' });
  assert.ok(d.installation.notes.get('Areas/Home.md')!.includes('Keep it tidy.'));
  release();
  await holding;
  await restarting;
  await d.installation.host.harness.behavior.runSchedule('production-action-delivery');
  await d.installation.projected();
  assert.equal(d.installation.notes.get('Areas/Home.md'), '## Standard\n\nTidy after a restart.\n\n## TODO\n\n- [ ] Sweep\n');
});
