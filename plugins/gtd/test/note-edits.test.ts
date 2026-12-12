import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { sqliteNoteFields } from '../adapters/note-field-sqlite.ts';
import { areaMeaning, canonical, dayAfter, decide, decideName, decideStatus, deferMeaning, freeTitle, noteEdits, noteName, shown, type AreaNames, type Baseline,
  type NoteField } from '../application/note-edits.ts';
import type { ProjectState } from '../application/projects.ts';
import { droppedWords, holdWords } from '../domain/hold-words.ts';

const baseline = (value: string, note: string | null, rest: Partial<Baseline> = {}): Baseline =>
  ({ note, value, seen: 5, hold: null, held: null, replaced: null, ...rest });
const look = (field: NoteField, raw: unknown, meaning: string, base: Baseline, rest: Partial<Parameters<typeof decide>[0]> = {}) =>
  decide({ field, text: canonical(field, raw), meaning, baseline: base, gtd: base.value, changed: 0, status: 'active', today: '2026-12-11', ...rest });

test('a note field is an edit only when its text and its meaning both differ from what GTD last wrote or took in', () => {
  const kitchen = baseline('["k"]', canonical('area', 'Areas/Kitchen.md'));
  assert.equal(look('area', 'Areas/Kitchen.md', '["k"]', kitchen).kind, 'same');
  assert.equal(look('area', ['[[Kitchen]]'], '["k"]', kitchen).kind, 'adopt');
  assert.deepEqual(look('area', '[[Budget]]', '["b"]', kitchen), { kind: 'file', areaIds: ['b'] });
  // The note's edit and GTD's change: the one that reached GTD later wins.
  assert.equal(look('area', '[[Budget]]', '["b"]', kitchen, { changed: 6 }).kind, 'gtd');
  assert.deepEqual(look('area', '[[Kitchne]]', 'unmatched', kitchen), { kind: 'hold', reason: 'area_unmatched' });
  // The text GTD replaced in its last write, back in the note, is an edit like any other (Plan 075).
  const replaced = { ...kitchen, replaced: canonical('area', 'Areas/Yard.md') };
  assert.deepEqual(look('area', 'Areas/Yard.md', '["y"]', replaced), { kind: 'file', areaIds: ['y'] });
  const april = baseline('2027-04-01', canonical('defer', '2027-04-01'), { replaced: canonical('defer', '2027-03-01') });
  assert.deepEqual(look('defer', '2027-03-01', '2027-03-01', april, { status: 'deferred' }), { kind: 'defer', date: '2027-03-01' });
  // A replaced date that has since passed wakes a Deferred Project now, as any passed date does.
  assert.deepEqual(look('defer', '2027-03-01', '2027-03-01', april, { status: 'deferred', today: '2027-03-15' }), { kind: 'wake' });
  assert.deepEqual(look('area', '[[Budget]]', '["b"]', replaced), { kind: 'file', areaIds: ['b'] });
  // GTD's change that reached it later still wins, and a note still showing GTD's last confirmed write is no edit.
  assert.equal(look('area', 'Areas/Yard.md', '["y"]', replaced, { changed: 6 }).kind, 'gtd');
  assert.equal(look('area', 'Areas/Kitchen.md', '["k"]', replaced, { changed: 6, gtd: '["g"]' }).kind, 'same');
  // A replaced value GTD cannot use is held for that reason, as any other.
  assert.deepEqual(look('area', 'Areas/Yard.md', 'unmatched', replaced), { kind: 'hold', reason: 'area_unmatched' });
  assert.equal(look('area', '[[Kitchne]]', 'unmatched', { ...kitchen, hold: 'area_unmatched', held: canonical('area', '[[Kitchne]]') }).kind, 'standing');
  assert.equal(look('area', 'Areas/Kitchen.md', '["k"]', { ...kitchen, hold: 'area_unmatched', held: '["x"]' }).kind, 'clear');
});

