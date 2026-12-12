// What GTD asks Obsidian, minute by minute, about a note whose properties Obsidian cannot read (Plan 073): a lost note
// among the notes missing from the listings, a People note, and a Project or Area note with a change waiting.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { fixture, offlineInstallation, offlineNotes } from '../features/support/offline.ts';
import { FakePeopleSource } from '../features/support/people-source.ts';
import { memoryPeopleStore } from '../adapters/people-memory.ts';
import { peopleCommands, peopleProfiles } from '../application/people.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import { pathKey } from '../core/path-key.ts';

type Call = { pluginId: string; method: string; input: any };
/** Every call that writes to the vault, as GTD's write admission counts them. */
const writeMethods = new Set(['applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath', 'savePersonAvatar',
  'savePersonBio', 'replayLocalMutation', 'createFolder']);
/** A call as `method path`, with `checked` for a read that refuses a sync conflict and the section or properties it names. */
const shown = ({ method, input }: Call) => [method, input?.path ?? (input?.folders && `[${input.folders.join(',')}]`),
  input?.requireUnconflicted && 'checked', input?.requiredSection && `§${input.requiredSection}`, input?.set && `set=${Object.keys(input.set)}`]
  .filter(Boolean).join(' ');
const unreadable = 'broken: [one\n';

/** GTD over the offline vault and these extra notes, with its own clock, recording every call to Obsidian. */
async function installed(extra: Record<string, string> = {}, answer: (call: Call) => unknown = () => undefined) {
  const clock = { now: Date.now() }, calls: Call[] = [];
  const notes = offlineNotes();
  for (const [path, text] of Object.entries(extra)) notes.set(path, text);
  const installation = await offlineInstallation(notes, { clock: () => clock.now,
    rpc: async call => { if (call.pluginId !== 'obsidian') return undefined; calls.push(call); return answer(call); } });
  const logs = () => (installation.host.harness.inspection.logEntries as { message: string }[]).map(entry => entry.message);
  /** One minute's run, a minute after the last by GTD's clock, with its calls and its log lines. */
  const minute = async () => {
    calls.length = 0;
    const logged = logs().length;
    clock.now += 60_000;
    await installation.host.harness.behavior.runSchedule('production-action-delivery');
    return { calls: [...calls], logs: logs().slice(logged) };
  };
  await minute(); await minute();
  return { installation, minute };
}
const breaks = (installation: Awaited<ReturnType<typeof installed>>['installation'], path: string) => {
  const text = installation.notes.get(path)!;
  installation.notes.set(path, text.startsWith('---\n') ? text.replace('---\n', '---\n' + unreadable) : `---\n${unreadable}---\n${text}`);
};
const view = async (installation: Awaited<ReturnType<typeof installed>>['installation']) => {
  const read = await installation.rpcCall('readInStep', {}) as any;
  return { holds: read.holds.map((hold: any) => `${hold.name}: ${hold.reason}`).sort(), gone: read.gone.map((entity: any) => entity.name).sort() };
};
const savedConflicts = (installation: Awaited<ReturnType<typeof installed>>['installation']) => (installation.host.bb.storage.database()
  .prepare(`SELECT path FROM gtd_folder_note_copies WHERE kind = 'conflicts' ORDER BY path`).all() as { path: string }[]).map(row => row.path);

const P1 = 'Projects/Paint the fence.md', before = 'Projects/Fix the gate.md', after = 'Projects/Tidy the shed.md';
const project = () => `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Start\n`;

/**
 * The Project "Paint the fence" is renamed in GTD after its note's properties broke, so GTD records its note missing and
 * it joins the notes missing from the listings. Beside it, another lost note holds an unresolved sync conflict, listed
 * before it, after it, or not at all.
 */
