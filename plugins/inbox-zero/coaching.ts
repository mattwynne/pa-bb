import { randomBytes, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { BbPluginApi, MessageDispatchHookContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { defaultReviewModel } from './review-model-contract.ts';
import { triageTransaction } from './triage-decisions.ts';
import { coachingNotes, fingerprint, noteProse, type NoteLocation, type RulesLocation } from './coaching-notes.ts';
import {
  observedChecks, ownerRequest, plainMessage, potentialGuidance, quietTime,
  recentWindow, reviewEvidence, threadId, type CoachingEvidence, type HistoryRow, type ReadPlanExamples,
} from './coaching-evidence.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
type Candidate = z.output<typeof proposal>;
type Lane = { session: string; parent: string; project: string; vaultId: string; rulesFolder: string; directory: string;
  checked: number; woke: number; watermark: string | null };
type Journal = { operation: string; text: string; kind: 'create' | 'append'; attempted?: true;
  expectedHash?: string; resultHash?: string };
type Decision = { choice: 'approved' | 'declined'; seq: number; at: number };
type Presentation = { token: string; at: number; hash: string };
type Improvement = {
  id: string; parent: string; address: NoteLocation; candidate: Candidate; source: CoachingEvidence[];
  content: string; created: number; noteHash?: string; checked?: number; journal?: Journal; presentation?: Presentation; decision?: Decision;
  dispatch?: 'uncertain' | 'linked'; worker?: string; shipped?: number; evaluated?: string[]; conclusion?: string;
  launchBlocked?: true; deliveryUnverified?: true;
};
type Signal = { thread: string; digest: string; at: number; origin: 'user' | 'codex' | 'other' };

const maxBatch = 14;
const cadence = 15 * 60_000;
const questionLifetime = 60 * 60_000;
const comparisonCadence = 24 * 60 * 60_000;
const parentMetadata = z.object({ inboxReviewParent: z.uuid() });
const childMetadata = z.object({ inboxReviewSession: z.uuid(), inboxReviewTopics: z.literal(true).optional(), inboxReviewConversation: z.string() });
const workerMetadata = z.object({ inboxZeroImprovement: z.uuid() });
const memo = (maximum: number) => z.string().trim().min(1).max(maximum);
const ref = z.string().regex(/^(?:chat-thr_[a-z0-9_-]+-\d+|review-\d+)$/u);
const source = z.enum(['Contacts', 'GTD Projects', 'GTD correspondence', 'Sent mail', 'Inbox Zero decision history', 'Obsidian']);
const proposal = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9-]{7,79}$/u),
  title: memo(96), scope: memo(220), observation: memo(450), hypothesis: memo(450), expected: memo(400),
  sources: z.array(ref).min(1).max(4),
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('lookup'), source,
      before: z.enum(['asking the owner', 'proposing a reply', 'proposing correspondence filing', 'proposing a new record']) }),
    z.strictObject({ kind: z.literal('custom'), syntheticBrief: memo(1000) }),
    z.strictObject({ kind: z.literal('observe'), nextCheck: memo(400) }),
  ]),
});
export const coachSettings = z.strictObject({ sessionId: z.uuid().optional(),
  action: z.enum(['status', 'enable', 'pause', 'review']).default('status') });
export const coachAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read') }),
  z.strictObject({ action: z.literal('propose'), proposal }),
  z.strictObject({ action: z.literal('present'), id: z.uuid() }),
  z.strictObject({ action: z.literal('revise'), id: z.uuid(), proposal }),
  z.strictObject({ action: z.literal('settle') }),
  z.strictObject({ action: z.literal('evaluate'), id: z.uuid(), refs: z.array(ref).min(1).max(4),
    observation: memo(350), conclusion: z.enum(['supported', 'mixed', 'not_supported', 'inconclusive']) }),
]);
export const coachingMigration = `
CREATE TABLE IF NOT EXISTS iz_coach_lanes (
  session TEXT PRIMARY KEY, parent TEXT UNIQUE NOT NULL, project TEXT NOT NULL, vaultId TEXT NOT NULL,
  rulesFolder TEXT NOT NULL, directory TEXT NOT NULL, enabled INTEGER NOT NULL,
  checked INTEGER NOT NULL DEFAULT 0, woke INTEGER NOT NULL DEFAULT 0, watermark TEXT
);
CREATE TABLE IF NOT EXISTS iz_coach_dispatch_evidence (
  parent TEXT NOT NULL, thread TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL, origin TEXT NOT NULL,
  PRIMARY KEY(thread, digest, origin)
);
CREATE INDEX IF NOT EXISTS iz_coach_evidence_parent ON iz_coach_dispatch_evidence(parent, at);
CREATE TABLE IF NOT EXISTS iz_coach_improvements (
  id TEXT PRIMARY KEY, parent TEXT NOT NULL, vaultId TEXT NOT NULL, rulesFolder TEXT NOT NULL, key TEXT NOT NULL,
  body TEXT NOT NULL, UNIQUE(vaultId, rulesFolder, key)
);
`;

class CoachError extends Error {}
const problem = (message: string): never => { throw new CoachError(message); };
const parse = <T,>(row: unknown) => row ? JSON.parse((row as { body: string }).body) as T : undefined;
const textInput = (text: string) => [{ type: 'text' as const, text, visibility: 'agent-only' as const, mentions: [] }];
const isIdle = (thread: Thread) => thread.status === 'idle' && thread.archivedAt == null && thread.deletedAt == null &&
  !('hasPendingInteraction' in thread && thread.hasPendingInteraction);
