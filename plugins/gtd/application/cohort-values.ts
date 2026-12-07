import type { ConversationCommand } from './saved-conversations.ts';

export type LinkRequest = { caller: string; source: string; id: string; operationId: string } & (
  { kind: 'add'; url: string; title: string; status: 'active' | 'archived' } |
  { kind: 'archive'; conversationId: string } |
  { kind: 'unsnooze'; conversationId: string } |
  { kind: 'snooze'; conversationId: string; returnDate: string }
);
export type LinkWrite = { source: string; id: string; expectedHash: string; operationId: string } & ConversationCommand;
