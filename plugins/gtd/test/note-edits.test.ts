import assert from 'node:assert/strict';
import test from 'node:test';
import { areaMeaning, canonical, decide, deferMeaning, noteEdits, shown, type AreaNames, type Baseline, type NoteField } from '../application/note-edits.ts';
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
    ['p2:area', baseline('[]', null)], ['p2:defer', baseline('', null)]]);
  const project: ProjectState = { id: 'p1', title: 't', status: 'active', areaIds: ['k'], deferUntil: null };
  const edits = noteEdits({ fields: { sequence: () => 1, get: (id, field) => rows.get(`${id}:${field}`)!, put: () => {}, changed: () => 0, holds: () => [], dropped: () => {}, undrop: () => {} },
    project: id => ({ ...project, id }), transaction: run => run(), defer: () => ({ state: 'invalid' }), wake: () => ({ state: 'invalid' }),
    file: () => ({ state: 'invalid' }), reproject: () => {}, areaPath: () => undefined, today: () => '2026-12-11', now: () => 0, date: () => true, newId: () => 'n',
    log: { info() {}, warn() {} } });
  const listed = (area: unknown, id = 'p1') => [{ properties: { id, area } }];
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
  const rows = new Map<string, Baseline>([['p1:area', baseline('["k"]', canonical('area', 'Areas/Kitchen.md'))], ['p1:defer', baseline('', 'null')]]);
  const warned: string[] = [];
  const project: ProjectState = { id: 'p1', title: 't', status: 'active', areaIds: ['k'], deferUntil: null };
  const edits = noteEdits({ fields: { sequence: () => 1, get: (id, field) => rows.get(`${id}:${field}`)!, put: (id, field, row) => { rows.set(`${id}:${field}`, row); },
    changed: () => 0, holds: () => [], dropped: () => {}, undrop: () => {} }, project: () => project, transaction: run => run(), defer: () => ({ state: 'invalid' }),
    wake: () => ({ state: 'invalid' }), file: () => ({ state: 'invalid' }), reproject: () => {}, areaPath: () => undefined, today: () => '2026-12-11',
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
