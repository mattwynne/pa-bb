import type { ActionOwner, BoundAction } from '../domain/action.ts';
import type { Conversation } from '../domain/shadow.ts';
import type { PersonValues, ProjectValues } from '../application/catalog.ts';
import type { Role } from '../application/roles.ts';
import type { LinkWrite } from '../application/cohort-values.ts';

export type CorrespondenceSections = { rows: Conversation[]; legacyUrls: string[]; snoozedOrder: string[] };
export type ReferenceData = {
  names: string[];
  colors: Record<string, string>;
  directory: { path: string; id: string; properties: Record<string, unknown>; malformed: false }[];
  people?: Record<string, PersonValues>;
  revisions: { id: string | null; path: string; hash: string }[];
};
export type CohortInventory = {
  project: { id: string; title: string; status: 'active' | 'deferred' | 'someday' | 'done'; areaIds: string[]; deferUntil?: string | null };
  area: { id: string; title: string };
  observedAt: string;
};
export type Baseline = { hash: string; actions: readonly BoundAction[]; correspondence?: CorrespondenceSections; project?: ProjectValues };
export type FieldWrite =
  | { type: 'project_fields'; area?: string | null; deferUntil?: string | null }
  | { type: 'bio'; bio: string };
export type FieldAttempt = { operationId: string; expectedHash: string; savedHash: string; patch: FieldWrite };
export type Attempt = { operationId: string; expectedHash: string } & (
  { delivery: 'actions'; text: string; actions: readonly BoundAction[] } |
  { delivery: 'roles' | 'standard'; text: string } |
  { delivery: 'project_fields'; savedHash: string; patch: Extract<FieldWrite, { type: 'project_fields' }>; projected: ProjectValues } |
  { delivery: 'links'; input: LinkWrite; projection?: { hash: string; sections: CorrespondenceSections } }
);
export type CheckedMoveAttempt = { operationId: string; revision: string; originalOperationId?: string };
export type PairedMove = {
  destination: string;
  operationId: string;
  expectedHash: string;
  paired: {
    original: string;
    afterNote: string;
    afterFolder: string;
    noteRevision: string;
    noteIdentity: string;
    originalNoteOperationId?: string;
    noteConfirmed?: true;
    folder?: CheckedMoveAttempt;
    folderConfirmed?: true;
  };
};
export type State = {
  path: string;
  baseline?: Baseline;
  observation: number;
  heldHash?: string;
  attempt?: Attempt;
  pairedFieldSave?: string;
  move?: PairedMove | { operationId: string; expectedHash: string; destination?: string; paired?: undefined };
  aliases?: string[];
  roles?: Role[];
  roleTable?: string;
  references?: ReferenceData;
  conversations?: Conversation[];
  observedAt?: string;
  inventory?: CohortInventory;
};
export type Request = {
  id: string;
  owner_kind: ActionOwner['kind'];
  owner_id: string;
  digest: string;
  action_id: string | null;
  state: 'pending' | 'applied' | 'unchanged' | 'needs_attention';
  effect: string;
  save_id: string | null;
};
