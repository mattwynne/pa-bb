import assert from 'node:assert/strict';
import test from 'node:test';
import { checks } from '../application/checks.ts';
import { inStep, type Hold, type InStepStore } from '../application/in-step.ts';
import { keepingPeople } from '../application/listings.ts';
import { byReason, propertiesUnreadable, showingReason, unreadableNotes } from '../application/unreadable-notes.ts';
import { holdWords } from '../domain/hold-words.ts';

const words = 'Obsidian cannot read the properties at the top of {note}. Open the note in Obsidian and correct them; GTD leaves the note alone until they can be read, then takes it in again.';

const peopleWords = 'Obsidian cannot read the properties at the top of the People note. Open the note in Obsidian and correct them; GTD takes it in again once they can be read.';

test('the words name the note, in every place a hold can appear; only a People note gets its own', () => {
  for (const part of ['note', 'todo', 'relationships', 'standard', 'conversations', 'person'] as const) {
    for (const [owner, note] of [['project', 'the project note'], ['area', 'the Area note']] as const) {
      assert.equal(holdWords(owner, part, propertiesUnreadable), words.replace('{note}', note));
      assert.notEqual(holdWords(owner, part, propertiesUnreadable), peopleWords);
    }
    // GTD keeps trying to write the person's ID to the note, so these words do not say it leaves the note alone.
    assert.equal(holdWords('person', part, propertiesUnreadable), peopleWords);
  }
});

test('a note the latest complete listing found unreadable shows properties_unreadable for whatever GTD recorded, and only then', () => {
  const notes = unreadableNotes();
  assert.equal(notes.reason('project', 'Projects/Active/A.md', 'binding'), 'binding', 'before any listing, what was recorded');
  notes.listed('project', ['Projects/Active/A.md']);
  for (const recorded of ['binding', 'note_missing', 'unavailable', 'inventory', 'area_unmatched,name_unusable'])
    assert.equal(notes.reason('project', 'Projects/Active/A.md', recorded), propertiesUnreadable, recorded);
  // Nothing recorded, nothing shown.
  assert.equal(notes.reason('project', 'Projects/Active/A.md', null), null);
  assert.equal(notes.reason('project', 'Projects/Active/A.md', undefined), undefined);
  // A sync conflict keeps its own words, alone or with others.
  assert.equal(notes.reason('project', 'Projects/Active/A.md', 'conflict'), 'conflict');
  assert.equal(notes.reason('project', 'Projects/Active/A.md', 'area_unmatched,conflict'), 'area_unmatched,conflict');
  // Another note, another owner's folder, or no note: what was recorded.
  assert.equal(notes.reason('project', 'Projects/Active/B.md', 'binding'), 'binding');
  assert.equal(notes.reason('area', 'Projects/Active/A.md', 'unavailable'), 'unavailable');
  assert.equal(notes.reason('project', null, 'binding'), 'binding');
  // The next complete listing replaces the copy: a corrected note shows what was recorded again.
  notes.listed('project', []);
  assert.equal(notes.reason('project', 'Projects/Active/A.md', 'binding'), 'binding');
});

test('a note with a conflict copy beside it keeps what was recorded, as the out-of-step view keeps the conflict', () => {
  const beside = new Set(['Projects/Active/A.md']);
  const notes = unreadableNotes(path => beside.has(path));
  notes.listed('project', ['Projects/Active/A.md', 'Projects/Active/B.md']);
  assert.equal(notes.reason('project', 'Projects/Active/A.md', 'note_missing'), 'note_missing');
  assert.equal(notes.reason('project', 'Projects/Active/B.md', 'note_missing'), propertiesUnreadable);
  beside.clear();
  assert.equal(notes.reason('project', 'Projects/Active/A.md', 'note_missing'), propertiesUnreadable, 'once the copy has gone');
});

test('the copy\'s revision moves when, and only when, a complete listing changes it or the conflicts beside its notes change, so an open page refreshes', () => {
  const notes = unreadableNotes();
  const at = () => notes.revision();
  const start = at();
  notes.listed('project', []);
  assert.equal(at(), start, 'a first listing with nothing unreadable changes nothing shown');
  notes.listed('project', ['Projects/Active/A.md']);
  assert.equal(at(), start + 1);
  notes.listed('project', ['Projects/Active/A.md']);
  assert.equal(at(), start + 1, 'the same listing again');
  notes.listed('area', ['Areas/Home.md']);
  assert.equal(at(), start + 2, 'another folder');
  notes.listed('project', ['Projects/Active/B.md']);
  assert.equal(at(), start + 3, 'one note for another');
  notes.listed('project', []);
  assert.equal(at(), start + 4, 'corrected');
  notes.conflicts([], []);
  assert.equal(at(), start + 4, 'a first conflict check finding none');
  notes.conflicts([], ['Projects/Active/A.md']);
  assert.equal(at(), start + 5, 'a sync conflict found');
  notes.conflicts(['Projects/Active/A.md'], ['Projects/Active/A.md']);
  assert.equal(at(), start + 5, 'the same conflict again');
  notes.conflicts(['Projects/Active/A.md'], []);
  assert.equal(at(), start + 6, 'the conflict gone');
  const restarted = unreadableNotes();
  restarted.conflicts(['Projects/Active/A.md'], []);
  assert.equal(restarted.revision(), 1, 'after a restart, a conflict GTD saved before it is found gone');
});