const activeProposal = (row: Improvement) => !row.decision && row.candidate.change.kind !== 'observe';

function workBrief(change: Candidate['change']) {
  if (change.kind === 'observe') return;
  if (change.kind === 'custom') return change.syntheticBrief.trim();
  const condition = change.before === 'asking the owner' ? 'asking the owner for a fact the record can answer' : change.before;
  return `Check ${change.source} before ${condition}. Test a fictional booking with one relevant match, no match and two plausible matches.`;
}

function safeSynthetic(text: string) {
  return !/[\u0000-\u0008\u000b-\u001f\u007f<>]/u.test(text) &&
    !/(?:https?:|file:|obsidian:|@|\b(?:thr_|proj_|env_|M[A-Za-z0-9]{16,})|\b(?:\d[ -]?){9,}|(?:^|\s)\/(?:home|Users|tmp|var)\/|\[\[|^`{3}|\b(?:token|password|secret)\s*[:=])/imu.test(text);
}

function copiedEvidence(brief: string, texts: string[]) {
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const synthetic = ' ' + words(brief).join(' ') + ' ';
  return texts.some(source => {
    const named = source.match(/\b(?:[A-Z][a-z]+ [A-Z][a-z]+|[A-Z][A-Z0-9_]{7,}|\d{4}-\d{2}-\d{2})\b/gu) ?? [];
    if (named.some(name => !['Inbox Zero', 'Sent Mail'].includes(name) && brief.includes(name))) return true;
    const terms = words(source);
    return terms.some((_, i) => i + 6 <= terms.length && synthetic.includes(' ' + terms.slice(i, i + 6).join(' ') + ' '));
  });
}

function bbRef(thread: string, seq?: number) {
  return `@thread:${thread}${seq === undefined ? '' : `#msg=${seq}`}`;
}

function presentation(row: Improvement, token: string) {
  const approve = `Approve improvement ${token}`;
  const decline = `Decline improvement ${token}`;
  const question = `Ask Sol to update Inbox Zero? ${workBrief(row.candidate.change)} · ${token}`;
  return { question, options: ['Discuss', 'Approve', 'Decline'], approve, decline };
}

function consent(row: Improvement, message: string, origin: Signal['origin']) {
  if (!row.presentation || row.decision) return;
  const show = presentation(row, row.presentation.token);
  if (origin === 'user') {
    if (message === show.approve) return 'approved' as const;
    if (message === show.decline) return 'declined' as const;
  }
  if (origin === 'codex') {
    const quoted = show.question.split('\n').map(line => line ? '> ' + line : '>').join('\n');
    if (message === quoted + '\n\nApprove') return 'approved' as const;
    if (message === quoted + '\n\nDecline') return 'declined' as const;
  }
}

export function registerCoaching(bb: BbPluginApi, db: Database, rules: () => Promise<RulesLocation | null>,
  signal: () => AbortSignal, lifetime: AbortSignal, diagnose: (stage: string, reason: string) => void,
  now = Date.now, examples: ReadPlanExamples = () => []) {
  const notes = coachingNotes(bb, lifetime);
  const threads = () => bb.sdk.threads;
  db.exec('CREATE TABLE IF NOT EXISTS iz_coach_consent (session TEXT PRIMARY KEY, version TEXT NOT NULL)');
  const consentVersion = db.prepare('SELECT version FROM iz_coach_consent WHERE session=?');
  const changeConsent = db.prepare(`INSERT INTO iz_coach_consent(session,version) VALUES (?,?)
    ON CONFLICT(session) DO UPDATE SET version=excluded.version`);
  const enrolled = db.prepare('SELECT * FROM iz_coach_lanes WHERE parent=? AND enabled=1');
  const linkedParent = db.prepare('SELECT parent FROM iz_review_sessions WHERE session=?');
  const stored = db.prepare('SELECT * FROM iz_coach_lanes WHERE session=?');
  const parentOf = (session: string) => (linkedParent.get(session) as { parent?: string } | undefined)?.parent;
  const laneOf = (parent: string) => enrolled.get(parent) as Lane | undefined;
  const scopeOf = (lane: Lane) => fingerprint(JSON.stringify([lane.parent, lane.vaultId, lane.rulesFolder]));
  function learningScope(session: string, parent: string | undefined, location: RulesLocation | null) {
    const lane = parent ? laneOf(parent) : undefined;
    if (lane?.session === session && location?.vaultId === lane.vaultId && location.rulesFolder === lane.rulesFolder)
      return scopeOf(lane);
  }
  function learningEpoch(session: string) {
    return (consentVersion.get(session) as { version: string } | undefined)?.version ?? 'initial';
  }
  const select = db.prepare('SELECT body FROM iz_coach_improvements WHERE id=?');
  const pendingJobs = db.prepare(`SELECT body FROM iz_coach_improvements WHERE parent=? AND vaultId=? AND rulesFolder=? AND
    (json_extract(body,'$.journal') IS NOT NULL OR
     (json_extract(body,'$.presentation') IS NOT NULL AND json_extract(body,'$.decision') IS NULL) OR
     (json_extract(body,'$.decision.choice')='approved' AND json_extract(body,'$.shipped') IS NULL))
    ORDER BY COALESCE(json_extract(body,'$.checked'),0) LIMIT 12`);
  const journalRows = db.prepare('SELECT body FROM iz_coach_improvements WHERE vaultId=? AND rulesFolder=? ORDER BY rowid DESC LIMIT 100');
  const remember = db.prepare(`INSERT INTO iz_coach_dispatch_evidence VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(thread, digest, origin) DO UPDATE SET at=excluded.at`);
  const evidenceFor = db.prepare('SELECT * FROM iz_coach_dispatch_evidence WHERE thread=? AND digest=? AND at>=?');
  const history = db.prepare('SELECT seq, body FROM iz_review_history WHERE session=? ORDER BY seq DESC LIMIT 300');
  function noteRef(project: string, thread: string, seq?: number) {
    const mention = bbRef(thread, seq);
    try {
      const base = bb.server?.experimental_appUrl;
      if (base && /^proj_[a-z0-9_-]+$/u.test(project) && threadId.test(thread)) {
        const prefix = project === 'proj_personal' ? '' : `/projects/${project}`;
        const url = new URL(`${prefix}/threads/${thread}${seq === undefined ? '' : `#msg=${seq}`}`, base);
        if (url.protocol === 'https:' && !url.username && !url.password) return `[${mention}](${url.href})`;
      }
    } catch { /* Keep the exact BB reference when no public app URL is configured. */ }
    return mention;
  }
  const atom = (id: string) => parse<Improvement>(select.get(id));
  const rows = (lane: Lane) => journalRows.all(lane.vaultId, lane.rulesFolder).map(row => parse<Improvement>(row)!);
  const write = (row: Improvement) => db.prepare('UPDATE iz_coach_improvements SET body=? WHERE id=?').run(JSON.stringify(row), row.id);
  const publish = (row: Improvement) => ({ id: row.id, title: row.candidate.title, scope: row.candidate.scope,
    expected: row.candidate.expected, path: row.address.path, decision: row.decision?.choice ?? 'pending',
    state: row.journal?.attempted ? 'note_unconfirmed' : row.journal ? 'note_pending'
      : row.shipped ? 'shipped' : row.launchBlocked ? 'launch_blocked' : row.dispatch ?? (row.candidate.change.kind === 'observe' ? 'observation' : 'recorded'),
    ...(row.journal && { nextAction: 'Check the exact Obsidian note and its save receipt, then ask this Mailbox parent to settle.' }),
    ...(!row.journal && row.dispatch === 'uncertain' && { nextAction: 'Inspect this Mailbox parent’s children for the existing Toolsmith thread and ask the parent to settle. The saved launch is never repeated.' }),
    ...(row.launchBlocked && { nextAction: 'Check the saved note, the Toolsmith project and its default worktree machine, and the Sol model, then ask the Mailbox parent to settle.' }),
    ...(row.deliveryUnverified && { nextAction: 'Toolsmith delivery evidence is unavailable. Check the linked worker and the Toolsmith connection, then ask the Mailbox parent to settle.' }),
    ...(row.worker && { worker: bbRef(row.worker) }), ...(row.conclusion && { evaluation: row.conclusion }) });
  const limited = new Map<string, number>();
  function warn(stage: string, reason: string) {
    const key = stage + ':' + reason;
    if ((limited.get(key) ?? -Infinity) + cadence <= now() && !lifetime.aborted) {
      limited.set(key, now());
      diagnose(stage, reason);
    }
  }

  // A BB turn's author flag alone can include SDK sends. Only a contemporaneous,
  // host-attributed dispatch record can qualify it as owner evidence.
  function observe(context: MessageDispatchHookContext) {
    const { thread, originPluginId, initiator, senderThreadId, input, queuedMessages, experimental_submission } = context;
    if (thread.originPluginId !== bb.pluginId || queuedMessages.length > 1 || experimental_submission) return;
    const parent = thread.id;
    if (!laneOf(parent)) return;
    const origin = originPluginId === null && initiator === 'user' && senderThreadId === null ? 'user'
      : originPluginId === 'provider-codex' ? 'codex' : 'other';
    const visible = plainMessage(input.blocks);
    if (!visible || !/(?:improvement|Ask Sol to update Inbox Zero\?)/iu.test(visible)) return;
    remember.run(parent, thread.id, fingerprint(visible), now(), origin);
  }
  bb.experimental_hooks?.on('message.dispatch', context => {
    try { observe(context); } catch { warn('coaching_capture', 'unavailable'); }
    return { action: 'proceed' };
  });

  const turnRequests = (thread: string) => threads().events.list({ threadId: thread, types: ['client/turn/requested'],
    order: 'desc', limit: '36', signal: signal() });
  function provenance(thread: string, text: string, at: number) {
    const found = (evidenceFor.all(thread, fingerprint(text), now() - recentWindow) as Signal[])
      .filter(row => Math.abs(row.at - at) <= 120_000);
    if (found.length === 1) return found[0].origin;
  }
  async function verifiedParent(session: string, parent: string) {
    const host = threads();
    const [thread, meta] = await Promise.all([host.get({ threadId: parent, signal: signal() }),
      host.getPluginMetadata({ threadId: parent, signal: signal() })]);
    if (parentOf(session) !== thread.id || thread.originPluginId !== bb.pluginId || thread.archivedAt != null ||
      thread.deletedAt != null || parentMetadata.safeParse(meta).data?.inboxReviewParent !== session)
      problem('Open the active Inbox Zero Mailbox parent.');
    return thread;
  }

  const discussion = db.prepare(`SELECT 1 FROM iz_review_history WHERE session=?
    AND json_extract(body, '$.event')='lesson_discussion'
    AND json_extract(body, '$.threadId')=? AND json_extract(body, '$.turn')=? LIMIT 1`);
  async function guidance(lane: Lane) {
    const host = threads();
    const recent = await Promise.all([false, true].map(archived => host.list({
      parentThreadId: lane.parent, archived, originPluginId: bb.pluginId, limit: 12, signal: signal(),
    })));
    const historyThreads = historyItems(lane).map(item => item.thread);
    const byId = new Map(recent.flat().map(thread => [thread.id, thread]));
    const candidateIds = [...new Set([...byId.keys(), ...historyThreads])].slice(0, 24);
    const metadata = candidateIds.length ? await host.experimental_listPluginMetadata({ threadIds: candidateIds, signal: signal() }) : { threads: [] };
    const eligible = metadata.threads.filter(item =>
      childMetadata.safeParse(item.metadata).data?.inboxReviewSession === lane.session).slice(0, 12);
    const items: CoachingEvidence[] = [];
    for (const { threadId: thread } of [...eligible, { threadId: lane.parent }]) {
      try {
        const status = byId.get(thread) ?? await host.get({ threadId: thread, signal: signal() });
        if (status.originPluginId !== bb.pluginId || status.deletedAt != null ||
            (thread !== lane.parent && ['starting', 'active', 'stopping'].includes(status.status))) continue;
        for (const event of await turnRequests(thread)) {
          if (event.createdAt < now() - recentWindow || (thread !== lane.parent && event.createdAt + quietTime > now())) continue;
          if (thread !== lane.parent && discussion.get(lane.session, thread, event.seq)) continue;
          const text = ownerRequest(event, true);
          if (!text || !potentialGuidance(text)) continue;
          if (thread === lane.parent && /^(?:approve|decline) improvement [a-z0-9_-]+$/iu.test(text)) continue;
          items.push({ key: `chat-${thread}-${event.seq}`, kind: 'guidance', thread, at: event.createdAt,
            seq: event.seq, text: text.slice(0, 900) });
        }
      } catch { warn('coaching_chat_read', 'unavailable'); }
    }
    return items;
  }
  function historyItems(lane: Lane) {
    const stored = (history.all(lane.session) as { seq: number; body: string }[])
      .map(({ seq, body }) => ({ ...JSON.parse(body), seq }) as HistoryRow);
    return reviewEvidence(stored, now() - recentWindow).filter(item => item.at + quietTime <= now());
  }
  async function batch(lane: Lane) {
    const all = [...await guidance(lane), ...historyItems(lane)];
    const ordered = (items: CoachingEvidence[]) => items.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
    const interventions = ordered(all.filter(item => item.kind !== 'case')).slice(0, maxBatch / 2);
    const examples = ordered(all.filter(item => item.kind === 'case')).slice(0, maxBatch / 2);
    return [...interventions, ...examples];
  }
  async function addChecks(items: CoachingEvidence[]) {
    for (const item of items.filter(value => value.kind === 'case').slice(0, 5)) {
      try {
        // Only check completed tool names, never include mail or tool results in coaching evidence.
        const events = await threads().events.list({ threadId: item.thread, types: ['item/completed'],
          order: 'desc', limit: '40', signal: signal() });
        item.checks = observedChecks(events.filter(event => event.createdAt <= item.at));
      } catch { warn('coaching_case_read', 'unavailable'); }
    }
    return items;
  }

  function noteText(row: Improvement, project: string) {
    const item = row.candidate;
    return [
      `# Improvement — ${noteProse(item.title)}`, '', `Scope — ${noteProse(item.scope)}`,
      '', '## Observation', '', noteProse(item.observation), '',
      ...row.source.map(value => `- ${value.kind.replace('_', ' ')} · ${noteRef(project, value.thread, value.seq)} · ${new Date(value.at).toISOString()}${value.seq === undefined ? ' · ' + value.key : ''}`),
      '', '## Hypothesis', '', noteProse(item.hypothesis), '', '## Proposed change', '',
      noteProse(workBrief(item.change) ?? (item.change.kind === 'observe' ? item.change.nextCheck : '')), '',
      '## Expected behaviour', '', noteProse(item.expected), '', '## Owner decision', '',
      item.change.kind === 'observe' ? 'Observation for discussion.' : 'Pending owner decision.', '',
      '## Implementation and subsequent cases', '', `<!-- inbox-zero-improvement:${row.id} -->`, '',
    ].join('\n');
  }

  async function settleNote(row: Improvement) {
    const journal = row.journal;
    if (!journal) return true;
    const marker = journal.kind === 'create' ? `<!-- inbox-zero-improvement:${row.id} -->` :
      `<!-- inbox-zero-coaching:${journal.operation} -->`;
    const existing = await notes.read(row.address).catch(() => undefined);
    if (existing && existing.hash === journal.resultHash && existing.text.includes(marker)) {
      row.noteHash = existing.hash;
      delete row.journal;
      write(row);
      return true;
    }
    if (journal.attempted) {
      warn('coaching_note', 'unconfirmed');
      return false;
    }
    if (journal.kind === 'append' && (!existing || existing.hash !== journal.expectedHash ||
        !existing.text.includes(`<!-- inbox-zero-improvement:${row.id} -->`))) {
      warn('coaching_note', 'unavailable_or_changed');
      return false;
    }
    journal.resultHash = journal.kind === 'create' ? fingerprint(journal.text) :
      fingerprint(existing!.text + (existing!.text.endsWith('\n') ? '' : '\n') + '\n' + journal.text + '\n');
    journal.attempted = true;
    write(row);
    try {
      const receipt = journal.kind === 'create' ? await notes.create(row.address, journal.operation, journal.text)
        : await notes.append(row.address, existing!.hash, journal.operation, journal.text);
      if (receipt.operationId === journal.operation && receipt.outcome === 'not_saved') {
        // A known refusal is eligible for a later attempt after availability changes.
        delete journal.attempted;
        write(row);
        warn('coaching_note', 'not_saved');
        return false;
      }
      const read = await notes.read(row.address);
      if (read.hash === journal.resultHash && read.text.includes(marker)) {
        row.noteHash = read.hash;
        delete row.journal;
        write(row);
        return true;
      }
    } catch { /* A dispatched write is reconciled only by exact read-back. */ }
    warn('coaching_note', 'unconfirmed');
    return false;
  }

  function append(row: Improvement, label: string, text: string) {
    const operation = randomUUID();
    row.journal = { operation, kind: 'append', expectedHash: row.noteHash,
      text: `### ${label}\n\n${text}\n\n<!-- inbox-zero-coaching:${operation} -->` };
    write(row);
  }

  async function decision(row: Improvement, lane: Lane) {
    const show = row.presentation;
    if (!show || row.decision || row.journal || now() > show.at + questionLifetime) return;
    for (const event of (await turnRequests(row.parent)).reverse()) {
      if (event.createdAt < show.at || event.createdAt > show.at + questionLifetime) continue;
      const message = ownerRequest(event);
      if (!message) continue;
      const origin = provenance(row.parent, message, event.createdAt);
      if (event.type !== 'client/turn/requested' ||
          (origin === 'user' && event.data.originPluginId !== undefined) ||
          (origin === 'codex' && event.data.originPluginId !== 'provider-codex')) continue;
      const choice = origin && consent(row, message, origin);
      if (!choice) continue;
      const current = await notes.read(row.address).catch(() => undefined);
      if (current?.hash !== show.hash || current.hash !== row.noteHash) {
        warn('coaching_consent', 'note_unavailable_or_changed');
        return;
      }
      row.decision = { choice, seq: event.seq, at: event.createdAt };
      append(row, 'Owner decision', `${choice === 'approved' ? 'Approved' : 'Declined'} · ${noteRef(lane.project, row.parent, event.seq)} · ${new Date(event.createdAt).toISOString()}`);
      return;
    }
  }

  async function apply(row: Improvement, lane: Lane) {
    if (row.decision?.choice !== 'approved' || row.journal || row.dispatch) return;
    const current = await notes.read(row.address).catch(() => undefined);
    if (!current || current.hash !== row.noteHash) {
      row.launchBlocked = true;
      write(row);
      warn('coaching_dispatch', 'note_unavailable_or_changed');
      return;
    }
    const brief = workBrief(row.candidate.change);
    if (!brief || !safeSynthetic(brief)) return;
    const deadline = signal();
    const [settings, models] = await Promise.all([
      bb.sdk.plugins.getSettings({ pluginId: 'toolsmith', signal: deadline }),
      bb.sdk.providers.models({ providerId: defaultReviewModel.providerId, signal: deadline }),
    ]);
    const projectId = settings.values.project;
    if (typeof projectId !== 'string' || !models.models.some(model => model.id === defaultReviewModel.model))
      return problem('The Toolsmith PA project or Sol model is unavailable. The approved improvement is saved.');
    const project = await bb.sdk.projects.get({ projectId, signal: deadline });
    if (project.kind !== 'standard' || !project.sources.length)
      return problem('The configured Toolsmith project has no development checkout.');
    const defaults = project.sources.filter(source => source.isDefault);
    const machine = defaults.length === 1 ? defaults[0] : project.sources.length === 1 ? project.sources[0] : undefined;
    if (!machine?.hostId) return problem('Choose the default machine source for the Toolsmith project.');
    await verifiedParent(lane.session, lane.parent);
    // Persist the dispatch intent before crossing the spawn boundary. An
    // interrupted spawn can only be reconciled by exact child metadata.
    row.dispatch = 'uncertain';
    delete row.launchBlocked;
    write(row);
    try {
      const worker = await threads().spawn({
        ...defaultReviewModel, projectId, parentThreadId: lane.parent, parentNotifications: 'off', visibility: 'visible',
        environment: { type: 'provider', environmentProviderId: 'git-worktree', inputs: { branch: { kind: 'default' } },
          machine: { type: 'existing', hostId: machine.hostId } },
        title: 'Sol · Toolsmith: Inbox Zero improvement', pluginMetadata: { inboxZeroImprovement: row.id },
        input: textInput(`You are the approved PA Toolsmith worker for this synthetic Inbox Zero improvement. Load pa-toolsmith. Verify preflight in this worktree, claim only inbox-zero, and follow the repository verification and delivery rules. If preflight or ownership is blocked, use the normal Toolsmith feedback path. Keep evidence synthetic. Access and effects are limited to PA code for this task. Preserve account permissions, approval policy and personal rules. Before release --completed verify publication of the full scoped commit range and runtime delivery as applicable.\n\nOwner-approved synthetic brief:\n${brief}`),
      });
      row.worker = worker.id;
      row.dispatch = 'linked';
      append(row, 'Implementation started', bbRef(worker.id));
    } catch { warn('coaching_spawn', 'unconfirmed'); }
  }

  async function reconcileWorker(row: Improvement) {
    if (row.dispatch === 'uncertain') {
      const host = threads();
      const deadline = signal();
      const [open, archived] = await Promise.all([false, true].map(archived => host.list({
        parentThreadId: row.parent, archived, originPluginId: bb.pluginId, includeHidden: true, limit: 100, signal: deadline,
      })));
      if (open.length >= 100 || archived.length >= 100) return;
      const children = [...open, ...archived];
      if (!children.length) return;
      const found = await host.experimental_listPluginMetadata({ threadIds: children.map(child => child.id), signal: deadline });
      const match = found.threads.filter(item => workerMetadata.safeParse(item.metadata).data?.inboxZeroImprovement === row.id);
      if (match.length !== 1) return;
      row.worker = match[0].threadId;
      row.dispatch = 'linked';
      append(row, 'Implementation started', bbRef(row.worker));
    }
    if (row.worker && !row.shipped && !row.journal) {
      const work = await bb.sdk.plugins.callRpc({ pluginId: 'toolsmith', method: 'inboxZeroCompletion', input: { threadId: row.worker },
        outputSchema: z.object({ completed: z.boolean() }), signal: signal() }).catch(() => undefined);
      if (!work) {
        row.deliveryUnverified = true;
        write(row);
        warn('coaching_delivery', 'unavailable');
        return;
      }
      if (row.deliveryUnverified) {
        delete row.deliveryUnverified;
        write(row);
      }
      if (work.completed) {
        row.shipped = now();
        append(row, 'Shipped', `Toolsmith recorded completed delivery · ${bbRef(row.worker)}. Evaluation is pending.`);
      }
    }
  }

  let serial: Promise<unknown> = Promise.resolve();
  function run<T>(job: () => Promise<T>): Promise<T> {
    const next = serial.then(() => { lifetime.throwIfAborted(); return job(); });
    serial = next.catch(() => undefined);
    return next;
  }
  async function maintain(lane: Lane, retryBlocked = false) {
    for (const entry of pendingJobs.all(lane.parent, lane.vaultId, lane.rulesFolder)) {
      const row = parse<Improvement>(entry)!;
      row.checked = now();
      write(row);
      try {
      if (row.journal && !await settleNote(row)) continue;
        await decision(row, lane);
        if (row.journal && !await settleNote(row)) continue;
        try { if (retryBlocked || !row.launchBlocked) await apply(row, lane); }
        catch {
          row.launchBlocked = true;
          write(row);
          warn('coaching_dispatch', 'unavailable');
        }
        if (!row.journal && row.dispatch) await reconcileWorker(row);
        if (row.journal) await settleNote(row);
      } catch (error) {
        if (error instanceof CoachError) warn('coaching_dispatch', 'unavailable');
        else throw error;
      }
    }
  }
  async function sameRules(lane: Lane) {
    const active = await rules();
    return active?.vaultId === lane.vaultId && active.rulesFolder === lane.rulesFolder;
  }

  async function wake(lane: Lane, requested = false) {
    const observedAt = now();
    const taught = examples(lane.session, scopeOf(lane));
    const freshExample = taught.some(item => item.at >= lane.woke);
    if (!requested && !freshExample && now() - lane.woke < cadence) return 'quiet';
    if (!await sameRules(lane)) return 'configuration_changed';
    const parent = await verifiedParent(lane.session, lane.parent);
    if (!isIdle(parent)) return 'parent_busy';
    const [queue, interactions] = await Promise.all([
      threads().queuedMessages.list({ threadId: parent.id, signal: signal() }),
      threads().interactions.list({ threadId: parent.id, signal: signal() }),
    ]);
    if (queue.length || interactions.some(row => row.status === 'pending' || row.status === 'resolving')) return 'parent_busy';
    const items = await batch(lane);
    const saved = rows(lane);
    const interventions = items.filter(item => item.kind !== 'case');
    const freshIntervention = interventions.some(item => item.at > lane.woke);
    const newCase = now() - lane.woke >= comparisonCadence && saved.some(row => row.shipped && !row.journal &&
      items.some(item => item.kind === 'case' && item.at > row.shipped! && !row.evaluated?.includes(item.key)));
    const check = [...interventions, ...(newCase ? items.filter(item => item.kind === 'case') : [])];
    const keys = [...check.map(item => item.key), ...taught.map(item => item.id)];
    const watermark = fingerprint(keys.sort().join(','));
    if (!requested && ((!freshIntervention && !newCase && !freshExample) || !keys.length || lane.watermark === watermark ||
      !freshExample && saved.some(row => row.parent === lane.parent && activeProposal(row) && row.presentation &&
        row.presentation.at + questionLifetime > now()))) return 'quiet';
    // Even if the dispatch fails after acceptance, do not wake this batch again.
    db.prepare('UPDATE iz_coach_lanes SET woke=?, watermark=? WHERE session=?').run(observedAt, watermark, lane.session);
    try {
      await threads().send({ threadId: lane.parent, mode: 'queue-if-active',
        input: textInput('Mailbox coaching check. Load inbox-zero-coaching and call inbox_zero_coach with action read. Review the evidence and any owner-selected examples. If there is no meaningful update, finish silently.') });
      return 'queued';
    } catch {
      warn('coaching_wake', 'unconfirmed');
      return 'dispatch_unconfirmed';
    }
  }
  let polling = false;
  const timer = setInterval(() => {
    if (polling || lifetime.aborted) return;
    polling = true;
    void run(async () => {
      db.prepare('DELETE FROM iz_coach_dispatch_evidence WHERE at<?').run(now() - recentWindow);
      const due = db.prepare('SELECT * FROM iz_coach_lanes WHERE enabled=1 AND checked<=? ORDER BY checked LIMIT 2')
        .all(now() - 60_000) as Lane[];
      for (const lane of due) {
        db.prepare('UPDATE iz_coach_lanes SET checked=? WHERE session=?').run(now(), lane.session);
        try {
          if (!await sameRules(lane)) continue;
          await maintain(lane);
          await wake(lane);
        } catch { warn('coaching_reconcile', 'unavailable'); }
      }
    }).catch(() => warn('coaching_tick', 'unavailable')).finally(() => { polling = false; });
  }, 15_000);
  timer.unref();

  async function settings(input: z.output<typeof coachSettings>, session: string) {
    return run(async () => {
      const lane = stored.get(session) as (Lane & { enabled: number }) | undefined;
      const parent = parentOf(session);
      if (input.action === 'status') return { state: lane?.enabled ? 'enabled' : 'paused', available: Boolean(parent),
        ...(parent && { parent: bbRef(parent) }), ...(lane && { notesFolder: lane.directory || '/' }) };
      if (input.action === 'pause') {
        triageTransaction(db, () => {
          const changed = db.prepare('UPDATE iz_coach_lanes SET enabled=0 WHERE session=? AND enabled=1').run(session).changes;
          if (changed) changeConsent.run(session, randomUUID());
        });
        return { state: 'paused' };
      }
      if (!parent) return problem('This Mailbox has no existing review parent yet. Open its first Plan and try again.');
      if (input.action === 'review') {
        if (!lane?.enabled) return problem('Enable coaching for this Mailbox first.');
        return { state: await wake(lane, true), parent: bbRef(parent) };
      }
      const thread = await verifiedParent(session, parent);
      const location = await rules();
      if (!location) return problem('Choose an Obsidian vault and the existing Rules folder in Inbox Zero Configuration.');
      const pinned = db.prepare('SELECT directory FROM iz_coach_lanes WHERE vaultId=? AND rulesFolder=? LIMIT 1')
        .get(location.vaultId, location.rulesFolder) as { directory: string } | undefined;
      const directory = pinned?.directory ?? (await notes.location(location)).directory;
      triageTransaction(db, () => {
        const current = stored.get(session) as Lane | undefined;
        if (current && (current.parent !== parent || current.vaultId !== location.vaultId || current.rulesFolder !== location.rulesFolder))
          changeConsent.run(session, randomUUID());
        db.prepare(`INSERT INTO iz_coach_lanes(session,parent,project,vaultId,rulesFolder,directory,enabled)
          VALUES (?,?,?,?,?,?,1) ON CONFLICT(session) DO UPDATE SET enabled=1, parent=excluded.parent, project=excluded.project,
          vaultId=excluded.vaultId, rulesFolder=excluded.rulesFolder, directory=excluded.directory`)
          .run(session, parent, thread.projectId, location.vaultId, location.rulesFolder, directory);
      });
      return { state: 'enabled', parent: bbRef(parent), notesFolder: directory || '/' };
    });
  }

  async function coach(input: z.output<typeof coachAction>, parent: string) {
    return run(async () => {
      const lane = laneOf(parent);
      if (!lane || !await sameRules(lane)) return problem('Enable coaching for this Mailbox using the current Obsidian configuration.');
      await verifiedParent(lane.session, parent);
      if (input.action === 'settle') {
        await maintain(lane, true);
        return { improvements: rows(lane).filter(row => row.parent === parent).map(publish).slice(0, 12) };
      }
      const items = await batch(lane);
      if (input.action === 'read') {
        return { evidence: await addChecks(items), examples: examples(lane.session, scopeOf(lane)),
          improvements: rows(lane).map(publish).slice(0, 20) };
      }
      if (input.action === 'propose' || input.action === 'revise') {
        const candidate = input.proposal;
        const selected = [...new Set(candidate.sources)].map(key => items.find(item => item.key === key));
        if (selected.some(item => !item) || !selected.some(item => item?.kind !== 'case'))
          return problem('Cite current owner guidance or an explicit owner correction from this Mailbox.');
        const exact = selected as CoachingEvidence[];
        const brief = workBrief(candidate.change);
        const privateExamples = candidate.change.kind === 'custom' ? examples(lane.session, scopeOf(lane)) : [];
        const privateText = [...items.flatMap(item => item.text ?? []), ...privateExamples.flatMap(example =>
          [example.brief, example.heading, ...Object.values(example.screening), ...example.steps, ...(example.completedEarlier ?? [])])];
        if (brief && (!safeSynthetic(brief) || (candidate.change.kind === 'custom' && copiedEvidence(brief, privateText))))
          return problem('The synthetic brief could contain private evidence. Use fictional examples and general behaviour.');
        const found = db.prepare('SELECT body FROM iz_coach_improvements WHERE vaultId=? AND rulesFolder=? AND key=?')
          .get(lane.vaultId, lane.rulesFolder, candidate.key);
        const existing = parse<Improvement>(found);
        if (input.action === 'revise') {
          if (!existing || existing.id !== input.id || existing.parent !== parent || existing.dispatch || existing.journal ||
              (existing.decision && (!existing.launchBlocked || existing.decision.choice !== 'approved')))
            return problem('Choose an unanswered improvement in this Mailbox with a confirmed note.');
          if (!existing.decision) {
            await decision(existing, lane);
            if (existing.decision) return publish(existing);
          }
          const current = await notes.read(existing.address);
          if (!current.text.includes(`<!-- inbox-zero-improvement:${existing.id} -->`))
            return problem('The saved note no longer identifies this improvement.');
          existing.noteHash = current.hash;
          delete existing.presentation;
          delete existing.decision;
          delete existing.launchBlocked;
          existing.candidate = candidate;
          existing.source = exact.map(({ text: _text, ...reference }) => reference);
          const describe = [candidate.title, candidate.scope, 'Observation — ' + candidate.observation,
            'Hypothesis — ' + candidate.hypothesis, 'Expected behaviour — ' + candidate.expected,
            workBrief(candidate.change) ?? 'Observation for discussion.'].map(noteProse).join('\n\n');
          const revised = describe + '\n\n' + exact.map(item => noteRef(lane.project, item.thread, item.seq)).join(' · ');
          if (revised.length > 1830) return problem('Shorten the revised proposal so it fits in the improvement note.');
          append(existing, 'Revised proposal', revised);
          await settleNote(existing);
          return publish(existing);
        }
        if (existing) return { state: 'existing', improvement: publish(existing) };
        const id = randomUUID();
        const filename = 'Improvement - ' + candidate.key + ' - ' + id + '.md';
        const row: Improvement = { id, parent, address: { vaultId: lane.vaultId, path: posix.join(lane.directory, filename) },
          candidate, source: exact.map(({ text: _text, ...reference }) => reference), content: '', created: now() };
        row.content = noteText(row, lane.project);
        row.journal = { operation: id, kind: 'create', text: row.content };
        db.prepare('INSERT INTO iz_coach_improvements VALUES (?, ?, ?, ?, ?, ?)').run(id, parent, lane.vaultId, lane.rulesFolder,
          candidate.key, JSON.stringify(row));
        await settleNote(row);
        return publish(row);
      }
      const row = atom(input.id);
      if (row && (row.address.vaultId !== lane.vaultId || !db.prepare(
        'SELECT 1 FROM iz_coach_improvements WHERE id=? AND rulesFolder=?').get(input.id, lane.rulesFolder)))
        return problem('This improvement is outside the configured collection.');
      if (!row) return problem('This improvement is outside the configured collection.');
      if (input.action === 'present') {
        if (row.parent !== parent || !activeProposal(row)) return problem('This proposal cannot be presented here.');
        // Reconcile an answer to the previous presentation before replacing its challenge.
        await decision(row, lane);
        if (row.decision) return publish(row);
        if (row.journal && !await settleNote(row)) return publish(row);
        const note = await notes.read(row.address).catch(() => undefined);
        if (!note || note.hash !== row.noteHash) return problem('The saved proposal is unavailable or changed. Review the Obsidian note and revise the proposal before asking again.');
        if (rows(lane).some(other => other.id !== row.id && other.parent === parent && activeProposal(other) &&
            other.presentation && other.presentation.at + questionLifetime > now()))
          return problem('Another improvement has an open question in this Mailbox. Discuss it, answer it, or revisit this proposal after it expires.');
        if (row.presentation && row.presentation.at + questionLifetime > now())
          return { ...publish(row), confirmation: presentation(row, row.presentation.token), reissued: false };
        row.presentation = { token: randomBytes(9).toString('base64url'), at: now(), hash: note.hash };
        write(row);
        return { ...publish(row), confirmation: presentation(row, row.presentation.token), reissued: true };
      }
      if (!row.shipped || row.journal) return problem('Wait for recorded Toolsmith delivery and its note checkpoint before evaluating.');
      if ((row.evaluated?.length ?? 0) + new Set(input.refs).size > 80)
        return problem('The saved improvement has reached its evaluation limit. Read its conclusions in Obsidian.');
      const comparable = [...new Set(input.refs)].map(key => items.find(item => item.key === key));
      if (comparable.some(item => !item || item.at <= row.shipped! || !item.plan ||
          row.source.some(initial => initial.thread === item.thread) || row.evaluated?.includes(item.key)) ||
          !comparable.some(item => item?.kind === 'case'))
        return problem('Cite a new comparable Plan or outcome after delivery.');
      row.evaluated = [...new Set([...(row.evaluated ?? []), ...input.refs])];
      row.conclusion = input.conclusion;
      append(row, 'Subsequent cases', `${noteProse(input.observation)}\n\nConclusion — ${input.conclusion.replace('_', ' ')}\n\n` +
        comparable.map(item => `- ${noteRef(lane.project, item!.thread, item!.seq)} · ${new Date(item!.at).toISOString()} · ${item!.key}`).join('\n'));
      await settleNote(row);
      return publish(row);
    });
  }
  return { settings, coach, learningScope, learningEpoch, error: (error: unknown) => {
    if (error instanceof CoachError) return error.message;
    warn('coaching_tool', 'unavailable');
    return 'Mailbox coaching could not verify the requested operation. Open the Mailbox parent and check its improvement state.';
  }, async dispose() { clearInterval(timer); await serial; } };
}
