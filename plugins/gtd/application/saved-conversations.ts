import type { Conversation } from '../domain/shadow.ts';

export type ConversationCommand =
  | { kind: 'add'; url: string; title: string; status: 'active' | 'archived' }
  | { kind: 'archive'; url: string }
  | { kind: 'snooze' | 'reschedule'; urls: string[]; returnDate: string }
  | { kind: 'unsnooze'; urls: string[] };

export function changeSavedConversations(current: readonly Conversation[], command: ConversationCommand) {
  const selected = new Set('urls' in command ? command.urls : [command.url]);
  const targets = current.filter(row => selected.has(row.url));
  if (command.kind === 'add') {
    if (targets.length) return null;
    return [...current, { title: command.title, url: command.url, status: command.status }];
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
