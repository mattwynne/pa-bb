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