test('counts by reason are in reason order, as catalog status gave them', () => {
  assert.deepEqual(byReason(['unavailable', 'binding', 'unavailable']), [{ reason: 'binding', count: 1 }, { reason: 'unavailable', count: 2 }]);
  assert.deepEqual(byReason([]), []);
});

test('a Standard\'s or conversations\' view shows the reason, and changes nothing else', () => {
  const view = { text: 'T', version: 'v', notUpdated: { id: 'area-1', reason: 'unavailable' } };
  const shown = showingReason({ view: (id: string) => id === 'area-1' ? view : id === 'none' ? null : { text: 'U', version: 'w' }, other: 1 },
    (_id, recorded) => recorded === 'unavailable' ? propertiesUnreadable : recorded);
  assert.deepEqual(shown.view('area-1'), { ...view, notUpdated: { id: 'area-1', reason: propertiesUnreadable } });
  assert.deepEqual(shown.view('area-2'), { text: 'U', version: 'w' });
  assert.equal(shown.view('none'), null);
  assert.equal(shown.other, 1);
});

test('only a complete People listing changes GTD\'s copy of the notes it cannot read', async () => {
  let listing = { source: 'vault', complete: true, notes: [{ path: 'People/A.md', malformed: true }, { path: 'People/B.md' }] };
  const kept: string[][] = [];
  const source = keepingPeople({ peopleFolder: 'People', readPeople: async (_signal: AbortSignal) => listing }, { copyNotes: () => true }, paths => kept.push(paths));
  await source.readPeople(AbortSignal.timeout(1000));
  listing = { ...listing, complete: false, notes: [] };
  await source.readPeople(AbortSignal.timeout(1000));
  assert.deepEqual(kept, [['People/A.md']]);
});

/** The in-step view over fixed records: Paint the fence's note is unreadable; Sweep's is not. */
function view(holds: Hold[], listed: string[] = ['Projects/Paint the fence.md']) {
  const notes = unreadableNotes();
  notes.listed('project', listed);
  const entities = [{ owner: 'project' as const, id: 'p1', name: 'Paint the fence', path: 'Projects/Paint the fence.md' },
    { owner: 'project' as const, id: 'p2', name: 'Sweep', path: 'Projects/Sweep.md' }];
  const store: InStepStore = { transaction: run => run(), holds: id => holds.filter(hold => !id || hold.id === id), pending: () => [],
    entities: () => entities, dropped: () => [] };
  const copy = { source: 'vault', folder: 'Projects', items: entities.map(entity => entity.path) };
  return inStep({ store, jobs: checks({ put() {}, all: () => [], owners: () => 0 }, () => 0), imported: () => true, clock: () => 0,
    copies: () => ({ projects: copy }), undelivered: () => [], href: (owner, id) => `/${owner}/${id}`, unreadable: notes });
}
const hold = (id: string, part: Hold['part'], reason: string): Hold => ({ owner: 'project', id, name: id === 'p1' ? 'Paint the fence' : 'Sweep', part, reason });

test('an unreadable note is held on its note, once, whatever GTD recorded for it, and is not called gone', () => {
  const read = view([hold('p1', 'note', 'note_missing'), hold('p1', 'relationships', 'unavailable'), hold('p1', 'todo', 'binding'),
    hold('p2', 'todo', 'heading_missing')]).read();
  assert.deepEqual(read.holds.map(({ id, part, reason }) => ({ id, part, reason })),
    [{ id: 'p1', part: 'note', reason: propertiesUnreadable }, { id: 'p2', part: 'todo', reason: 'heading_missing' }]);
  assert.equal(read.holds[0]!.words, words.replace('{note}', 'the project note'));
  assert.deepEqual(read.gone, []);
});

test('each page status line gives the same reason; a sync conflict GTD recorded keeps its words everywhere', () => {
  const held = view([hold('p1', 'relationships', 'unavailable'), hold('p1', 'todo', 'binding')]);
  assert.deepEqual([held.hold('p1', 'todo'), held.hold('p1', 'relationships'), held.hold('p1', 'standard')],
    [{ id: 'p1', reason: propertiesUnreadable }, { id: 'p1', reason: propertiesUnreadable }, undefined]);
  const conflicted = view([hold('p1', 'relationships', 'conflict'), hold('p1', 'todo', 'binding')]);
  assert.deepEqual(conflicted.read().holds.map(({ part, reason }) => ({ part, reason })),
    [{ part: 'relationships', reason: 'conflict' }, { part: 'todo', reason: 'binding' }]);
  assert.deepEqual([conflicted.hold('p1', 'todo'), conflicted.hold('p1', 'relationships')],
    [{ id: 'p1', reason: 'binding' }, { id: 'p1', reason: 'conflict' }]);
});

test('a note GTD recorded nothing for shows nothing, unreadable or not; a readable note keeps its words', () => {
  assert.deepEqual(view([]).read().holds, []);
  assert.deepEqual(view([hold('p1', 'todo', 'binding')], []).read().holds.map(({ reason }) => reason), ['binding']);
});