for (const [name, conflicted] of [['after it', after], ['before it', before], ['none', undefined], ['after it, with nothing unreadable', after]] as const) {
  const control = name.includes('nothing unreadable');
  test(`a lost note Obsidian cannot read, with a sync conflict on another lost note ${name}: what each minute asks and shows`, async () => {
    const { installation, minute } = await installed({ [before]: project(), [after]: project() });
    const { projects } = await installation.host.harness.behavior.callRpc('browseInventory', { includeAreas: true }) as any;
    const id = projects.projects.find((row: any) => row.title === 'Paint the fence').id;
    if (!control) breaks(installation, P1);
    const renamed = await installation.tool('gtd_change_project', { source: 'vault', requestId: randomUUID(), id, name: 'Paint the old fence' });
    assert.equal(renamed.state, 'applied');
    if (conflicted) { installation.notes.delete(conflicted); installation.conflictedNotes.add(conflicted); }
    const lost = new Set([P1, before, after]);
    const runs = [];
    for (let i = 0; i < 5; i++) {
      const run = await minute();
      // The conflict check's reads: a checked read of the whole note, as nothing else makes of a lost note.
      runs.push({ asked: run.calls.filter(call => lost.has(call.input?.path) && call.method === 'noteEvidence' && call.input.requireUnconflicted &&
          !call.input.requiredSection).map(shown),
        calls: run.calls.length, unlisted: run.logs.filter(line => line.includes('unlisted_notes')) });
    }
    // The first minute records the note missing. The next asks about every lost note once: the refused one is left out once
    // its folder's listing confirms Obsidian cannot read it, and the check is saved. Each later minute asks about the note
    // left out alone, one call, as before; the others wait for a change or the hour. The control, with the note readable,
    // finds the conflict in the same minute and asks nothing more.
    const refused = 'noteEvidence Projects/Paint the fence.md checked';  // refused, except in the control
    const expected = {
      'after it': { asked: [[], [refused, `noteEvidence ${after} checked`], [refused], [refused], [refused]], calls: [15, 13, 13, 13],
        view: { holds: ['Paint the old fence: properties_unreadable', 'Tidy the shed: conflict'], gone: [] }, saved: [after],
        unlisted: ['GTD unlisted_notes looked_at=2 conflicted=1 unreadable=1'] },
      'before it': { asked: [[], [`noteEvidence ${before} checked`, refused], [refused], [refused], [refused]], calls: [15, 13, 13, 13],
        view: { holds: ['Fix the gate: conflict', 'Paint the old fence: properties_unreadable'], gone: [] }, saved: [before],
        unlisted: ['GTD unlisted_notes looked_at=2 conflicted=1 unreadable=1'] },
      none: { asked: [[], [refused], [refused], [refused], [refused]], calls: [14, 13, 13, 13],
        view: { holds: ['Paint the old fence: properties_unreadable'], gone: [] }, saved: [], unlisted: [] },
      // The readable note is read once more, in the first minute, by the projection that renames it.
      'after it, with nothing unreadable': { asked: [[refused], [`noteEvidence ${after} checked`], [], [], []], calls: [13, 12, 12, 12],
        view: { holds: ['Tidy the shed: conflict'], gone: [] }, saved: [after], unlisted: ['GTD unlisted_notes looked_at=1 conflicted=1'] },
    }[name];
    assert.deepEqual(runs.map(run => run.asked), expected.asked);
    // Every call of each minute after the first, which also reads the notes the change rotated in.
    assert.deepEqual(runs.slice(1).map(run => run.calls), expected.calls, JSON.stringify(runs.map(run => run.calls)));
    assert.deepEqual(await view(installation), expected.view);
    assert.deepEqual(savedConflicts(installation), expected.saved);
    assert.deepEqual(runs.flatMap(run => run.unlisted), expected.unlisted);
  });
}

/**
 * Which failures stop the conflict check, saving nothing, and which leave one note out (Plan 073). Each failure meets the
 * check's read of the lost note with the sync conflict, while "Paint the fence" is lost and cannot be read. A stopped check
 * warns once, with its category and counts, and says once when it has checked again.
 */
