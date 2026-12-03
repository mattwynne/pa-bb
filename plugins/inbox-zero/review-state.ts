import type { ReplyWork } from './reply.ts';
import type { CalendarReferenceGroup } from './reference-calendar.ts';
import type { Subscription } from './subscription-contract.ts';
import type { SubscriptionRound } from './subscriptions.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import type { archiveOutcome, archivePlan, finding, original, outcome, proposal, reviewState, scope, source, approval } from './review-contract.ts';
import type { CommandWork } from './commands.ts';

export type Scope = z.infer<typeof scope>;
export type MailSource = z.infer<typeof source>;
export type Finding = z.infer<typeof finding>;
export type Original = z.infer<typeof original>;
export type CaptureOutcome = z.infer<typeof outcome>;
export type ArchiveOutcome = z.infer<typeof archiveOutcome>;
export type ArchivePlan = z.infer<typeof archivePlan>;
export type View = z.infer<typeof reviewState>;
export type Approval = z.infer<typeof approval>;
export type Decision = Finding & Pick<z.infer<typeof proposal>, 'id' | 'revision' | 'state'> & {
  accountId: string; parent: string; effectId?: string; superseded?: boolean;
  related?: z.infer<typeof proposal>['related']; suggestedTarget?: z.infer<typeof proposal>['suggestedTarget'];
  destinationScout?: z.infer<typeof proposal>['destinationScout'];
  groundedGrouping?: true;
  changes?: z.infer<typeof proposal>['changes'];
  reviewedCandidates?: { query: string; ids: string[]; incomplete: boolean };
  suggestedCalendar?: z.infer<typeof proposal>['suggestedCalendar']; acknowledged?: true;
};
export type Capture = {
  owner: { id: string; revision: number };
  target: Approval['target']; action: string; links: string[];
  correction?: Approval['correction']; project?: { title: string; areaId: string };
  status: CaptureOutcome | 'pending' | 'retained';
  resolution?: string;
  attemptId?: string;
  versions: Record<string, { version: string; individual: boolean }>;
};
export type Archive = {
  operationId: string; plan: ArchivePlan;
  dependency: { id: string; revision: number }[];
  status: ArchiveOutcome | 'queued' | 'pending' | 'retained';
  resolution?: string;
  paths?: string[];
};
export type Source = {
  scout: View['mail'][number]['scout'];
  thread?: { requestId: string; threadId?: string };
  evidence?: MailSource;
  observedVersion?: string;
  candidateMailboxIds?: string[];
  retainMail?: true;
  subscription?: Subscription;
  subscriptionChecked?: string;
  subscriptionInReview?: true;
  individualVersion?: string;
  originals?: Original[];
  mailboxId?: string;
  scoutId?: string;
  sender?: string;
  commandReview?: true;
  coverage?: z.infer<typeof proposal>['coverage'];
  conversationIds?: string[];
  archive?: Archive;
  paperwork?: Archive;
  standing?: Archive;
};
export type ReviewData = {
  commandOperations?: Record<string, CommandWork>;
  replies?: Record<string, ReplyWork>;
  calendarReferences?: Record<string, CalendarReferenceGroup>;
  subscriptions?: SubscriptionRound;
  selected: Scope | null; offset: number; round: string; batch: View['batch'];
  visible: string[];
  navigation?: {
    loaded: string[];
    startOffset: number;
    cursor?: string;
    advance?: true;
    atEnd?: true;
    scouting?: true;
    exhausted?: true;
  };
  sources: Record<string, Record<string, Source>>;
  decisions: Record<string, Decision>;
  captures: Record<string, Capture>;
};
export const emptyReview = (): ReviewData => ({
  selected: null, offset: 0, round: '', batch: 'idle', visible: [],
  sources: {}, decisions: {}, captures: {},
});
export interface ReviewStore {
  read(): ReviewData;
  save(data: ReviewData): void;
}
export function sqliteReviewStore(storage: BbPluginApi['storage']): ReviewStore {
  const db = storage.database();
  storage.migrate(db, ['CREATE TABLE IF NOT EXISTS decision_review_v1 (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)']);
  const read = db.prepare('SELECT body FROM decision_review_v1 WHERE id = 1');
  const write = db.prepare('INSERT INTO decision_review_v1 VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  return {
    read() {
      const row = read.get() as { body: string } | undefined;
      return row ? JSON.parse(row.body) as ReviewData : emptyReview();
    },
    save(data) { write.run(JSON.stringify(data)); },
  };
}
