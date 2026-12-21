import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { groupSelection } from './deck-contract.ts';
import { matchingTitles, validateTarget } from './gtd-matching.ts';
import { associationUrl } from './topic-link.ts';
import { normalizedTitle, type Inventory, type Match } from './topics.ts';

type Events = BbPluginApi['sdk']['threads']['events'];
type Event = Awaited<ReturnType<Events['list']>>[number];

export type LegacyPlan = {
  threadId: string; parentThreadId: string; projectId: string; sessionId: string; accountId: string; conversationId: string;
  topicId: string; revision: string; brief: string; excerpt?: string; evidenceIds: string[];
  covered: { conversationId: string; emailIds: string[] }[];
};

const coverage = z.array(z.object({ conversationId: z.string(), emailIds: z.array(z.string()) }));
const assignment = z.object({ accountId: z.string(), conversationId: z.string(), covered: coverage });
const group = z.object({ covered: coverage, discovery: z.object({ topics: z.tuple([z.object({ id: z.string() })]) }),
  owner: z.never().optional() });
const ready = z.strictObject({ ready: z.literal(true), available: z.literal(true) });
const reference = z.strictObject({ kind: z.literal('project'), source: z.string(), id: z.string() });
const link = z.strictObject({ title: z.string(), href: z.string() });
const checklist = z.object({ todos: z.array(z.object({ content: z.string() })).max(50) });

// Read just the start of the original child. If its first preparation exceeds the budget or BB
// has lost any necessary receipts, the evidence cannot establish the match.
export const legacyEventQuery = {
  types: ['client/turn/requested', 'turn/started', 'turn/input/accepted', 'item/completed', 'turn/completed'],
  order: 'asc', limit: '96',
} as const;

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return; }
}

const mcpResult = z.object({ content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
  isError: z.literal(false).optional() });

function result(value: unknown) {
  const direct = decoded(value);
  const mcp = mcpResult.safeParse(direct);
  return mcp.success ? decoded(mcp.data.content[0].text) : direct;
}

function originalRequest(events: Event[], plan: LegacyPlan) {
  const request = events.find(event => event.type === 'client/turn/requested');
  if (!request || request.data.source !== 'spawn' || request.data.retryAttempt || request.data.senderThreadId !== null ||
      request.data.input.length !== 1 || (request.data.inputGroups?.length ?? 0) > 1) return;
  const input = request.data.input[0];
  if (input?.type !== 'text' || input.visibility !== 'agent-only' || input.text.length > 64_000 ||
      !input.text.startsWith('You are preparing one Inbox Zero Plan.') || input.text.includes('inbox_review_match_candidates')) return;
  const marker = '\nReview assignment (data): ';
  const start = input.text.lastIndexOf(marker);
  if (start < 0) return;
  const job = assignment.safeParse(decoded(input.text.slice(start + marker.length)));
  if (!job.success || job.data.accountId !== plan.accountId || job.data.conversationId !== plan.conversationId) return;
  // Group selection can extend the initial assignment, but the original lead and its assigned messages must still belong.
  const lead = job.data.covered.find(member => member.conversationId === plan.conversationId);
  const savedLead = plan.covered.find(member => member.conversationId === plan.conversationId);
  if (lead?.emailIds.length && lead.emailIds.every(id => savedLead?.emailIds.includes(id))) return request;
}

function calls(events: Event[], plan: LegacyPlan) {
  const request = originalRequest(events, plan);
  const start = events.find(event => event.type === 'turn/started');
  if (!request || !start || start.seq <= request.seq || start.scope.kind !== 'turn' || start.data.parentToolCallId) return;
  const turnId = start.scope.turnId;
  const turn = events.filter(event => event.scope.kind === 'turn' && event.scope.turnId === turnId && event.seq > start.seq);
  const inputs = turn.filter(event => event.type === 'turn/input/accepted');
  const accepted = inputs[0];
  const end = turn.find(event => event.type === 'turn/completed');
  if (inputs.length !== 1 || accepted?.data.clientRequestId !== request.data.requestId || end?.data.status !== 'completed') return;
  return turn.flatMap(event => {
    if (event.type !== 'item/completed' || event.seq <= accepted.seq || event.seq >= end.seq) return [];
    const item = event.data.item;
    return item.type === 'toolCall' && item.server === 'bb' && !item.parentToolCallId && item.status === 'completed' &&
      !item.error && !item.truncation ? [{ seq: event.seq, item }] : [];
  });
}