const secret = 'PRIVATE-SENTINEL Paint the fence';
const failures: [string, string, (call: Call, minute: Call[]) => unknown, string][] = [
  ['Obsidian not answering', 'unavailable', call => { if (call.input?.path === after && call.method === 'noteEvidence') throw new Error(secret); },
    'looked_at=2 refused=1'],
  ['an answer that fails GTD\'s check', 'invalid_answer', call => call.input?.path === after && call.method === 'noteEvidence' ? { hash: secret } : undefined,
    'looked_at=2 refused=1'],
  // Obsidian gives a note it cannot read the words it gives for a paused source or a note too large to read: a refused note
  // no listing marks unreadable stops the check at once.
  ['a refusal of a note no listing marks unreadable', 'refused', call => {
    if (call.input?.path === after && call.method === 'noteEvidence')
      throw new experimental_PluginRpcCallError({ code: 'handler_error', message: secret });
  }, 'looked_at=2 refused=1'],
  // The conflict check runs first in the minute, so the first single-folder listing of the Projects folder is its own.
  ['a listing of its folder that no longer marks the note unreadable', 'unconfirmed', (call, minute) => {
    if (call.method === 'vaultInventory' && call.input.folders.join() === 'Projects' &&
        minute.filter(one => one.method === 'vaultInventory' && one.input.folders.join() === 'Projects').length === 1)
      // It first fails in the minute before the conflict is seen, as the next case does.
      return { notes: [], folders: ['Projects'], incomplete: false, source: { vaultId: call.input.vaultId, name: 'Vault', cloudConnected: false,
        enabled: true, phase: 'idle', lastSuccess: null, failure: null } };
  }, 'looked_at=1 refused=1'],
  ['the confirming listing not answered', 'unavailable', (call, minute) => {
    if (call.method === 'vaultInventory' && call.input.folders.join() === 'Projects' &&
        minute.filter(one => one.method === 'vaultInventory' && one.input.folders.join() === 'Projects').length === 1) throw new Error(secret);
    // It fails first in the minute before the conflict is seen, and the warning is not repeated when it is.
  }, 'looked_at=1 refused=1'],
];
for (const [failure, reason, fail, counts] of failures) {
  test(`the conflict check stops, saving nothing, for ${failure}, and finds the conflict once it is answered`, async () => {
    let failing = false;
    const calls: Call[] = [];
    const { installation, minute } = await installed({ [before]: project(), [after]: project() }, call => {
      calls.push(call);
      return failing ? fail(call, calls) : undefined;
    });
    const run = async () => { calls.length = 0; return minute(); };
    const { projects } = await installation.host.harness.behavior.callRpc('browseInventory', { includeAreas: true }) as any;
    breaks(installation, P1);
    await installation.tool('gtd_change_project', { source: 'vault', requestId: randomUUID(),
      id: projects.projects.find((row: any) => row.title === 'Paint the fence').id, name: 'Paint the old fence' });
    await run();
    failing = true;
    installation.notes.delete(after);
    installation.conflictedNotes.add(after);
    const logged: string[] = [], asked: number[] = [];
    for (let i = 0; i < 4; i++) {
      const { logs, calls: made } = await run();
      logged.push(...logs.filter(line => line.includes('unlisted_notes')));
      asked.push(made.filter(call => call.method === 'noteEvidence' && call.input.requireUnconflicted && !call.input.requiredSection).length);
    }
    assert.deepEqual(savedConflicts(installation), []);
    assert.deepEqual((await view(installation)).gone, ['Tidy the shed']);
    // Asked each minute, as before: the notes the check could not finish with are asked about again the next minute.
    assert.deepEqual(asked.slice(1), [2, 2, 2]);
    assert.deepEqual(logged, [`GTD unlisted_notes outcome=stopped reason=${reason} ${counts}`]);
    failing = false;
    const { logs } = await run();
    assert.deepEqual(logs.filter(line => line.includes('unlisted_notes')),
      [`GTD unlisted_notes outcome=checked after=${reason}`, 'GTD unlisted_notes looked_at=2 conflicted=1 unreadable=1']);
    assert.deepEqual(savedConflicts(installation), [after]);
    assert.ok(!JSON.stringify(installation.host.harness.inspection.logEntries).includes('PRIVATE-SENTINEL'));
  });
}

/**
 * With no note Obsidian cannot read, a paused source or a note too large to read is refused with the same words: the check
 * stops at the first refused read, as before Plan 073, and lists no folder.
 */
