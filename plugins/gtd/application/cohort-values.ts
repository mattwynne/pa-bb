import type { ActionOwner, BoundAction } from '../domain/action.ts';
import type { Conversation } from '../domain/shadow.ts';
import type { Role } from './roles.ts';
import type { ConversationCommand } from './saved-conversations.ts';

export type CorrespondenceSections = { rows: Conversation[]; legacyUrls: string[]; snoozedOrder: string[] };
export type ReferenceData = {
  names: string[];
  colors: Record<string, string>;
  directory: { path: string; id: string; properties: Record<string, unknown>; malformed: false }[];
  revisions: { id: string | null; path: string; hash: string }[];
};
export type CohortInventory = {
  project: { id: string; title: string; status: 'active' | 'deferred' | 'someday' | 'done'; areaIds: string[] };
  area: { id: string; title: string };
  observedAt: string;
};
export type Baseline = { hash: string; actions: readonly BoundAction[]; correspondence?: CorrespondenceSections };
export type LinkRequest = { caller: string; source: string; id: string; operationId: string } & (
  { kind: 'add'; url: string; title: string; status: 'active' | 'archived' } |
  { kind: 'archive'; conversationId: string } |
  { kind: 'unsnooze'; conversationId: string } |
  { kind: 'snooze'; conversationId: string; returnDate: string }
);
export type LinkWrite = { source: string; id: string; expectedHash: string; operationId: string } & ConversationCommand;
export type Attempt = { operationId: string; expectedHash: string } & (
  { delivery: 'actions'; text: string; actions: readonly BoundAction[] } |
  { delivery: 'roles' | 'standard'; text: string } |
  { delivery: 'links'; input: LinkWrite; projection?: { hash: string; sections: CorrespondenceSections } }
);
export type State = {
  path: string;
  baseline?: Baseline;
  observation: number;
  heldHash?: string;
  attempt?: Attempt;
  move?: { operationId: string; expectedHash: string };
  roles?: Role[];
  roleTable?: string;
  references?: ReferenceData;
  conversations?: Conversation[];
  inventory?: CohortInventory;
};
export type Request = {
  id: string;
  owner_kind: ActionOwner['kind'];
  digest: string;
  action_id: string | null;
  state: 'pending' | 'applied' | 'unchanged' | 'needs_attention';
  effect: string;
  save_id: string | null;
};
