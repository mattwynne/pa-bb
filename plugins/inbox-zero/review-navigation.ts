import type { Decision, ReviewData } from './review-state.ts';

export const findingKey = (id: string) => 'finding:' + id;
export const subscriptionKey = (id: string) => 'subscription:' + id;
export const originalKey = (id: string) => 'original:' + id;

type Row = { key: string; emailId: string; pending: boolean } & (
  { kind: 'finding'; decision: Decision } | { kind: 'subscription' } | { kind: 'original' }
);

export function reviewRows(data: ReviewData): Row[] {
  if (!data.selected) return [];
  const { accountId } = data.selected;
  const sources = data.sources['mail:' + accountId];
  const bySource = new Map<string, Decision[]>();
  for (const decision of Object.values(data.decisions)) {
    if (decision.accountId !== accountId || decision.superseded) continue;
    for (const id of decision.sourceIds) {
      const entries = bySource.get(id) ?? [];
      entries.push(decision);
      bySource.set(id, entries);
    }
  }
  const included = new Set<string>();
  return (data.navigation?.loaded ?? data.visible).flatMap(emailId => {
    const findings = bySource.get(emailId) ?? [];
    const rows: Row[] = [];
    for (const decision of findings) {
      if (included.has(decision.id)) continue;
      included.add(decision.id);
      rows.push({ kind: 'finding', key: findingKey(decision.id), decision, emailId, pending: decision.state !== 'settled' });
    }
    const entry = sources?.['mail:' + emailId];
    const subscription = entry?.subscription;
    if (subscription && (subscription.candidate || subscription.status !== 'discovered') &&
        !(entry?.commandReview && ['kept', 'confirmed'].includes(subscription.status))) {
      rows.push({ kind: 'subscription', key: subscriptionKey(emailId), emailId,
        pending: subscription.status !== 'kept' && subscription.status !== 'confirmed' });
    } else if ((!findings.length || entry?.commandReview && !!subscription) && entry?.archive?.status !== 'confirmed' && entry?.paperwork?.status !== 'confirmed') {
      rows.push({ kind: 'original', key: originalKey(emailId), emailId, pending: true });
    }
    return rows;
  });
}

export function reviewPosition(data: ReviewData) {
  const rows = reviewRows(data);
  const nav = data.navigation;
  let index = rows.findIndex(row => row.key === nav?.cursor);
  if (nav?.atEnd) index = rows.length;
  else if (index < 0 || nav?.advance || !rows[index].pending) {
    const next = rows.findIndex((row, at) => at > index && row.pending);
    index = next < 0 ? rows.length : next;
  }
  const current = rows[index];
  const before = rows.slice(0, index).reverse().find(row => row.pending);
  const after = rows.slice(index + 1).find(row => row.pending);
  const first = rows.find(row => row.pending);
  return { current, before, after, first };
}