test('with nothing unreadable, a refusal of every lost note stops the conflict check at the first read each minute, as before', async () => {
  let failing = false;
  const calls: Call[] = [];
  const { installation, minute } = await installed({ [before]: project(), [after]: project() }, call => {
    calls.push(call);
    if (failing && call.method === 'noteEvidence' && [before, after].includes(call.input?.path) && call.input.requireUnconflicted &&
        !call.input.requiredSection) throw new experimental_PluginRpcCallError({ code: 'handler_error', message: secret });
  });
  await minute();
  for (const path of [before, after]) { installation.notes.delete(path); installation.conflictedNotes.add(path); }
  failing = true;
  const runs = [];
  for (let i = 0; i < 4; i++) {
    calls.length = 0;
    const { logs } = await minute();
    runs.push({ asked: calls.filter(call => call.method === 'noteEvidence' && call.input.requireUnconflicted && !call.input.requiredSection).map(shown),
      listed: calls.filter(call => call.method === 'vaultInventory' && call.input.folders.join() === 'Projects').length,
      logs: logs.filter(line => line.includes('unlisted_notes')) });
  }
  // The first minute records the two notes missing; each later minute asks about the first of them alone. The Projects folder
  // is listed once a minute by the minute's other work, before and after: the check adds no listing.
  assert.deepEqual(runs.map(run => run.asked), [[], ...runs.slice(1).map(() => [`noteEvidence ${before} checked`])]);
  assert.deepEqual(runs.map(run => run.listed), [1, 1, 1, 1]);
  assert.deepEqual(runs.flatMap(run => run.logs), ['GTD unlisted_notes outcome=stopped reason=refused looked_at=2 refused=0']);
  assert.deepEqual(savedConflicts(installation), []);
});

test('a People note Obsidian cannot read is not asked to declare its ID and keeps its copy; corrected, its ID is written and the next profile check takes the note in', async () => {
  const people = 'People/Alex Example.md';
  // The version check every five minutes keeps BB's clock, so this test moves it with GTD's.
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    const { installation, minute } = await installed({ [people]: '---\norganization: Example Works\n---\n# Alex\n\n## Bio\n\nGrows tomatoes.\n' });
    const fx = await fixture(installation);
    const person = async () => {
      const read = await installation.tool('gtd_read_person', { source: fx.source, id: fx.person });
      return { organization: read.organization ?? null, bio: read.bio ?? null };
    };
    const run = async () => {
      skew += 60_000;
      const { calls, logs } = await minute();
      return { asked: calls.filter(call => call.input?.path === people).map(shown), calls: calls.length,
        writes: calls.filter(call => writeMethods.has(call.method)).map(shown), logs: logs.filter(line => line.includes('projection') || line.includes('people_')) };
    };
    const versionRead = 'noteEvidence People/Alex Example.md';
    // Up to a profile check, then four minutes on: the note breaks in the minute just before the next check.
    for (let i = 0; i < 6 && !(await run()).asked.includes(versionRead); i++);
    for (let i = 0; i < 4; i++) assert.deepEqual((await run()).asked, []);
    assert.deepEqual(await person(), { organization: 'Example Works', bio: 'Grows tomatoes.' });
    breaks(installation, people);
    const runs = [];
    for (let i = 0; i < 6; i++) runs.push(await run());
    // Nothing is asked of the note: neither the ID write's read nor the profile check's reads.
    assert.deepEqual(runs.map(one => one.asked), [[], [], [], [], [], []]);
    // The first is the profile check, which also checks the Area's Standard.
    assert.deepEqual(runs.map(one => one.calls), [11, 10, 10, 10, 10, 11], JSON.stringify(runs.map(one => one.calls)));
    assert.deepEqual(runs.flatMap(one => one.writes), []);
    // The person is held as before, in the same words and with the same log line each minute.
    const held = 'GTD projection outcome=held areas=0 folders=0 projects=0 roles=0 people=1 standards=0 conversations=0 vault_changes=0 failed=1 reasons=unavailable';
    assert.deepEqual(runs.map(one => one.logs), Array(6).fill([held]));
    assert.deepEqual((await view(installation)).holds, ['Alex Example: properties_unreadable']);
    assert.deepEqual(await person(), { organization: 'Example Works', bio: 'Grows tomatoes.' });
    // He corrects it by removing the properties: the next minute reads the note and writes the person's ID.
    installation.notes.set(people, installation.notes.get(people)!.replace(/^---\n[\s\S]*?---\n/, ''));
    const corrected = await run();
    assert.deepEqual(corrected.asked, ['noteEvidence People/Alex Example.md checked', 'writeProperties People/Alex Example.md set=id']);
    assert.match(installation.notes.get(people)!, new RegExp(`^---\\nid: "${fx.person}"\\n---\\n`));
    assert.deepEqual((await view(installation)).holds, []);
    // The next profile check takes in what the note now holds: no organisation, the same bio.
    const checks = [];
    for (let i = 0; i < 5; i++) checks.push((await run()).asked);
    assert.deepEqual(checks.filter(asked => asked.length), [[versionRead, 'readPerson People/Alex Example.md']]);
    assert.deepEqual(await person(), { organization: null, bio: 'Grows tomatoes.' });
  } finally { Date.now = realNow; }
});

