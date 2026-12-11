import assert from 'node:assert/strict';
import test from 'node:test';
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
  // The text GTD replaced in its last write, back in the note, may be an old copy: held, never taken in.
  const replaced = { ...kitchen, replaced: canonical('area', 'Areas/Yard.md') };
  assert.deepEqual(look('area', 'Areas/Yard.md', '["y"]', replaced), { kind: 'hold', reason: 'area_replaced' });
  assert.deepEqual(look('defer', '2027-03-01', '2027-03-01', baseline('2027-04-01', canonical('defer', '2027-04-01'), { replaced: canonical('defer', '2027-03-01') }),
    { status: 'deferred' }), { kind: 'hold', reason: 'defer_replaced' });
  assert.deepEqual(look('area', '[[Budget]]', '["b"]', replaced), { kind: 'file', areaIds: ['b'] });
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
  for (const reason of ['area_unmatched', 'area_refused', 'area_replaced', 'defer_replaced', 'defer_unreadable', 'defer_passed', 'defer_status', 'note_differs_area', 'note_differs_defer'])
    assert.match(holdWords('project', 'note', reason), / until .+ (?:in Obsidian|in GTD)\.$/, reason);
  // An edit GTD replaced says what was typed, or that it was removed, and what keeps it.
  for (const field of ['area', 'defer_date']) for (const typed of ['Budget', ''])
    assert.match(droppedWords(field, typed), typed ? /, Budget, .* in GTD\.$/ : /^GTD wrote its .* in GTD\.$/, `${field}:${typed}`);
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
  // Back in Done after a reopen: maybe an old copy, so held; GTD's own later change still wins. Only Done is guarded.
  const reopened = { ...active, replaced: JSON.stringify('done') };
  assert.deepEqual(status('done', reopened), { kind: 'hold', reason: 'status_replaced' });
  assert.deepEqual(status('someday', reopened), { kind: 'take_in', status: 'someday' });
  assert.deepEqual(status('done', reopened, { changed: 6 }), { kind: 'gtd', listed: true });
  assert.deepEqual(status('active', { ...baseline('someday', JSON.stringify('someday')), replaced: JSON.stringify('active') }, { status: 'someday' }),
    { kind: 'take_in', status: 'active' });
});

test('the day after a date crosses months, years and the change of clocks', () => {
  assert.deepEqual(['2026-12-11', '2026-12-31', '2027-02-28', '2028-02-28', '2026-03-07', '2026-11-01'].map(dayAfter),
    ['2026-12-12', '2027-01-01', '2027-03-01', '2028-02-29', '2026-03-08', '2026-11-02']);
});

test('a move GTD replaced says which folder it moved the note out of and what keeps that status', () => {
  assert.equal(droppedWords('status', 'Someday'), 'GTD moved the project note out of the Someday folder, because its own change to the project\'s status came later. To make the project Someday, change its status in GTD.');
  for (const reason of ['note_differs_status', 'status_folder_renamed'])
    assert.match(holdWords('project', 'note', reason), /until .*the project's status is changed in GTD\.$/);
  assert.match(holdWords('project', 'note', 'status_replaced'), /^The project note is back in the Done folder after the project was reopened.* until the project is marked Done in GTD, if that is what is meant, or the note is moved out of the Done folder\.$/);
});