test('a difference from before GTD took in edits is held until one side changes it', () => {
  const seeded = baseline('["k"]', null);
  assert.equal(look('area', 'Areas/Kitchen.md', '["k"]', seeded).kind, 'adopt');
  assert.deepEqual(look('area', '[[Budget]]', '["b"]', seeded), { kind: 'hold', reason: 'note_differs_area' });
  const held = { ...seeded, hold: 'note_differs_area', held: canonical('area', '[[Budget]]') };
  assert.equal(look('area', '[[Budget]]', '["b"]', held).kind, 'standing');
  assert.deepEqual(look('area', '[[Garden]]', '["g"]', held), { kind: 'file', areaIds: ['g'] });
  assert.equal(look('area', '[[Budget]]', '["b"]', held, { changed: 6 }).kind, 'gtd');
  assert.deepEqual(look('defer', '2027-01-01', '2027-01-01', baseline('', null)), { kind: 'hold', reason: 'note_differs_defer' });
});

test('the note\'s defer date is the wake date, never a status change for Someday or Done', () => {
  const none = baseline('', 'null'), march = baseline('2027-03-01', '"2027-03-01"');
  assert.deepEqual(look('defer', '2027-01-15', '2027-01-15', none), { kind: 'defer', date: '2027-01-15' });
  assert.deepEqual(look('defer', '2026-12-11', '2026-12-11', none), { kind: 'hold', reason: 'defer_passed' });
  assert.deepEqual(look('defer', 'next spring', 'unreadable', none), { kind: 'hold', reason: 'defer_unreadable' });
  for (const status of ['someday', 'done'] as const)
    assert.deepEqual(look('defer', '2027-01-15', '2027-01-15', none, { status }), { kind: 'hold', reason: 'defer_status' });
  assert.deepEqual(look('defer', '2027-02-01', '2027-02-01', march, { status: 'deferred' }), { kind: 'defer', date: '2027-02-01' });
  assert.deepEqual(look('defer', undefined, '', march, { status: 'deferred' }), { kind: 'wake' });
  assert.deepEqual(look('defer', '2026-12-11', '2026-12-11', march, { status: 'deferred' }), { kind: 'wake' });
  assert.equal(deferMeaning(' 2027-01-15 ', () => true), '2027-01-15');
  assert.equal(deferMeaning(20270115, () => true), 'unreadable');
  assert.equal(deferMeaning(null, () => true), '');
});

const names = (overrides: Partial<AreaNames> = {}): AreaNames => ({
  lookup: () => undefined, live: () => false, areaAt: () => undefined, declared: async () => undefined, former: () => [],
  isArea: () => true, ...overrides });

test('an earlier name of an Area confirms only an Area the Project is already filed in', async () => {
  const yard = names({ former: () => ['garden'] });
  assert.deepEqual(await areaMeaning('[[Yard]]', 'p.md', yard, ['garden']), { value: '["garden"]', plain: false });
  assert.deepEqual(await areaMeaning('[[Yard]]', 'p.md', yard, ['kitchen']), { value: 'unmatched', plain: false });
  // A name two Areas once had, or one a live note has, is never resolved by an earlier name.
  assert.equal((await areaMeaning('[[Yard]]', 'p.md', names({ former: () => ['garden', 'family'] }), ['garden', 'family'])).value, 'unmatched');
  assert.equal((await areaMeaning('[[Yard]]', 'p.md', names({ former: () => ['garden'], live: () => true }), ['garden'])).value, 'unmatched');
  // A live note's own Area ID names its Area under the name Obsidian gave it; another note is no Area.
  const renamed = names({ lookup: () => 'Areas/Cooking.md', declared: async () => 'kitchen', isArea: id => id === 'kitchen' });
  assert.deepEqual(await areaMeaning('[[Cooking]]', 'p.md', renamed, []), { value: '["kitchen"]', plain: false });
  assert.equal((await areaMeaning('[[Recipes]]', 'p.md', names({ lookup: () => 'Areas/Kitchen/Recipes.md' }), [])).value, 'unmatched');
});