test('a People note that breaks between the listing and the profile check keeps its copy, and the corrected note is taken in', async () => {
  const people = 'People/Alex Example.md';
  const realNow = Date.now;
  let skew = 0, armed = false;
  Date.now = () => realNow() + skew;
  try {
    let installation: Awaited<ReturnType<typeof installed>>['installation'] | undefined;
    const asked: string[] = [];
    const setup = await installed({ [people]: '---\norganization: Example Works\n---\n# Alex\n\n## Bio\n\nGrows tomatoes.\n' }, call => {
      if (call.input?.path === people) asked.push(shown(call));
      // The note breaks after the minute's People listing, just as the profile check asks for its version.
      if (armed && call.method === 'noteEvidence' && call.input?.path === people && !call.input.requireUnconflicted) { armed = false; breaks(installation!, people); }
    });
    installation = setup.installation;
    const fx = await fixture(installation);
    const person = async () => {
      const read = await installation!.tool('gtd_read_person', { source: fx.source, id: fx.person });
      return { organization: read.organization ?? null, bio: read.bio ?? null };
    };
    const versionRead = 'noteEvidence People/Alex Example.md';
    const run = async () => { asked.length = 0; skew += 60_000; await setup.minute(); return [...asked]; };
    for (let i = 0; i < 6 && !(await run()).includes(versionRead); i++);
    for (let i = 0; i < 4; i++) await run();
    armed = true;
    // The profile check: its version read is refused, and the whole read finds no properties; the copy is kept.
    assert.deepEqual(await run(), [versionRead, 'readPerson People/Alex Example.md']);
    assert.deepEqual(await person(), { organization: 'Example Works', bio: 'Grows tomatoes.' });
    // From the next listing on, the note is marked and not asked.
    for (let i = 0; i < 5; i++) assert.deepEqual(await run(), []);
    assert.deepEqual(await person(), { organization: 'Example Works', bio: 'Grows tomatoes.' });
    installation.notes.set(people, installation.notes.get(people)!.replace(/^---\n[\s\S]*?---\n/, ''));
    const checks = [];
    for (let i = 0; i < 6; i++) checks.push(await run());
    assert.ok(checks.some(one => one.includes('readPerson People/Alex Example.md')), JSON.stringify(checks));
    assert.deepEqual(await person(), { organization: null, bio: 'Grows tomatoes.' });
  } finally { Date.now = realNow; }
});

test('a People note whose version Obsidian always refuses, and no listing marks, is checked every five minutes, as before', async () => {
  const people = 'People/Alex Example.md';
  const realNow = Date.now;
  let skew = 0, refusing = false;
  Date.now = () => realNow() + skew;
  try {
    const asked: string[] = [];
    const { minute } = await installed({ [people]: '---\norganization: Example Works\n---\n# Alex\n\n## Bio\n\nGrows tomatoes.\n' }, call => {
      if (call.input?.path === people) asked.push(shown(call));
      if (refusing && call.method === 'noteEvidence' && call.input?.path === people && !call.input.requireUnconflicted)
        throw new experimental_PluginRpcCallError({ code: 'handler_error', message: secret });
    });
    const versionRead = 'noteEvidence People/Alex Example.md';
    const run = async () => { asked.length = 0; skew += 60_000; const { logs } = await minute(); return { asked: [...asked], logs }; };
    for (let i = 0; i < 6 && !(await run()).asked.includes(versionRead); i++);
    refusing = true;
    const runs = [];
    for (let i = 0; i < 10; i++) runs.push(await run());
    // Two checks in ten minutes, each a refused version read and a whole read; nothing logged as unread.
    assert.deepEqual(runs.filter(one => one.asked.length).map(one => one.asked),
      [[versionRead, 'readPerson People/Alex Example.md'], [versionRead, 'readPerson People/Alex Example.md']]);
    assert.deepEqual(runs.flatMap(one => one.logs).filter(line => line.includes('unread=1')), []);
  } finally { Date.now = realNow; }
});