// Require a distinct Project declaration in the submitted brief and a concrete step directed to
// that Project. A quotation, incidental link, link label by itself or matching title cannot qualify.
const declaration = /^(?:(?:Project:|\*\*Project:\*\*|\*\*Project\*\*:)[ \t]*|(?:The [Pp]roject for this work is|This work (?:belongs to|is part of)) )\[([^\[\]\r\n]+)\]\((\/plugins\/gtd\/projects\/[A-Za-z0-9_-]+)\)\.?$/u;

export function legacyProjectDeclaration(brief: string) {
  const paragraphs = brief.split(/\r?\n[ \t]*\r?\n/u);
  // Only top-level plain paragraphs qualify. In particular, fences can contain blank lines.
  if (/(?:^|\n)[ \t]*(?:```|~~~|<)/u.test(brief)) return;
  const declared = paragraphs.map(paragraph => declaration.exec(paragraph)).filter(match => match !== null);
  if (declared.length === 1 && [...brief.matchAll(/\/plugins\/gtd\/(?:projects|areas)\//gu)].length === 1)
    return declared[0];
}

export function legacyGtdMatch(events: Event[], plan: LegacyPlan, inventory: Inventory): Match | undefined {
  const tools = calls(events, plan);
  const claim = legacyProjectDeclaration(plan.brief);
  if (!inventory.complete || !plan.evidenceIds.length || !tools || !claim) return;
  const [, label, href] = claim;
  const chosen = tools.filter(({ item }) => {
    if (item.tool === 'inbox_review_select_group') return true;
    // Some ACP histories show the first matching name prefix. The Mailbox selector cannot
    // accept group arguments or return group discovery, so require both schemas for this case.
    return item.tool === 'inbox_review_select' && groupSelection.safeParse(item.arguments).success &&
      group.safeParse(result(item.result)).success;
  });
  const markedReady = tools.filter(({ item }) => item.tool === 'inbox_review_plan_ready');
  if (chosen.length !== 1 || markedReady.length !== 1) return;
  const [selection] = chosen;
  const [finish] = markedReady;
  if (selection.seq >= finish.seq) return;
  const discovery = group.safeParse(result(selection.item.result));
  if (!discovery.success || discovery.data.discovery.topics[0].id !== plan.topicId ||
      !isDeepStrictEqual(discovery.data.covered, plan.covered)) return;
  const submitted = finish.item.arguments;
  if (!submitted || submitted.topicMatch || submitted.refreshId || submitted.recheckKey ||
      submitted.brief !== plan.brief || submitted.excerpt !== plan.excerpt || !ready.safeParse(result(finish.item.result)).success) return;

  const receipts = tools.filter(({ item, seq }) => seq < finish.seq && item.tool === 'gtd_resolve_detail_link');
  const verified = receipts.flatMap(({ item }) => {
    const input = reference.safeParse(item.arguments);
    const output = link.safeParse(result(item.result));
    return input.success && output.success ? [{ input: input.data, output: output.data }] : [];
  });
  const direct = verified.find(row => row.output.href === href);
  if (!direct || verified.some(row => row.output.href !== href)) return;
  const match = validateTarget(inventory.entries, direct.input);
  if (match.state !== 'matched' || normalizedTitle(match.target.title) !== normalizedTitle(direct.output.title) ||
      normalizedTitle(match.target.title) !== normalizedTitle(label)) return;
  if (href !== associationUrl(match.target)) return;

  const lastChecklist = tools.filter(({ item, seq }) => selection.seq < seq && seq < finish.seq && item.tool === 'todo_write').at(-1);
  const steps = checklist.safeParse(lastChecklist?.item.arguments);
  const [title] = matchingTitles([match.target]);
  if (!title || !steps.success || !matchingTitles(steps.data.todos.map(todo => ({
    title: todo.content.replaceAll(`[${label}](${href})`, label),
  }))).some(step =>
    step === `update ${title}` || step.startsWith(`update ${title} with `) ||
    /^(?:add|file|save|record|attach|update|log|track|complete|create|draft|check|review|mark|note|confirm) /u.test(step) &&
      ['to', 'for', 'in', 'on', 'under'].some(preposition => step.endsWith(` ${preposition} ${title}`)))) return;
  return { state: 'matched', target: direct.input, inventoryRevision: inventory.revision, evidenceIds: plan.evidenceIds };
}