test('the minute\'s listing sends a note to be looked at once for each new value, not for a difference that stands', () => {
  const rows = new Map<string, Baseline>([['p1:area', baseline('["k"]', '["Areas/Kitchen.md"]')], ['p1:defer', baseline('', 'null')],
    ['p2:area', baseline('[]', null)], ['p2:defer', baseline('', null)], ['p1:name', baseline('t', '"t"')], ['p2:name', baseline('t', '"t"')]]);
  const project: ProjectState = { id: 'p1', title: 't', status: 'active', areaIds: ['k'], deferUntil: null };
  const edits = noteEdits({ fields: { sequence: () => 1, get: (id, field) => rows.get(`${id}:${field}`)!, put: () => {}, changed: () => 0, gave: () => false, holds: () => [], dropped: () => {}, undrop: () => {} },
    project: id => ({ ...project, id }), transaction: run => run(), defer: () => ({ state: 'invalid' }), wake: () => ({ state: 'invalid' }), setStatus: () => ({ state: 'invalid' }), done: async () => ({ state: 'invalid' }),
    file: () => ({ state: 'invalid' }), reproject: () => {}, generation: () => undefined, rename: () => ({ state: 'invalid' }), taken: () => false, areaPath: () => undefined, today: () => '2026-12-11', now: () => 0, date: () => true, newId: () => 'n',
    log: { info() {}, warn() {} } });
  const listed = (area: unknown, id = 'p1') => [{ path: 'Projects/t.md', properties: { id, area } }];
  assert.deepEqual(edits.urgent(listed('Areas/Kitchen.md'), 16), []);
  assert.deepEqual(edits.urgent(listed('[[Kitchne]]'), 16), ['p1']);
  assert.deepEqual(edits.urgent(listed('[[Kitchne]]'), 16), []);
  assert.deepEqual(edits.urgent(listed('[[Kitchen2]]'), 16), ['p1']);
  // A held value is not looked at again from the listing; a note GTD has never looked at is the rotation's.
  rows.set('p1:area', { ...rows.get('p1:area')!, hold: 'area_unmatched', held: canonical('area', '[[Kitchne]]') });
  assert.deepEqual(edits.urgent(listed('Areas/Kitchen.md'), 16), []);
  assert.deepEqual(edits.urgent(listed('[[Kitchne]]'), 16), []);
  assert.deepEqual(edits.urgent(listed('[[Budget]]', 'p2'), 16), []);
  assert.deepEqual(edits.urgent([...listed('[[A]]'), ...listed('[[B]]')], 1), ['p1']);
  // A copy that shares a Project's ID is looked at once, not each minute its note is listed beside it.
  rows.set('p1:area', baseline('["k"]', '["Areas/Kitchen.md"]'));
  const copies = [...listed('Areas/Kitchen.md'), ...listed('[[Copy]]')];
  assert.deepEqual(edits.urgent(copies, 16), ['p1']);
  assert.deepEqual(edits.urgent(copies, 16), []);
});

test('a take-in GTD refuses is held with words, once, and the note is left as typed', async () => {
  const rows = new Map<string, Baseline>([['p1:area', baseline('["k"]', canonical('area', 'Areas/Kitchen.md'))], ['p1:defer', baseline('', 'null')],
    ['p1:name', baseline('t', '"t"')]]);
  const warned: string[] = [];
  const project: ProjectState = { id: 'p1', title: 't', status: 'active', areaIds: ['k'], deferUntil: null };
  const edits = noteEdits({ fields: { sequence: () => 1, get: (id, field) => rows.get(`${id}:${field}`)!, put: (id, field, row) => { rows.set(`${id}:${field}`, row); },
    changed: () => 0, gave: () => false, holds: () => [], dropped: () => {}, undrop: () => {} }, project: () => project, transaction: run => run(), defer: () => ({ state: 'invalid' }),
    wake: () => ({ state: 'invalid' }), setStatus: () => ({ state: 'invalid' }), done: async () => ({ state: 'invalid' }), file: () => ({ state: 'invalid' }), reproject: () => {}, generation: () => undefined, rename: () => ({ state: 'invalid' }), taken: () => false, areaPath: () => undefined, today: () => '2026-12-11',
    now: () => 0, date: () => true, newId: () => 'n', log: { info() {}, warn: line => { warned.push(line); } } });
  const many = Array.from({ length: 9 }, (_, i) => `[[A${i}]]`);
  const names: AreaNames = { lookup: ref => String(ref), live: () => true, areaAt: path => path, declared: async () => undefined, former: () => [], isArea: () => true };
  const owner = { projectId: 'p1', generation: 'g', path: 'p.md' };
  await edits.look(owner, { id: 'p1', area: many }, names);
  await edits.look(owner, { id: 'p1', area: many }, names);
  assert.deepEqual(rows.get('p1:area'), { ...baseline('["k"]', canonical('area', 'Areas/Kitchen.md')), hold: 'area_refused', held: canonical('area', many), replaced: null });
  assert.equal(warned.filter(line => /outcome=held field=area reason=area_refused/.test(line)).length, 1);
  assert.ok(warned.every(line => !/A\d/.test(line)));
});

