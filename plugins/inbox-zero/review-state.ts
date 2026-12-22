import type { z } from 'zod';
import type { deckRpc } from './deck-contract.ts';

/** What the review card shows for a board row. Shared by the card and its acceptance tests. */
export type Row = NonNullable<z.output<typeof deckRpc.deckRead.output>['session']>['conversations'][number];

export const unverifiedNote = 'Couldn’t check this email in Fastmail. It may have changed since the Plan was prepared.';
export const unreadableEmail = 'The verified email text is unavailable.';

export function approvalFor(row: Row) {
  const { card } = row;
  if (row.topicDispute || row.editConflict || row.freshness === 'unverified' || row.later || row.lane !== 'now' || row.attention || row.refresh || !row.threadId || card?.plan.state !== 'available') return;
  return { fingerprint: card.plan.fingerprints.archive, archive: card.archive };
}

/** Notices shown at the top of an open card, including why a Topic that changed while open can no longer be approved. */
export function reviewNotices(row: Row) {
  const notices: string[] = [];
  if (row.notice) notices.push(row.notice);
  if (row.status === 'done' && row.result) notices.push(row.result.sentence);
  if (row.status === 'blocked' && row.attention) notices.push(`${row.attention.reason} ${row.attention.nextStep}`);
  if (row.freshness === 'unverified') notices.push(unverifiedNote);
  return notices;
}

/** A changed email (RPC conflict) states its reason without a retry. Other failures can be retried. */
export function readFailure(error: unknown) {
  const changed = error instanceof Error && 'code' in error && error.code === 'conflict';
  return changed ? { message: error.message, retry: false } : { message: unreadableEmail, retry: true };
}
