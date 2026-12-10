import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizedTodo, observeTodo, plainTodo, renderTodo, TodoSectionError } from '../adapters/todo-section.ts';
import { changeActions, openActions } from '../core/actions.ts';

const bind = (text: string) => ({ text, actions: observeTodo(text).map(({ value }, i) => ({ ...value, id: String(i) })) });
const layout = [
  'Preparation prose.',
  '',
  '### Put away',
  '',
  '- [X] Grouped tasks',
  '  + [/] Nested child [[Contexts/Errands|Out]]  ',
  '    A lazy continuation.',
  '',
  '1) [ ] Ordered action',
  '',
  '* [?] Legacy marker',
  '  Supporting details.',
  '',
  '* Ordinary bullet',
  '',
  '### Background',
  '',
  'Keep this text.',
];

test('the checked renderer produces the legacy span edits in sectioned and ordered TODOs', () => {
  for (const newline of ['\n', '\r\n'] as const) {
    const base = bind(layout.join(newline));
    const [group, child, ordered, marked] = base.actions;
    assert.deepEqual(openActions(base.text, 'project').map(row => [row.line, row.next]), [[6, false], [9, true]]);
    assert.equal(renderTodo(base, base.actions), base.text);
    assert.equal(renderTodo(base, [group, { ...child, status: 'todo' }, ordered, marked]),
      changeActions(base.text, { operation: 'edit', line: 6, status: 'todo' }).text);
    assert.equal(renderTodo(base, [group, child, ordered, { ...marked, title: 'Renamed marker' }]),
      changeActions(base.text, { operation: 'edit', line: 11, text: 'Renamed marker' }).text);
    assert.equal(renderTodo(base, [group, child, ordered]),
      normalizedTodo(changeActions(base.text, { operation: 'delete', line: 11 }).text!, newline));
    assert.equal(renderTodo(base, [{ id: 'new', title: 'Add', status: 'todo', contexts: ['Out'] }, ...base.actions]),
      changeActions(base.text, { operation: 'add', text: 'Add', contexts: ['Out'] }).text);
    assert.throws(() => renderTodo(base, [child, ordered, marked]), { reason: 'nested_actions' });
    // GTD's own order or text that does not read back is GTD's fault, not the note's.
    assert.throws(() => renderTodo(base, [ordered, group, child, marked]), { reason: 'gtd_fault' });
    assert.throws(() => renderTodo(base, [group, child, { ...ordered, title: '%%Hidden%%' }, marked]), { reason: 'gtd_fault' });
  }
});

test('the page fallback lists every GTD action as one plain line, even one GTD cannot write', () => {
  const rows = [{ id: 'a', title: '%%Hidden%%', status: 'todo', contexts: [] }, { id: 'b', title: 'Done', status: 'done', contexts: ['Out'] }] as const;
  assert.equal(plainTodo(rows, '\r\n').split('\r\n').length, 2);
  assert.match(plainTodo(rows), /^- \[ \] %%Hidden%%\n- \[x\] Done/);
});

test('restoration uses proven list boundaries and keeps source markers and indentation', () => {
  const base = bind('+ [>] First\n  Notes for first.\n\n* [ ] Last');
  const [first, last] = base.actions;
  const restored = { id: 'restored', title: 'Restored', status: 'done', contexts: [] } as const;
  assert.equal(renderTodo(base, [first, restored, last]), '+ [>] First\n  Notes for first.\n+ [x] Restored\n\n* [ ] Last');
  const nested = bind('- [>] First\n  * [x] Child\n\n* [ ] Last');
  assert.throws(() => renderTodo(nested, [...nested.actions.slice(0, 2), restored, nested.actions[2]]), TodoSectionError);
  assert.equal(renderTodo({ text: 'One line of prose.', actions: [], newline: '\r\n' }, [{ ...restored, status: 'todo' }]),
    '- [ ] Restored\r\n\r\nOne line of prose.');
});

test('the observer fences parser modes it cannot map and keeps exact title values', () => {
  for (const text of [
    '- [ ] Visible\n\n%%\n- [x] Hidden\n%%',
    'Paragraph <span>hidden markup</span>',
    '> - [ ] Quoted',
    'Leading prose\n\n- [x] Same\n- [ ] Same',
    'a'.repeat(16001),
    '- [ ] Mixed\n\r\n- [ ] Endings',
  ]) assert.throws(() => observeTodo(text), TodoSectionError);
  assert.deepEqual(observeTodo('~~~md\n- [ ] Example\n~~~\n\n* [-] Exact  title ^block-id  ').map(({ value }) => value),
    [{ title: 'Exact  title ^block-id', status: 'done', contexts: [] }]);
  assert.deepEqual(openActions('-\n  [ ] Task starts on another line\n\n2. [ ] Eligible', 'project').map(row => row.next), [false, true]);
});