test('a bio draft or photo lookup that reads a People note Obsidian cannot read keeps GTD\'s copy of the person', async () => {
  const people = 'People/Alex Example.md';
  const { installation, minute } = await installed({ [people]: '---\norganization: Example Works\n---\n# Alex\n\n## Bio\n\nGrows tomatoes.\n' });
  const fx = await fixture(installation);
  const person = async () => {
    const read = await installation.tool('gtd_read_person', { source: fx.source, id: fx.person });
    return { organization: read.organization ?? null, bio: read.bio ?? null };
  };
  breaks(installation, people);
  // The People listing that marks it runs each minute.
  await minute();
  const calls: string[] = [];
  for (const tool of ['gtd_draft_person_bio', 'gtd_lookup_person_avatar']) {
    const answer = await installation.host.harness.behavior.callAgentTool(tool, { source: fx.source, id: fx.person }, { threadId: 'operator' });
    calls.push(`${tool}: ${typeof answer === 'string' ? 'error' : 'answered'}`);
  }
  // Each reads the note, which Obsidian answers with no properties; GTD's copy is not replaced with that.
  assert.deepEqual(calls, ['gtd_draft_person_bio: answered', 'gtd_lookup_person_avatar: answered']);
  assert.deepEqual(await person(), { organization: 'Example Works', bio: 'Grows tomatoes.' });
});

/** Each change the Plan 071 outline waits with, made after the note's properties broke. */
const changes: [string, string, (installation: any, fx: any) => Promise<void>][] = [
  ['an action ticked in the note', 'Projects/Paint the fence.md', async installation => {
    installation.notes.set(P1, installation.notes.get(P1).replace('- [ ] Buy paint\n', '- [x] Buy paint\n'));
  }],
  ['the Project renamed', P1, async (installation, fx) => {
    assert.equal((await installation.tool('gtd_change_project', { source: fx.source, requestId: randomUUID(), id: fx.project, name: 'Paint the old fence' })).state, 'applied');
  }],
  ['an action and a role added', P1, async (installation, fx) => {
    assert.equal((await installation.tool('gtd_add_action', { kind: 'project', source: fx.source, id: fx.project, text: 'Sand the gate' })).outcome, 'saved_in_gtd');
    assert.equal((await installation.tool('gtd_update_relationships', { kind: 'project', source: fx.source, id: fx.project, requestId: randomUUID(),
      changes: [{ person: fx.person, operation: 'set', role: 'Painter' }] })).outcome, 'applied');
  }],
  ['a conversation unsnoozed', P1, async (installation, fx) => {
    assert.equal((await installation.tool('gtd_unsnooze_correspondence', { source: fx.source, id: fx.project, operationId: randomUUID(),
      conversationId: createHash('sha256').update('https://app.fastmail.com/mail/Inbox/T-receipt').digest('hex') })).state, 'unsnoozed');
  }],
  ['the Area renamed and its Standard changed', 'Areas/Home.md', async (installation, fx) => {
    const renamed = await installation.tool('gtd_rename_area', { source: fx.source, id: fx.area, newFilename: 'House.md' });
    assert.ok(['renamed', 'applied'].includes(renamed.outcome ?? renamed.state), JSON.stringify(renamed));
    const saved = await installation.tool('gtd_save_area_standard', { source: fx.source, id: fx.area, text: 'Keep it tidy, daily.',
      expectedHash: fx.standard, operationId: randomUUID() });
    assert.equal(saved.outcome, 'saved_in_gtd');
  }],
];
for (const [change, path, make] of changes) {
  test(`a Project or Area note Obsidian cannot read gets no write call while ${change} waits`, async () => {
    const { installation, minute } = await installed();
    const fx = await fixture(installation);
    breaks(installation, path);
    await make(installation, fx);
    const runs = [];
    for (let i = 0; i < 4; i++) {
      const run = await minute();
      runs.push({ writes: run.calls.filter(call => writeMethods.has(call.method)).map(shown),
        asked: run.calls.filter(call => call.input?.path === path || call.input?.destination === path).map(shown), calls: run.calls.length });
    }
    assert.deepEqual(runs.flatMap(run => run.writes), []);
    console.log(JSON.stringify({ case: change, runs: runs.map(({ asked, calls }) => ({ asked, calls })) }));
  });
}

