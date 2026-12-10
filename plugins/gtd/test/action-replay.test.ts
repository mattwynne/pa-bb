// Repeating an Action change through the tools with the same operation ID: what the tool descriptions and the
// gtd-projects skill promise after a lost reply. The same input answers the first save and writes nothing more;
// different input under that ID is refused as changed.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { doors, source, type Doors } from './doors.ts';
import { actionCommits } from '../features/support/offline.ts';
import { noteOperationId } from '../core/operation-id.ts';

async function home(t: TestContext) {
  const d = await doors(i => i.notes.set('Areas/Home.md', '## TODO\n\n- [ ] Sweep the porch\n- [ ] Rake the leaves\n'));
  t.after(() => d.dispose());
  const id = (await d.tool('gtd_list_areas', {})).areas.find((area: { title: string }) => area.title === 'Home').id as string;
  return { d, A: { kind: 'area', source, id } };
}
const listed = async (d: Doors, A: object) => {
  const { version, actions } = await d.tool('gtd_list_actions', A);
  return { version: version as string, lines: actions.map(({ line }: { line: number }) => line) as number[],
    actions: actions.map(({ text, status }: { text: string; status: string }) => `${status}:${text}`) };
};
type Listed = Awaited<ReturnType<typeof listed>>;
/** Each Action change a tool offers, for the list as listed, and the same change with other input. */
const changes = [
  ['gtd_add_action', () => ({ text: 'Wash the windows' }), () => ({ text: 'Wash the car' })],
  ['gtd_edit_action', ({ version, lines }: Listed) => ({ line: lines[0], version, status: 'done' }),
    ({ version, lines }: Listed) => ({ line: lines[0], version, status: 'in_progress' })],
  ['gtd_delete_action', ({ version, lines }: Listed) => ({ line: lines[1], version }), ({ version, lines }: Listed) => ({ line: lines[0], version })],
] as const;

test('after a lost reply, the same operation ID with the same input answers the first save and writes once', async t => {
  const { d, A } = await home(t);
  for (const [tool, change] of changes) {
    const input = change(await listed(d, A));
    const operationId = noteOperationId();
    const first = await d.tool(tool, { ...A, ...input, operationId });
    assert.deepEqual(first, { outcome: 'saved_in_gtd', operationId }, tool);
    const commits = actionCommits(d.installation), after = await listed(d, A);
    // The reply was lost: the caller repeats the request as it was.
    assert.deepEqual(await d.tool(tool, { ...A, ...input, operationId }), first, tool);
    assert.equal(actionCommits(d.installation), commits, tool);
    assert.deepEqual(await listed(d, A), after, tool);
  }
});
