import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { holdWords, type HoldOwner, type HoldPart } from '../domain/hold-words.ts';
import { readAgainHolds } from '../application/todo-look.ts';
import { propertiesUnreadable } from '../application/unreadable-notes.ts';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const sources = ['adapters/', 'application/', 'core/'].flatMap(folder => readdirSync(new URL(folder, root))
  .filter(name => name.endsWith('.ts')).map(name => read(folder + name)));
const category = /^[a-z]+(?:_[a-z]+)*$/;
/** Every category a hold, flag or failure in GTD's code can record, read from the code that records it. */
function produced() {
  const found = new Set(['section', 'conflict', 'unavailable', 'move_pending']); // The TODO audit's `reason()` and moves.
  for (const source of sources) for (const line of source.split('\n')) {
    const call = /new (?:Projection)?Hold\(|\bhold\(|recordHold\(|\.flag\(|\bfailed\(/.exec(line);
    // A literal compared with is a provider outcome being read, not a category being recorded.
    if (call) for (const [, literal] of line.slice(call.index).matchAll(/(?<![!=]== )'([a-z_]+)'/g)) if (category.test(literal!)) found.add(literal!);
  }
  // The take-ins record these through their own outcome types.
  for (const literal of ['standard_invalid', 'standard_edited', 'section_refused', 'section_unreadable', 'conversations_edited', 'conversations_invalid'])
    assert.ok(sources.some(source => source.includes(`'${literal}'`)) && found.add(literal), literal);
  return found;
}
const fallback = holdWords('project', 'note', 'no_such_category');
const placements: [HoldOwner, HoldPart][] = [['project', 'note'], ['project', 'todo'], ['project', 'relationships'], ['project', 'conversations'],
  ['area', 'note'], ['area', 'standard'], ['area', 'todo'], ['person', 'person']];

test('every hold category GTD can record has its own words, in every place it can appear', () => {
  assert.deepEqual([...produced()].filter(reason => placements.some(([owner, part]) => holdWords(owner, part, reason) === fallback)), []);
});
test('every category with words is one GTD can record, or shows in place of one', () => {
  const source = read('domain/hold-words.ts').split('export const jobWords')[0]!;
  const table = source.slice(source.indexOf('const words'), source.indexOf('export function holdWords'));
  const named = new Set([...table.matchAll(/\b([a-z_]+)(?:: (?:edited|invalid|refused\(|[`'"])| = words)/g), ...source.matchAll(/reason === '([a-z_]+)'/g)]
    .map(([, name]) => name!));
  // GTD shows this for a note Obsidian cannot read the properties of, whatever it recorded (Plan 071).
  const all = produced().add(propertiesUnreadable);
  assert.deepEqual([...named].filter(name => !all.has(name)), []);
});
test('every TODO hold says that GTD tries again, what the owner does, or that the fault is GTD\'s', () => {
  const clears = ['unavailable', 'inventory', 'legacy_pending', 'receipt', 'observation'];
  const waits = ['section', 'heading_missing', 'first_task', 'duplicate_action', 'conflict', 'scope', 'binding'];
  const declared = [...read('adapters/project-action-registry.ts').match(/HoldReason = ([^;]+);/)![1]!.matchAll(/'([a-z_]+)'/g)].map(([, name]) => name!);
  const recorded = produced();
  assert.deepEqual(declared.filter(reason => recorded.has(reason) && ![...clears, ...waits, 'gtd_fault'].includes(reason)), []);
  for (const owner of ['project', 'area'] as const) {
    for (const reason of clears) assert.match(holdWords(owner, 'todo', reason), /GTD (?:tries|checks) again [^.]+\.$/, reason);
    for (const reason of waits) assert.match(holdWords(owner, 'todo', reason), /^(?!.*(?:shortly|tries again)).* until .+\.$/, reason);
    assert.match(holdWords(owner, 'todo', 'gtd_fault'), /GTD's to fix\. GTD shows its own actions and leaves the note alone\.$/);
  }
  // The minute's look reads a held note again once for the holds GTD says it tries again, except an incomplete listing,
  // which another read of the note does not clear, and the legacy hold, which the TODO take-in no longer records.
  assert.deepEqual([...readAgainHolds].sort(), clears.filter(reason => reason !== 'inventory' && reason !== 'legacy_pending').sort());
});
test('a hold for a change Obsidian is still saving names the note, not a change from before GTD kept its own projects', () => {
  // Today's code no longer records this TODO hold; an older build's stored hold still shows these words.
  assert.equal(holdWords('project', 'todo', 'legacy_pending'), 'Obsidian is still saving a change to the project note. GTD tries again once it is saved.');
  assert.equal(holdWords('area', 'todo', 'legacy_pending'), 'Obsidian is still saving a change to the Area note. GTD tries again once it is saved.');
});
test('a Project filed in an Area that Obsidian has neither as a note nor as a folder says so, and what clears it', () => {
  assert.equal(holdWords('project', 'note', 'area_unresolved'), 'An Area this project is filed in has no note or folder in Obsidian. ' +
    'GTD leaves the note\'s Areas as they are until that Area has a note or the project is filed elsewhere.');
  assert.equal(holdWords('area', 'note', 'create_refused'), 'Obsidian did not create the Area note. GTD tries again shortly.');
  assert.equal(holdWords('area', 'note', 'folder_missing'),
    'The Area\'s folder is missing in Obsidian. GTD keeps the Area and makes its note beside the folder if the folder returns.');
  // A companion folder GTD could not make (056, 18b).
  assert.equal(holdWords('area', 'note', 'folder_unsupported'),
    'The Obsidian plugin cannot make the Area\'s folder yet. GTD keeps the Area and makes its folder beside the note once Obsidian can.');
  assert.equal(holdWords('area', 'note', 'folder_occupied'), 'Something else in Obsidian already has the name GTD would give the Area\'s ' +
    'folder. GTD makes nothing over it and looks again within the hour.');
  assert.equal(holdWords('area', 'note', 'folder_refused'), 'Obsidian did not make the Area\'s folder. GTD tries again within the hour.');
  assert.equal(holdWords('area', 'note', 'folder_uncertain'), 'GTD could not confirm Obsidian made the Area\'s folder. GTD looks again within the hour.');
});
