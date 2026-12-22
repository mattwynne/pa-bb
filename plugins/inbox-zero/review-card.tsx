import React from 'react';
import type { Row } from './review-state.ts';
import { shortVancouverDate, shortVancouverTime } from './vancouver.ts';

export type { Row };
export const subjectOf = (row: Row) => row.subject || '(No subject)';

function archiveStep(row: Row) {
  if (row.archiveScope && row.archiveScope.length !== row.emailCount) return `Archive ${row.archiveScope.length} reviewed emails`;
  return row.emailCount === 1 ? 'Archive the email from this mailbox' :
    `Archive all ${row.emailCount} reviewed emails from this mailbox`;
}

export function planPreview(row: Row) {
  const { card } = row;
  if (!card || card.plan.state === 'unavailable') return 'Plan unavailable';
  return (card.plan.todos.find(todo => todo.status !== 'completed') ?? card.plan.todos[0])?.content ??
    (card.archive ? archiveStep(row) : 'Shared email stays in the Mailbox');
}

function ReceivedDate({ value, full = false }: { value: string; full?: boolean }) {
  const at = Date.parse(value);
  return <time dateTime={value}>{shortVancouverDate(at, full)}
    {full && <> · {shortVancouverTime(at)}</>}</time>;
}
export function RowMetadata({ row }: { row: Row }) {
  const { sender, receivedAt } = { sender: row.mail?.sender ?? row.skim?.sender,
    receivedAt: row.mail?.message.receivedAt ?? row.skim?.receivedAt };
  return <div className="deck-meta">
    {sender && <bdi>{sender}</bdi>}
    {receivedAt && <ReceivedDate value={receivedAt} />}
  </div>;
}
export function PlanSteps({ steps }: { steps: string[] }) {
  return steps.length ? <ol className="deck-plan-steps">{steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
    : <p className="deck-muted">No steps proposed.</p>;
}
