import type { BbPluginApi } from '@get-bb/plugin-sdk';

type Event = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];
type Request = Extract<Event, { type: 'client/turn/requested' }>;
type Content = Request['data']['input'][number];

export const recentWindow = 14 * 24 * 60 * 60_000;
export const threadId = /^thr_[a-z0-9_-]{1,100}$/;
export const quietTime = 90_000;

export function plainMessage(blocks: readonly Content[]) {
  if (blocks.length !== 1) return;
  const block = blocks[0];
  if (block.type === 'text' && block.visibility === undefined && !block.mentions.length && block.text.length <= 4_000)
    return block.text.trim();
}

export function guidanceMessage(blocks: readonly Content[]) {
  const text = blocks.flatMap(block => block.type === 'text' && block.visibility === undefined ? [block.text] : []).join('\n').trim();
  return text && text.length <= 4_000 ? text : undefined;
}

export function ownerRequest(event: Event, guidance = false) {
  if (event.type !== 'client/turn/requested') return;
  const { data } = event;
  if ((guidance && data.originPluginId !== undefined) || data.initiator !== 'user' || data.senderThreadId !== null || data.source === 'spawn' ||
      data.retryOfRequestId || data.retryAttempt !== undefined ||
      (data.systemMessageKind && data.systemMessageKind !== 'unlabeled') || (data.inputGroups?.length ?? 0) > 1) return;
  return guidance ? guidanceMessage(data.input) : plainMessage(data.input);
}

