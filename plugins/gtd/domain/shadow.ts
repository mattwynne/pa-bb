import type { ActionValues } from './action.ts';

export type RecordKind = 'project' | 'area' | 'context' | 'person';

// A provisional observation key lets the same evidence be replayed. It conveys
// no continuity with a different observation of the record.
export type Identity = { kind: RecordKind; key: string; certainty: 'declared' | 'provisional' };
export type Conversation = { title: string; url: string } & (
  | { status: 'active' | 'archived' }
  | { status: 'snoozed'; returnDate: string }
);
type OwnerFields = {
  actions: readonly ActionValues[];
  nextEligible: readonly boolean[];
  roles: { person: string; role: string }[];
};

export type Observation =
  | (Identity & OwnerFields & { kind: 'project'; title: string; status: 'active' | 'deferred' | 'someday' | 'done';
      deferUntil: string | null; areas: string[]; areaGroups: string[]; conversations: Conversation[] })
  | (Identity & Partial<OwnerFields> & { kind: 'area'; title: string; listed: boolean })
  | (Identity & { kind: 'context'; title: string; color: string | null })
  | (Identity & { kind: 'person'; title: string; organization: string | null });

export type Candidate = Observation & { id: string };
