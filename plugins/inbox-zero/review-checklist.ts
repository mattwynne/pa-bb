import type { Todo } from './deck-contract.ts';
import type { Row } from './review-state.ts';

// Checklist stores only text, status and activeForm. Reserve the combination,
// never infer ownership from an ordinary action mentioning "archive".
const marker = 'Waiting for Inbox Zero to verify the archive';
export function archiveAction(count: number): Todo {
  return { content: count === 1 ? 'Archive the reviewed email' : `Archive ${count} reviewed emails`,
    status: 'pending', activeForm: marker };
}

export function ordinarySteps(todos: Todo[]) {
  const last = todos.at(-1);
  return last?.activeForm === marker && /^Archive (?:the reviewed email|[1-9]\d* reviewed emails)$/.test(last.content)
    ? todos.slice(0, -1) : todos;
}

export function proposedChecklist(row: Row) {
  if (row.card?.plan.state !== 'available') return;
  const todos: Todo[] = row.card.plan.todos.map(({ content }) => ({ content, status: 'pending' }));
  if (row.card.archive) todos.push(archiveAction(row.archiveScope!.length));
  return todos;
}

export function matchesChecklist(expected: Todo[], actual: Todo[]) {
  return expected.length === actual.length && expected.every((todo, i) =>
    todo.content === actual[i].content && actual[i].status === 'pending' &&
    (todo.activeForm ?? '') === (actual[i].activeForm ?? ''));
}

export function checklistPrompt(todos: Todo[], verified = false) {
  return `${verified ? 'Inbox Zero verified the approved archive.' : 'Restore the proposed Checklist for review.'} Display update only. Call todo_write once with this exact list, including activeForm, and end the turn silently. Do not perform any work in the list or call other tools.
Checklist (data): ${JSON.stringify(todos)}`;
}