export function potentialGuidance(text: string) {
  return text.length >= 12 && !/^(?:>|```)/u.test(text) &&
    !/^(?:yes|ok(?:ay)?|approved?|go ahead|looks good|proceed|archive(?: it)?|thanks|thank you)[.! ]*$/iu.test(text);
}

export type HistoryRow = {
  seq: number; at: number; event: string; threadId?: string; planId?: string; ownerEdit?: boolean;
  previousSteps?: string[]; steps?: string[]; state?: string; archiveState?: string;
};
export type CoachingEvidence = {
  key: string; kind: 'guidance' | 'owner_edit' | 'case'; thread: string; at: number;
  seq?: number; plan?: string; text?: string; checks?: string[]; outcome?: string;
};

/** Private context from a verified finish of one explicitly checked Approval. */
export type PlanExample = {
  at: number; thread: string; id: string; planId: string;
  preference?: string;
  brief: string; heading: string; screening: {
    handling: string; routing: string; responsible: string; remaining: string;
  };
  steps: string[]; stepCount: number; archiveOnly: boolean;
  completedEarlier?: string[];
  coveredConversations: number; coveredEmails: number; archivedEmails: number; heldEmails: number;
};

type ExampleMail = { subject: string; sender?: string };
const stopWords = new Set('about and are can did for from had has have how into just mail message our should that the their them then these they this was were what when which who will with would you your'.split(' '));
const normalized = (text: string) => text.normalize('NFKC').trim().toLowerCase();
function terms(text: string) {
  return [...new Set((normalized(text).match(/\p{L}{3,}/gu) ?? []).filter(word => !stopWords.has(word)))].slice(0, 60);
}
export function exampleMatch(messages: ExampleMail[], context = '') {
  const subjects = [...new Set(messages.map(({ subject }) => normalized(subject)).filter(Boolean))].slice(0, 25);
  return {
    subjects,
    senders: [...new Set(messages.flatMap(({ sender }) => sender ? [normalized(sender)] : []))].slice(0, 25),
    subjectTerms: terms(subjects.join(' ')),
    contextTerms: terms(context),
  };
}
type LegacyExample = Omit<PlanExample, 'heading'> & { question: string };
export type StoredPlanExample = (PlanExample | LegacyExample) & { match: ReturnType<typeof exampleMatch> };
export type ReadPlanExamples = (session: string, scope: string, current?: { planId?: string; originals: ExampleMail[] }) => PlanExample[];

export function storedPlanExamples(db: ReturnType<BbPluginApi['storage']['database']>): ReadPlanExamples {
  const recent = db.prepare(`
    SELECT json_extract(receipt.value, '$.example') AS body
    FROM iz_pipelines AS pipeline, json_each(pipeline.body, '$.session.receipts') AS receipt
    WHERE pipeline.id=? AND json_extract(receipt.value, '$.approval.learning.scope')=?
      AND json_type(receipt.value, '$.example')='object'
    ORDER BY json_extract(receipt.value, '$.example.at') DESC, receipt.key DESC LIMIT 5
  `);
  const comparable = db.prepare(`
    WITH candidates AS (
      SELECT json_extract(receipt.value, '$.example') AS body
      FROM iz_pipelines AS pipeline, json_each(pipeline.body, '$.session.receipts') AS receipt
      WHERE pipeline.id=? AND json_extract(receipt.value, '$.approval.learning.scope')=?
        AND json_type(receipt.value, '$.example')='object' AND json_extract(receipt.value, '$.example.planId')<>?
    ), current(hint) AS (VALUES (?)), ranked AS (
      SELECT candidates.body,
        8 * EXISTS (SELECT 1 FROM json_each(body, '$.match.subjects') AS saved JOIN json_each(hint, '$.subjects') AS incoming USING(value)) +
        4 * EXISTS (SELECT 1 FROM json_each(body, '$.match.senders') AS saved JOIN json_each(hint, '$.senders') AS incoming USING(value)) +
        2 * (SELECT COUNT(*) FROM json_each(body, '$.match.subjectTerms') AS saved JOIN json_each(hint, '$.subjectTerms') AS incoming USING(value)) +
        (SELECT COUNT(*) >= 2 FROM json_each(body, '$.match.contextTerms') AS saved JOIN json_each(hint, '$.subjectTerms') AS incoming USING(value)) AS score
      FROM candidates CROSS JOIN current
    )
    SELECT body FROM ranked WHERE score>0
    ORDER BY score DESC, json_extract(body, '$.at') DESC, json_extract(body, '$.id') DESC LIMIT 5
  `);
  return (session, scope, current) => {
    const match = current && exampleMatch(current.originals);
    const rows = match && current ? comparable.all(session, scope, current.planId ?? '', JSON.stringify(match)) : recent.all(session, scope);
    return (rows as { body: string }[]).map(({ body }) => {
      const { match: _match, ...example } = JSON.parse(body) as StoredPlanExample;
      if ('heading' in example) return example;
      const { question, ...rest } = example;
      return { ...rest, heading: question };
    });
  };
}

function excerpt(value: string) {
  return value.replace(/\s+/gu, ' ').slice(0, 300);
}

export function reviewEvidence(rows: HistoryRow[], since: number) {
  const evidence: CoachingEvidence[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.at < since || !row.threadId || !threadId.test(row.threadId)) continue;
    const edit = row.ownerEdit && ['plan_revised', 'topics_corrected'].includes(row.event);
    const example = ['plan_ready', 'archive_outcome', 'marked_done', 'outcome', 'plan_needs_you'].includes(row.event);
    if (!edit && !example) continue;
    const caseKey = row.planId ?? row.threadId;
    const unique = edit ? 'edit:' + row.seq : `${caseKey}:${row.event}`;
    if (seen.has(unique)) continue;
    seen.add(unique);
    const steps = row.steps?.slice(0, 3).map(excerpt).join(' | ');
    const previous = row.previousSteps?.slice(0, 3).map(excerpt).join(' | ');
    evidence.push({ key: `review-${row.seq}`, kind: edit ? 'owner_edit' : 'case', thread: row.threadId, at: row.at,
      plan: caseKey, ...(steps || previous ? { text: previous === undefined ? steps : `Earlier steps — ${previous}\nRevised steps — ${steps ?? ''}` } : {}),
      outcome: row.archiveState ?? row.state ?? row.event });
  }
  return evidence;
}

const readOnlyTools = new Set(['inbox_review_search', 'inbox_review_topic_context', 'inbox_zero_triage_read',
  'gtd_list_projects', 'gtd_list_areas', 'gtd_list_correspondence', 'gtd_read_person', 'gtd_list_people',
  'fastmail_search_email', 'fastmail_search_contacts', 'obsidian_search_notes', 'obsidian_read_note']);

export function observedChecks(events: Event[]) {
  return [...new Set(events.flatMap(event => {
    if (event.type !== 'item/completed') return [];
    const item = event.data.item;
    if (item.type !== 'toolCall' || item.parentToolCallId || item.status !== 'completed' || item.error) return [];
    const tool = item.tool.replace(/_[a-f0-9]{8}$/, '');
    return readOnlyTools.has(tool) ? [tool] : [];
  }))];
}