test('each field hold says what clears it, and a note held for several reasons says each', () => {
  for (const reason of ['area_unmatched', 'area_refused', 'defer_unreadable', 'defer_passed', 'defer_status', 'note_differs_area', 'note_differs_defer'])
    assert.match(holdWords('project', 'note', reason), / until .+ (?:in Obsidian|in GTD)\.$/, reason);
  // A value GTD replaced, back in the note, is no longer held, so it has no words of its own (Plan 075).
  for (const reason of ['area_replaced', 'defer_replaced']) assert.equal(holdWords('project', 'note', reason), 'Obsidian does not show this yet. GTD tries again shortly.');
  // An edit GTD replaced says what was typed, or that it was removed, and that putting it back in the note keeps it, as GTD does.
  assert.deepEqual([droppedWords('area', 'Budget'), droppedWords('area', ''), droppedWords('defer_date', '2027-05-01'), droppedWords('defer_date', '')], [
    'GTD replaced the Areas in the project note, Budget, because its own change came later. To keep them, put them back in the note or file the project under them in GTD.',
    'GTD wrote its Areas back into the project note after they were removed there, because its own change came later. To keep the project with no Area, remove its Areas again in the note or in GTD.',
    'GTD replaced the defer date in the project note, 2027-05-01, because its own change came later. To keep it, defer the project to it in GTD, or put it back in the note while the project is Active or Deferred and the date is still ahead.',
    'GTD wrote its defer date back into the project note after it was removed there, because its own change came later. To keep the project with no date, remove the date again in the note or change its status in GTD.']);
  assert.equal(holdWords('project', 'note', 'save_refused,area_unmatched'),
    `${holdWords('project', 'note', 'save_refused')} ${holdWords('project', 'note', 'area_unmatched')}`);
});

test('an edit GTD replaced is shown as the owner reads it: Areas by name, a date as written', () => {
  assert.equal(shown('area', ['[[Garden]]', 'Areas/Kitchen.md', '[[Areas/Garden/]]', '[[Budget#Plans|money]]', '[Yard](Areas/Yard%20work.md)', null, '']),
    'Garden, Kitchen, Garden, Budget, Yard work');
  assert.equal(shown('area', 'Areas/Garden/'), 'Garden');
  assert.equal(shown('area', '[[100% done]]'), '100% done');
  assert.equal(shown('area', [['Garden']]), 'Garden');
  assert.equal(shown('area', '[x](<Areas/Yard work.md>)'), 'Yard work');
  assert.equal(Array.from(shown('area', '😀'.repeat(300))).length, 200);
  assert.equal(shown('area', undefined), '');
  assert.equal(shown('defer', ' 2027-05-01 '), '2027-05-01');
  assert.equal(shown('defer', { not: 'a date' }), '');
  assert.equal(shown('area', 'x'.repeat(300)).length, 200);
});

test('a note\'s name is a rename only when it is neither the name GTD last wrote or took in nor the Project\'s title', () => {
  const wrote = baseline('Renew passport', '"Renew passport"');
  const name = (value: string, base = wrote, changed = 0, title = 'Renew passport') => decideName({ name: value, baseline: base, title, changed });
  assert.equal(name('Renew passport').kind, 'same');
  assert.equal(name('Renew passport', wrote, 0, 'Renew both passports').kind, 'same');
  assert.equal(name('Renew both passports', wrote, 0, 'Renew both passports').kind, 'adopt');
  assert.equal(name('Renew both passports').kind, 'take_in');
  // A change of letter case is a rename; a name written in another Unicode form is not.
  assert.equal(name('Renew Passport').kind, 'take_in');
  assert.equal(noteName('Projects/Active/Cafe\u0301 plans .md'), 'Caf\u00e9 plans');
  // Both renamed: the one that reached GTD later wins. A replaced name is listed only when GTD knew what it last wrote.
  assert.deepEqual(name('Renew both passports', wrote, 6), { kind: 'gtd', listed: true });
  assert.deepEqual(name('Renew both passports', baseline('Renew passport', null, { seen: 0 }), 6), { kind: 'gtd', listed: false });
  // A name from before GTD took renames in is held; one GTD holds stands until either side changes it.
  assert.deepEqual(name('Passport things', baseline('Renew passport', null)), { kind: 'hold', reason: 'note_differs_name' });
  const held = baseline('Renew passport', '"Renew passport"', { hold: 'name_unusable', held: '"Passport #2"' });
  assert.equal(name('Passport #2', held).kind, 'standing');
  assert.equal(name('Second passport', held).kind, 'take_in');
  assert.equal(name('Renew passport', held).kind, 'clear');
});