test('while a People note Obsidian cannot read waits, GTD writes no note, keeps the person\'s copy and changes only the ID write\'s own record', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const file = `avatar-${createHash('sha256').update(png).digest('hex')}.png`, people = 'People/Alex Example.md';
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    const { installation, minute } = await installed({ [people]: `---\norganization: Example Works\n---\n# Alex\n\n## Bio\n\nGrows tomatoes.\n\n` +
      `## Photo\n<!-- GTD person avatar -->\n![Avatar](<./${file}>)\n` });
    installation.attachments.set(`People/${file}`, png);
    const fx = await fixture(installation);
    // Alex has a role in the Project as well as in the Area.
    assert.equal((await installation.tool('gtd_update_relationships', { kind: 'project', source: fx.source, id: fx.project, requestId: randomUUID(),
      changes: [{ person: fx.person, operation: 'set', role: 'Painter' }] })).outcome, 'applied');
    const run = async () => { skew += 60_000; return (await minute()).calls.filter(call => writeMethods.has(call.method)).map(shown); };
    for (let i = 0; i < 6; i++) await run();
    const person = async () => {
      const read = await installation.tool('gtd_read_person', { source: fx.source, id: fx.person });
      return { organization: read.organization ?? null, bio: read.bio ?? null, photo: read.avatar?.path ?? null };
    };
    assert.deepEqual(await person(), { organization: 'Example Works', bio: 'Grows tomatoes.', photo: `People/${file}` });
    const db = installation.host.bb.storage.database();
    const tables = () => Object.fromEntries((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'gtd_job_runs'`).all() as { name: string }[])
      .map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())]));
    const before = tables();
    breaks(installation, people);
    const vault = JSON.stringify([...installation.notes].sort()) + JSON.stringify([...installation.attachments.keys()].sort());
    const written = [];
    for (let i = 0; i < 12; i++) written.push(...await run());
    assert.deepEqual(written, []);
    assert.equal(JSON.stringify([...installation.notes].sort()) + JSON.stringify([...installation.attachments.keys()].sort()), vault);
    const after = tables();
    // The ID write's record. Before Plan 073 the profile check also emptied the copy of its organisation and bio.
    assert.deepEqual(Object.keys(after).filter(name => after[name] !== before[name]).sort(), ['gtd_people']);
    assert.deepEqual(await person(), { organization: 'Example Works', bio: 'Grows tomatoes.', photo: `People/${file}` });
    const relationships = await installation.tool('gtd_list_relationships', { kind: 'project', source: fx.source, id: fx.project });
    assert.deepEqual(relationships.relationships.map((row: any) => [row.name, row.role]), [['Alex Example', 'Painter']]);
  } finally { Date.now = realNow; }
});

/**
 * The profile check's own reads of a People note the listing marks unreadable, for a person whose photo could not be
 * opened: that person is read whole at each version check, with no version read, unless the note is marked (Plan 073).
 */
test('a People note the listing marks unreadable is not read by the profile check, for a person whose photo could not be opened too, and its copy is kept', async () => {
  const path = 'People/Alex Example.md';
  const run = async (marked: boolean) => {
    const { store } = memoryPeopleStore();
    const people = peopleCommands(store, { isPerson: (note: string) => isPersonNotePath(note, 'People'), key: pathKey }, () => 'person-' + randomUUID());
    const marks = new Set<string>();
    const profiles = peopleProfiles(store, people, Date.now, note => marks.has(note));
    const source = new FakePeopleSource();
    source.notes.set(path, { organization: 'Example Works', bio: 'Grows tomatoes.', photo: 'unavailable' });
    await profiles.refresh(source, AbortSignal.timeout(5000), true);
    const id = store.everyone()[0]!.id;
    // The note's properties break: Obsidian reads it as one with none, and its listing marks it when `marked`.
    source.notes.set(path, { photo: 'unavailable' });
    if (marked) marks.add(path);
    const reads = source.profileReads.length, versions = source.versionChecks;
    for (let i = 0; i < 3; i++) await profiles.refresh(source, AbortSignal.timeout(5000), true);
    const copy = store.profile(id, false)!;
    return { reads: source.profileReads.length - reads, versions: source.versionChecks - versions, organization: copy.organization, bio: copy.bio };
  };
  // Marked: nothing is read, and the copy is kept.
  assert.deepEqual(await run(true), { reads: 0, versions: 0, organization: 'Example Works', bio: 'Grows tomatoes.' });
  // Unmarked, as recorded in Plan 073: read whole with no version read, and the copy is emptied.
  assert.deepEqual(await run(false), { reads: 3, versions: 0, organization: null, bio: null });
});
