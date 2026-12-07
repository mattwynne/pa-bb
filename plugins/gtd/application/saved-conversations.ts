import type { Conversation } from '../domain/shadow.ts';

export type ConversationCommand =
  | { kind: 'add'; url: string; title: string; status: 'active' | 'archived' }
  | { kind: 'archive'; url: string }
  | { kind: 'snooze' | 'reschedule'; urls: string[]; returnDate: string }
  | { kind: 'unsnooze'; urls: string[] };

const titleOf = (title: string) => title.replace(/\s+/g, ' ').trim();

export function changeSavedConversations(current: readonly Conversation[], command: ConversationCommand) {
  const selected = new Set('urls' in command ? command.urls : [command.url]);
  const targets = current.filter(row => selected.has(row.url));
  if (command.kind === 'add') {
    if (targets.length) return null;
    return [...current, { title: titleOf(command.title), url: command.url, status: command.status }];
  }
  const from = command.kind === 'archive' || command.kind === 'snooze' ? 'active' : 'snoozed';
  if (targets.length !== selected.size || targets.some(row => row.status !== from)) return null;
  const moved = targets.map(({ title, url }): Conversation => {
    if (command.kind === 'archive') return { title, url, status: 'archived' };
    if (command.kind === 'unsnooze') return { title, url, status: 'active' };
    return { title, url, status: 'snoozed', returnDate: command.returnDate };
  });
  return [...current.filter(row => !selected.has(row.url)), ...moved];
}

const date = (row: Conversation) => row.status === 'snoozed' ? row.returnDate : undefined;
const same = (a: Conversation | undefined, b: Conversation | undefined) =>
  a?.title === b?.title && a?.status === b?.status && (!a || !b || date(a) === date(b));

export function sameConversations(left: readonly Conversation[], right: readonly Conversation[]) {
  const expected = new Map(right.map(row => [row.url, row]));
  return left.length === right.length && left.every(row => same(row, expected.get(row.url)));
}

export function reconcileConversations(current: readonly Conversation[], baseline: readonly Conversation[], observed: readonly Conversation[]) {
  const before = new Map(baseline.map(row => [row.url, row]));
  const rows = new Map(current.map(row => [row.url, row]));
  const observedUrls = new Set(observed.map(row => row.url));
  for (const row of baseline) if (!observedUrls.has(row.url)) rows.delete(row.url);
  for (const row of observed) {
    const previous = before.get(row.url);
    if (same(previous, row)) continue;
    const committed = rows.get(row.url);
    const title = previous && committed && row.title === previous.title ? committed.title : row.title;
    const placement = previous && committed && row.status === previous.status && date(row) === date(previous) ? committed : row;
    rows.set(row.url, { ...placement, title });
  }
  // The observed order applies to rows that retained their placement. Rows
  // placed by an unpublished command keep their committed relative order.
  const result = [...rows.values()];
  for (const status of ['active', 'archived', 'snoozed'] as const) {
    const retained = observed.filter(row => row.status === status && rows.get(row.url)?.status === status).map(row => rows.get(row.url)!);
    const urls = new Set(retained.map(row => row.url));
    let index = 0;
    for (let i = 0; i < result.length; i++) if (urls.has(result[i].url)) result[i] = retained[index++];
  }
  return result;
}

export function conversationEffectSatisfied(command: ConversationCommand, rows: readonly Conversation[]) {
  const byUrl = new Map(rows.map(row => [row.url, row]));
  if (command.kind === 'add') return same(byUrl.get(command.url), { ...command, title: titleOf(command.title) });
  if (command.kind === 'archive') return byUrl.get(command.url)?.status === 'archived';
  return command.urls.every(url => {
    const row = byUrl.get(url);
    return command.kind === 'unsnooze' ? row?.status === 'active'
      : row?.status === 'snoozed' && row.returnDate === command.returnDate;
  });
}
