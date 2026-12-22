import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveAction, ordinarySteps, proposedChecklist } from '../review-checklist.ts';
import { planFixture, venueRow } from './plan-fixture.mjs';

const reminder = 'Add a reminder to lock up before 8 pm.';
async function ready(t, options) {
  const f = planFixture(options);
  t.after(() => f.deck.dispose());
  await f.prepare();
  await f.ready([reminder]);
  return f;
}
const display = f => f.sends.filter(message => message.includes('Checklist (data):'));
const approve = (f, input = f.decision()) => f.deck.approve(input, undefined, true);

test('saved Plans need their exact pinned list, then edits can leave just the verified archive', async t => {
  const f = await ready(t);
  const before = f.decision();
  await assert.rejects(approve(f));
  await f.deck.syncChecklist(before);
  assert.deepEqual(JSON.parse(display(f)[0].split('Checklist (data): ')[1]), proposedChecklist(f.email()));
  f.host.busy = false;
  f.control.todos = proposedChecklist(f.email());
  assert.deepEqual(f.control.todos.map(todo => todo.content), [reminder, 'Archive the reviewed email']);
  f.control.pinned = false;
  await assert.rejects(approve(f));
  f.control.pinned = true;
  await f.deck.revise({ ...before, change: { action: 'remove', index: 0 } });
  await assert.rejects(approve(f, before));
  await assert.rejects(approve(f));
  f.control.todos = proposedChecklist(f.email());
  assert.deepEqual(f.control.todos, [archiveAction(1)]);
  const input = f.decision();
  await approve(f, input);
  await f.until(() => display(f).length === 2);
  assert.equal(f.email().result.archiveState, 'confirmed');
  assert.deepEqual(JSON.parse(display(f)[1].split('Checklist (data): ')[1]), [{ ...archiveAction(1), status: 'completed' }]);
  await f.restart();
  await approve(f, input);
  await f.tick();
  assert.deepEqual(f.writes, ['Mvenue']);
  assert.equal(display(f).length, 2);
  assert.ok(!f.sends.some(message => message.includes('Approved plan (data)')));
});

test('an incoming reply invalidates the visible proposal before dispatch', async t => {
  const f = await ready(t);
  f.control.todos = proposedChecklist(f.email());
  f.control.stray.push({ ...venueRow, emailId: 'Mreply' });
  f.control.newMail = {};
  await assert.rejects(approve(f));
  assert.equal(f.email().card, undefined);
  assert.deepEqual(f.writes, []);
  assert.ok(!f.sends.some(message => message.includes('Approved plan (data)')));
});

test('a shared email needs fresh consent after release and ordinary archive text stays ordinary', async t => {
  let shared = true;
  const f = await ready(t, { otherPlans: () => shared ? ['other'] : [] });
  const input = f.decision(false);
  f.control.todos = proposedChecklist(f.email());
  assert.deepEqual(f.control.todos, [{ content: reminder, status: 'pending' }]);
  shared = false;
  await assert.rejects(approve(f, input));
  assert.deepEqual(proposedChecklist(f.email()).at(-1), archiveAction(1));
  const ordinary = { content: archiveAction(1).content, status: 'pending' };
  assert.deepEqual(ordinarySteps([ordinary, archiveAction(1)]), [ordinary]);
  assert.deepEqual(f.writes, []);
});

test('a pending archive never blocks verified ordinary work or gets ticked after a failed archive', async t => {
  const f = await ready(t);
  f.control.archive = 'permanent';
  f.control.todos = proposedChecklist(f.email());
  await approve(f);
  await f.until(() => f.sends.some(message => message.includes('Approved plan (data)')));
  assert.deepEqual(f.writes, []);
  f.control.todos[0].status = 'completed';
  f.host.busy = false;
  await f.until(() => f.email().status === 'needs_you');
  assert.deepEqual(f.writes, ['Mvenue']);
  assert.equal(f.control.todos.at(-1).status, 'pending');
  assert.deepEqual(display(f), []);
});