test('a name another Project has takes the lowest free number from 2, and a number already in a name is part of it', () => {
  const taken = (...titles: string[]) => (title: string) => !titles.map(t => t.toLowerCase()).includes(title.toLowerCase());
  assert.equal(freeTitle('Renew both passports', taken('Renew passport')), 'Renew both passports');
  assert.equal(freeTitle('Renew passport', taken('Renew passport')), 'Renew passport 2');
  assert.equal(freeTitle('Renew passport', taken('Renew passport', 'renew passport 2')), 'Renew passport 3');
  assert.equal(freeTitle('Renew passport', taken('Renew passport', 'Renew passport 3')), 'Renew passport 2');
  assert.equal(freeTitle('Plan 2027', taken('Plan 2027')), 'Plan 2027 2');
});

test('a held name and a replaced name each say what clears or keeps them', () => {
  assert.match(holdWords('project', 'note', 'note_differs_name'), /until the note is renamed in Obsidian or the project is renamed in GTD\.$/);
  assert.match(holdWords('project', 'note', 'name_unusable'), /such as # or \[ \], or is too long once GTD adds a number\..* until the note is renamed in Obsidian or the project is renamed in GTD\.$/);
  assert.equal(droppedWords('name', 'Renew both passports'), 'GTD renamed the project note from Renew both passports back to the project\'s name, ' +
    'because its own rename came later. To keep that name, rename the project to it in GTD.');
});

test('the name projection decides again when it takes in, sees GTD\'s renames the note still lacks, and never lists a name GTD gave', () => {
  const rows = new Map<string, Baseline>([['p1:name', baseline('A', '"A"', { seen: 3 })]]);
  let stored: ProjectState = { id: 'p1', title: 'A', status: 'active', areaIds: [], deferUntil: null };
  let changed = 0;
  const renamed: string[] = [];
  const edits = noteEdits({ fields: { sequence: () => 9, get: (id, field) => rows.get(`${id}:${field}`)!, put: (id, field, row) => { rows.set(`${id}:${field}`, row); },
    changed: () => changed, gave: (_id, title) => title === 'C', holds: () => [], dropped: () => {}, undrop: () => {} }, project: () => stored, transaction: run => run(),
    defer: () => ({ state: 'invalid' }), wake: () => ({ state: 'invalid' }), setStatus: () => ({ state: 'invalid' }), done: async () => ({ state: 'invalid' }), file: () => ({ state: 'invalid' }), reproject: () => {}, generation: () => undefined,
    rename: ({ title }) => { renamed.push(title); return { state: 'applied', project: { ...stored, title } }; }, taken: () => false, areaPath: () => undefined,
    today: () => '2026-12-11', now: () => 0, date: () => true, newId: () => 'n', log: { info() {}, warn() {} } }).projection;
  const seen = { ...stored };
  assert.equal(edits.name(seen, 'B').kind, 'take_in');
  // An agent renamed the Project while the note was read: nothing is taken in.
  stored = { ...stored, title: 'C' }; changed = 5;
  assert.equal(edits.takeName(seen, 'B', () => true), 'changed');
  assert.deepEqual(renamed, []);
  // The note still shows A after GTD's rename to C, which Obsidian refused: GTD's rename is seen, and a later B is the owner's.
  assert.equal(edits.name(stored, 'A').kind, 'same');
  edits.saw(stored, 7);
  assert.equal(rows.get('p1:name')!.seen, 7);
  assert.equal(edits.name(stored, 'B').kind, 'take_in');
  // A name GTD itself gave, still on the note after a later GTD rename, is GTD's to replace and not listed.
  changed = 8;
  assert.deepEqual(edits.name({ ...stored, title: 'D' }, 'C'), { kind: 'gtd', listed: false });
  assert.deepEqual(edits.name({ ...stored, title: 'D' }, 'B'), { kind: 'gtd', listed: true });
});

test('a note\'s folder is a move only when it is neither the folder GTD last put it in nor its status\'s, and the later change wins', () => {
  const active = baseline('active', JSON.stringify('active'));
  const status = (place: Parameters<typeof decideStatus>[0]['place'], base: Baseline, rest: Partial<Parameters<typeof decideStatus>[0]> = {}) =>
    decideStatus({ place, baseline: base, status: 'active', changed: 0, folderKept: true, ...rest });
  assert.equal(status('active', active).kind, 'same');
  assert.deepEqual(status('someday', active), { kind: 'take_in', status: 'someday' });
  assert.deepEqual(status('done', active), { kind: 'take_in', status: 'done' });
  // GTD changed the status after it last found the note unmoved: GTD's change came later, and the move is listed.
  assert.deepEqual(status('someday', active, { changed: 6 }), { kind: 'gtd', listed: true });
  // A note already in its Project's status folder, however it got there, is adopted.
  assert.equal(status('someday', active, { status: 'someday' }).kind, 'adopt');
  // A folder renamed is never a move; a folder of the owner's own is left alone until GTD changes the status.
  assert.deepEqual(status('done', active, { folderKept: false }), { kind: 'hold', reason: 'status_folder_renamed' });
  assert.equal(status('own', active).kind, 'own');
  assert.deepEqual(status('own', active, { changed: 6 }), { kind: 'gtd', listed: false });
  // Before GTD took in moves: a note in another folder is held until one side changes, then a further move is taken in.
  const seeded = baseline('active', null);
  assert.deepEqual(status('someday', seeded), { kind: 'hold', reason: 'note_differs_status' });
  const held = { ...seeded, hold: 'note_differs_status', held: JSON.stringify('someday') };
  assert.equal(status('someday', held).kind, 'standing');
  assert.deepEqual(status('done', held), { kind: 'take_in', status: 'done' });
  assert.equal(status('active', { ...active, hold: 'status_folder_renamed', held: JSON.stringify('done') }).kind, 'clear');
  // Back in Done after a reopen is a move like any other (Plan 076), even with a Done folder an earlier build recorded as
  // replaced; GTD's own later change still wins.
  const reopened = { ...active, replaced: JSON.stringify('done') };
  assert.deepEqual(status('done', reopened), { kind: 'take_in', status: 'done' });
  assert.deepEqual(status('someday', reopened), { kind: 'take_in', status: 'someday' });
  assert.deepEqual(status('done', reopened, { changed: 6 }), { kind: 'gtd', listed: true });
  // Reopened in GTD, its own move of the note out of Done not yet landed: the note is where GTD last put it, and GTD's change wins.
  assert.equal(status('done', baseline('done', JSON.stringify('done'))).kind, 'same');
  assert.deepEqual(status('active', { ...baseline('someday', JSON.stringify('someday')), replaced: JSON.stringify('active') }, { status: 'someday' }),
    { kind: 'take_in', status: 'active' });
});

test('the day after a date crosses months, years and the change of clocks', () => {
  assert.deepEqual(['2026-12-11', '2026-12-31', '2027-02-28', '2028-02-28', '2026-03-07', '2026-11-01'].map(dayAfter),
    ['2026-12-12', '2027-01-01', '2027-03-01', '2028-02-29', '2026-03-08', '2026-11-02']);
});

test('a move GTD replaced says which folder it moved the note out of and what keeps that status', () => {
  for (const typed of ['Active', 'Deferred', 'Someday', 'Done'])
    assert.equal(droppedWords('status', typed), `GTD moved the project note out of the ${typed} folder, because its own change to the project's status came later. To make the project ${typed}, change its status in GTD or move the note to the ${typed} folder again.`);
  for (const reason of ['note_differs_status', 'status_folder_renamed'])
    assert.match(holdWords('project', 'note', reason), /until .*the project's status is changed in GTD\.$/);
});

test('a value GTD replaced, taken back in, is counted in one log line per field with no name or value, and its record kept until then', async () => {
  const yard = canonical('area', 'Areas/Yard.md'), march = canonical('defer', '2027-03-01');
  const rows = new Map<string, Baseline>([['p1:area', baseline('["k"]', canonical('area', 'Areas/Kitchen.md'), { replaced: yard })],
    ['p1:defer', baseline('2027-04-01', canonical('defer', '2027-04-01'), { replaced: march })], ['p1:name', baseline('t', '"t"')]]);
  const info: string[] = [], filed: string[][] = [], deferred: string[] = [];
  let project: ProjectState = { id: 'p1', title: 't', status: 'deferred', areaIds: ['k'], deferUntil: '2027-04-01' };
  const edits = noteEdits({ fields: { sequence: () => 1, get: (id, field) => rows.get(`${id}:${field}`)!, put: (id, field, row) => { rows.set(`${id}:${field}`, row); },
    changed: () => 0, gave: () => false, holds: () => [], dropped: () => {}, undrop: () => {} }, project: () => project, transaction: run => run(),
    defer: ({ date }) => { deferred.push(date); project = { ...project, deferUntil: date }; return { state: 'applied', project }; },
    wake: () => ({ state: 'invalid' }), setStatus: () => ({ state: 'invalid' }), done: async () => ({ state: 'invalid' }),
    file: ({ areaIds }) => { filed.push(areaIds); project = { ...project, areaIds }; return { state: 'applied', project }; },
    reproject: () => {}, generation: () => undefined, rename: () => ({ state: 'invalid' }), taken: () => false, areaPath: id => ({ k: 'Areas/Kitchen.md', y: 'Areas/Yard.md' })[id],
    today: () => '2026-12-11', now: () => 0, date: () => true, newId: () => 'n', log: { info: line => { info.push(line); }, warn() {} } });
  const names: AreaNames = { lookup: ref => String(ref), live: () => true, areaAt: path => ({ 'Areas/Kitchen.md': 'k', 'Areas/Yard.md': 'y' })[path],
    declared: async () => undefined, former: () => [], isArea: () => true };
  const owner = { projectId: 'p1', generation: 'g', path: 'p.md' };
  // The record of what GTD replaced is kept through a look that finds the note unedited.
  await edits.look(owner, { id: 'p1', area: 'Areas/Kitchen.md', 'defer-until': '2027-04-01' }, names);
  edits.passed();
  assert.deepEqual([rows.get('p1:area')!.replaced, rows.get('p1:defer')!.replaced, info], [yard, march, []]);
  await edits.look(owner, { id: 'p1', area: 'Areas/Yard.md', 'defer-until': '2027-03-01' }, names);
  edits.passed();
  assert.deepEqual([filed, deferred], [[['y']], ['2027-03-01']]);
  // Taken in once: the record is forgotten, and the next pass logs nothing more.
  assert.deepEqual([rows.get('p1:area')!.replaced, rows.get('p1:defer')!.replaced], [null, null]);
  assert.deepEqual(info, ['GTD note_fields stage=take_in taken_in=2 held=0 gtd_won=0 stale=0',
    'GTD note_fields stage=take_in outcome=taken_in_replaced field=area count=1', 'GTD note_fields stage=take_in outcome=taken_in_replaced field=defer count=1']);
  await edits.look(owner, { id: 'p1', area: 'Areas/Yard.md', 'defer-until': '2027-03-01' }, names);
  edits.passed();
  assert.equal(info.length, 3);
});

test('GTD\'s write of an Area or a date changed to another date records the text it replaced; a date added or removed records none', () => {
  const rows = new Map<string, Baseline>();
  let project: ProjectState = { id: 'p1', title: 't', status: 'active', areaIds: ['g'], deferUntil: null };
  const edits = noteEdits({ fields: { sequence: () => 1, get: (id, field) => rows.get(`${id}:${field}`) ?? baseline('', null), put: (id, field, row) => { rows.set(`${id}:${field}`, row); },
    changed: () => 0, gave: () => false, holds: () => [], dropped: () => {}, undrop: () => {} }, project: () => project, transaction: run => run(),
    defer: () => ({ state: 'invalid' }), wake: () => ({ state: 'invalid' }), setStatus: () => ({ state: 'invalid' }), done: async () => ({ state: 'invalid' }),
    file: () => ({ state: 'invalid' }), reproject: () => {}, generation: () => undefined, rename: () => ({ state: 'invalid' }), taken: () => false, areaPath: () => undefined,
    today: () => '2026-12-11', now: () => 0, date: () => true, newId: () => 'n', log: { info() {}, warn() {} } });
  edits.projection.written(project, { area: 'Areas/Garden.md' }, 3, { area: 'Areas/Workshop.md' });
  assert.equal(rows.get('p1:area')!.replaced, canonical('area', 'Areas/Workshop.md'));
  project = { ...project, status: 'deferred', deferUntil: '2027-01-22' };
  edits.projection.written(project, { defer: '2027-01-22' }, 4, { 'defer-until': '2027-01-15' });
  assert.equal(rows.get('p1:defer')!.replaced, canonical('defer', '2027-01-15'));
  edits.projection.written(project, { defer: '2027-01-22' }, 5, {});
  assert.equal(rows.get('p1:defer')!.replaced, null);
  edits.projection.written({ ...project, status: 'active', deferUntil: null }, { defer: undefined }, 6, { 'defer-until': '2027-01-22' });
  assert.equal(rows.get('p1:defer')!.replaced, null);
});

test('at start, a hold an earlier build kept for an Area or date GTD replaced, or a note back in Done after a reopen, clears; every other hold is kept exactly as stored', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE gtd_project_journal (sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL, project_id TEXT NOT NULL, command TEXT NOT NULL,
      before_value TEXT, after_value TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
    CREATE TABLE gtd_project_fields (project_id TEXT NOT NULL, field TEXT NOT NULL, note TEXT, value TEXT NOT NULL, seen INTEGER NOT NULL, hold TEXT,
      held TEXT, replaced TEXT, PRIMARY KEY (project_id, field)) STRICT;
    CREATE TABLE gtd_projects (id TEXT PRIMARY KEY, title TEXT, status TEXT, area_ids TEXT, defer_until TEXT) STRICT`);
  const insert = db.prepare('INSERT INTO gtd_project_fields VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const kept = [['p1', 'area', 'area_unmatched'], ['p2', 'area', 'area_refused'], ['p3', 'defer', 'defer_unreadable'], ['p4', 'defer', 'defer_passed'],
    ['p5', 'defer', 'defer_status'], ['p6', 'area', 'note_differs_area'], ['p7', 'defer', 'note_differs_defer'], ['p8', 'name', 'note_differs_name'],
    ['p9', 'name', 'name_unusable'], ['p10', 'status', 'note_differs_status'], ['p11', 'status', 'status_folder_renamed'], ['p13', 'area', null]];
  for (const [id, field, hold] of kept) insert.run(id, field, '"n"', 'v', 7, hold, hold && '"h"', field === 'status' ? '"done"' : '"r"');
  insert.run('p14', 'area', '["Areas/Garden.md"]', '["g"]', 7, 'area_replaced', '["Areas/Workshop.md"]', '["Areas/Workshop.md"]');
  insert.run('p15', 'defer', '"2027-01-22"', '2027-01-22', 7, 'defer_replaced', '"2027-01-15"', '"2027-01-15"');
  insert.run('p16', 'status', '"active"', 'active', 7, 'status_replaced', '"done"', '"done"');
  const all = () => db.prepare('SELECT * FROM gtd_project_fields ORDER BY project_id, field').all() as Record<string, unknown>[];
  const before = all();
  sqliteNoteFields(db as never);
  const after = all();
  // Only the three retired holds change: their hold and held text go, and the rest of the record stays.
  const retired = ['p14', 'p15', 'p16'];
  assert.deepEqual(after.filter(row => !retired.includes(row.project_id as string)), before.filter(row => !retired.includes(row.project_id as string)));
  assert.deepEqual(after.filter(row => retired.includes(row.project_id as string)), before.filter(row => retired.includes(row.project_id as string))
    .map(row => ({ ...row, hold: null, held: null })));
  db.close();
});
