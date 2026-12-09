import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { holdWords, type HoldOwner, type HoldPart } from '../domain/hold-words.ts';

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
test('every category with words is one GTD can record', () => {
  const source = read('domain/hold-words.ts').split('export const jobWords')[0]!;
  const named = new Set([...source.matchAll(/^\s+([a-z_]+): [`'"]/gm), ...source.matchAll(/reason === '([a-z_]+)'/g),
    ...source.matchAll(/\b([a-z]+_refused): '/g)].map(([, name]) => name!).filter(name => category.test(name) && name.includes('_') ||
      ['binding', 'unavailable', 'inventory', 'uncertain', 'receipt', 'changed', 'observation', 'section', 'conflict', 'scope'].includes(name)));
  const all = produced();
  assert.deepEqual([...named].filter(name => !all.has(name)), []);
});
