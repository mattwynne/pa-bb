import { actionMarkers, actionSpans, changeActions } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { actionTextCharacters, actionTextLimit, duplicateTitle, sameOrder, sameValues, type BoundAction } from '../domain/action.ts';

export type TodoNewline = '\n' | '\r\n';
type TodoBase = { text: string; actions: readonly BoundAction[]; newline?: TodoNewline };
export class TodoSectionError extends Error {
  constructor(readonly reason: 'section' | 'nested_actions' | 'gtd_fault' = 'section') { super(reason); }
}

const blankEdges = /^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g;
export const todoNewline = (text: string) => text.includes('\r\n') ? '\r\n' : '\n';
export const normalizedTodo = (text: string, newline = todoNewline(text)) =>
  text.replace(/\r\n?/g, '\n').replace(blankEdges, '').replace(/\n/g, newline);

export function observeTodo(text: string, newline = todoNewline(text)) {
  // Obsidian can mask comments and HTML before the CommonMark section parse.
  // It also reports quoted tasks, which GTD's span writer cannot address.
  if (text.length > 16000 || text !== normalizedTodo(text, newline) || text.startsWith('\uFEFF') ||
      /%%|<(?:\/?[A-Za-z][\w-]*(?=[\s/>])|[!?])/u.test(text) ||
      /^(?:[ \t]|(?:[-+*]|\d{1,9}[.)])[ \t]+)*>/mu.test(text)) throw new TodoSectionError();
  const rows = actionSpans(text).map(span => {
    const { body, names } = splitActionContexts(span.action.text);
    return { span, value: { title: body.trim(), status: span.action.status, contexts: names } };
  });
  const values = rows.map(row => row.value);
  if (values.some(({ title }) => title.length > actionTextLimit || !actionTextCharacters.test(title)) ||
      duplicateTitle(values) !== undefined) throw new TodoSectionError();
  return rows;
}

/** GTD's actions as plain task lines, for a page where GTD cannot place them in the note's own text. */
export const plainTodo = (target: readonly BoundAction[], newline: TodoNewline = '\n') => target
  .map(row => `- [${actionMarkers[row.status]}] ${withActionContexts(row.title, '', [...row.contexts])}`).join(newline);

export function renderTodo(base: TodoBase, target: readonly BoundAction[]) {
  const newline = base.newline ?? todoNewline(base.text);
  const byId = new Map(target.map(row => [row.id, row]));
  const baseIds = new Set(base.actions.map(row => row.id));
  const boundTarget = target.filter(row => baseIds.has(row.id));
  let bound = base.actions.slice();
  let text = base.text;
  const verify = () => {
    // The section read before GTD changed it; text GTD wrote that does not read back is GTD's fault.
    const rows = (() => { try { return observeTodo(text, newline); } catch { throw new TodoSectionError('gtd_fault'); } })();
    if (rows.length !== bound.length || rows.some(({ value }, index) => !sameValues(value, bound[index])))
      throw new TodoSectionError('gtd_fault');
    return rows;
  };
  let rows = verify();
  if (!sameOrder(bound.filter(row => byId.has(row.id)).map(row => row.id), boundTarget.map(row => row.id)))
    throw new TodoSectionError('gtd_fault');

  for (let index = bound.length - 1; index >= 0; index--) {
    const before = bound[index];
    if (byId.has(before.id)) continue;
    const result = changeActions(text, { operation: 'delete', line: rows[index].span.action.line });
    if ('reason' in result) throw new TodoSectionError(result.reason === 'nested_actions' ? 'nested_actions' : 'section');
    bound.splice(index, 1);
    text = result.text.replace(blankEdges, '');
    rows = verify();
  }
  for (const [index, before] of bound.entries()) {
    const after = byId.get(before.id)!;
    if (sameValues(before, after)) continue;
    const result = changeActions(text, { operation: 'edit', line: rows[index].span.action.line,
      ...(before.title !== after.title && { text: after.title }),
      ...(!sameOrder(before.contexts, after.contexts) && { contexts: [...after.contexts] }),
      ...(before.status !== after.status && { status: after.status }) });
    if ('reason' in result) throw new TodoSectionError();
    bound[index] = after;
    text = result.text;
    rows = verify();
  }

  // Insert a missing prefix using the legacy add position. A restored action
  // elsewhere needs a proven top-level predecessor and its item boundary.
  const firstBound = target.findIndex(row => baseIds.has(row.id));
  const prefix = firstBound < 0 ? target.length : firstBound;
  for (let index = prefix - 1; index >= 0; index--) {
    const row = target[index];
    const result = changeActions(text, { operation: 'add', text: row.title, contexts: [...row.contexts] });
    text = normalizedTodo(result.text!, newline).replace(/^- \[ \]/u, `- [${actionMarkers[row.status]}]`);
    bound.unshift(row);
    rows = verify();
  }
  for (let index = prefix; index < target.length; index++) {
    const row = target[index];
    if (baseIds.has(row.id)) continue;
    const { itemStart, itemEnd } = rows[index - 1].span;
    const bullet = text[itemStart];
    if ((itemStart !== 0 && text[itemStart - 1] !== '\n') || !'+*-'.includes(bullet)) throw new TodoSectionError();
    const end = text.indexOf('\n', itemEnd);
    const line = `${bullet} [${actionMarkers[row.status]}] ${withActionContexts(row.title, '', [...row.contexts])}`;
    text = end < 0 ? text + newline + line : text.slice(0, end + 1) + line + newline + text.slice(end + 1);
    bound.splice(index, 0, row);
    rows = verify();
  }
  return text;
}
