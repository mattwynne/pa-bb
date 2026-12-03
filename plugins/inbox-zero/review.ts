import { createHash, randomUUID } from 'node:crypto';
import { evidence, finding, isPaperworkFolder, subjectTerms, type folders, type priorAction, type recoveryPreview, type reviewRpc } from './review-contract.ts';
import type { Approval, Archive, ArchiveOutcome, ArchivePlan, Capture, CaptureOutcome, Decision, Finding, MailSource, Scope, Source, ReviewData, ReviewStore, View } from './review-state.ts';
import { z } from 'zod';
import type { RelatedMatches, RelatedSearch, RelatedSelection } from './related-contract.ts';
import { replyOwnsSource } from './reply.ts';
import { calendarReferenceBlocked } from './reference-calendar.ts';
import { subscriptionOwnsSource } from './subscriptions.ts';

type Evidence = z.infer<typeof evidence>;
type Prepared = Finding & Pick<Decision, 'related' | 'suggestedTarget' | 'suggestedCalendar'>;
type RecoveryPreview = z.infer<typeof recoveryPreview>;
type Ref = { id: string; revision: number };
type Standing = z.infer<typeof import('./review-contract.ts').standing>;
type Manual = z.infer<typeof reviewRpc.reviewRecord.input>;
export type ReviewPorts = {
  queue(scope: Scope, offset: number): Promise<string[]>;
  evidence(accountId: string, emailId: string): Promise<Evidence>;
  readOriginal(accountId: string, emailId: string): Promise<MailSource & { original: import('./review-state.ts').Original }>;
  readSource(accountId: string, emailId: string): Promise<MailSource>;
  investigate(input: Evidence, signal: AbortSignal): Promise<Finding[] | null>;
  thread(requestId: string, spawn: boolean): Promise<string | undefined>;
  capture(effect: Capture, operationId: string, reconcile: boolean): Promise<CaptureOutcome>;
  captureEvidence(effect: Capture, operationId: string): Promise<{
    noteVersion: string; receipt: 'saved_locally_pending_sync' | 'not_saved' | 'uncertain' | null; actionPresent: boolean;
    currentAction?: { line: number; text: string };
  }>;
  archive(plan: ArchivePlan, operationId: string, reconcile: boolean): Promise<ArchiveOutcome>;
  standing(input: Standing): Promise<MailSource & { expectedMailboxIds: string[] }>;
  validateFolder?(accountId: string, mailboxId: string): Promise<boolean>;
  related?(accountId: string, emailId: string, query: string): Promise<RelatedMatches>;
  suggestTarget?(item: Finding, mail: Evidence['messages']): Promise<Decision['suggestedTarget']>;
  suggestCalendar?(accountId: string, item: Finding, mail: import('./review-state.ts').Original): Promise<Decision['suggestedCalendar']>;
  projectDestination?(area: Approval['target'], title: string): Promise<Approval['target']>;
  mailFolders?(): Promise<z.infer<typeof folders>>;
  diagnose(stage: string, category: string): void;
};

const findings = z.array(finding).max(8);
const scopedKey = (id: string) => 'mail:' + id;
const fromKey = (key: string) => key.slice(5);
const awaitingEvidence = (status: string) => status === 'pending' || status === 'uncertain';
const recoveryLimit = 8;
type Recoverable =
  | { kind: 'capture'; operationId: string; effect: Capture; owner: Decision }
  | { kind: 'archive' | 'filing'; operationId: string; archive: Archive; entry: Source };

export function reviewService(store: ReviewStore, ports: ReviewPorts) {
  let lane: Promise<unknown> = Promise.resolve();
  const lifetime = new AbortController();
  let batchTask = Promise.resolve();
  let batchLifetime = new AbortController();
  const workers = new Set<Promise<void>>();
  const investigations = new Map<string, Promise<Finding[] | null>>();
  let preparedBatch: { scope: string; offset: number; originals: Map<string, import('./review-state.ts').Original> } | undefined;
  const newBatch = (scope: Scope, offset: number, exactEmailId?: string) => {
    const data = store.read();
    data.selected = scope;
    data.offset = offset;
    data.round = randomUUID();
    data.batch = 'loading';
    data.visible = [];
    store.save(data);
    batchLifetime.abort();
    batchLifetime = new AbortController();
    const request = AbortSignal.any([lifetime.signal, batchLifetime.signal]);
    const prior = batchTask;
    batchTask = background(async () => {
      await prior;
      if (!request.aborted) await scoutBatch(scope, offset, data.round, request, exactEmailId);
    });
    return view();
  };
  function exclusive<T>(work: () => T | Promise<T>): Promise<T> {
    const current = lane.then(work);
    lane = current.catch(() => {});
    return current;
  }
  function background(work: () => Promise<void>) {
    const worker = Promise.resolve().then(work).catch(() => ports.diagnose('review_worker', 'unavailable'));
    workers.add(worker);
    void worker.then(() => workers.delete(worker));
    return worker;
  }
  function record(data: ReviewData, account: string, id: string): Source | undefined {
    return data.sources[scopedKey(account)]?.[scopedKey(id)];
  }
  function own(data: ReviewData, account: string, id: string): Source {
    const records = data.sources[scopedKey(account)] ??= {};
    return records[scopedKey(id)] ??= { scout: 'pending' };
  }
  function linked(data: ReviewData, account: string, sourceId: string) {
    return Object.values(data.decisions).filter(item => item.accountId === account && !item.superseded && item.sourceIds.includes(sourceId));
  }
  function previousCapture(data: ReviewData, item: Ref) {
    return Object.entries(data.captures).reverse().find(([, effect]) => effect.owner.id === item.id &&
      effect.owner.revision < item.revision && effect.status === 'confirmed');
  }
  async function inspectPriorAction(data: ReviewData, ref: Ref): Promise<z.infer<typeof priorAction> | null> {
    requireDecision(data, ref);
    const previous = previousCapture(data, ref);
    if (!previous) return null;
    const [id, effect] = previous;
    try {
      const read = await ports.captureEvidence(effect, effect.attemptId ?? id);
      if (read.receipt === 'saved_locally_pending_sync' && read.actionPresent && read.currentAction) {
        return { state: 'verified', target: effect.target,
          correction: { version: read.noteVersion, line: read.currentAction.line, previous: read.currentAction.text } };
      }
    } catch { ports.diagnose('review_prior_action', 'unavailable'); }
    return { state: 'ambiguous', target: effect.target };
  }
  function* unresolved(data: ReviewData): Generator<Recoverable> {
    for (const [operationId, effect] of Object.entries(data.captures)) {
      const owner = data.decisions[effect.owner.id];
      if (owner && awaitingEvidence(effect.status)) yield { kind: 'capture', operationId, effect, owner };
    }
    for (const entries of Object.values(data.sources)) {
      for (const entry of Object.values(entries)) {
        for (const archive of [entry.archive, entry.standing, entry.paperwork]) {
          if (archive && awaitingEvidence(archive.status)) yield { kind: archive.plan.filing === 'paperwork' ? 'filing' : 'archive', operationId: archive.operationId, archive, entry };
        }
      }
    }
  }
  function recoveryLabel(item: Recoverable) {
    return item.kind === 'capture' ? item.effect.action
      : item.entry.originals?.find(mail => mail.id === item.archive.plan.emailId)?.subject || 'Fastmail message';
  }
  function captureBlocked(data: ReviewData, accountId: string, sourceIds: string[], decisionId?: string) {
    return sourceIds.some(id => awaitingEvidence(record(data, accountId, id)?.paperwork?.status ?? '')) ||
      replyOwnsSource(data, accountId, sourceIds) || calendarReferenceBlocked(data, accountId, sourceIds) || Object.values(data.captures).some(effect => awaitingEvidence(effect.status) &&
      (effect.owner.id === decisionId || (data.decisions[effect.owner.id]?.accountId === accountId &&
        sourceIds.some(id => Object.hasOwn(effect.versions, scopedKey(id))))));
  }
  async function inspectRecovery(data: ReviewData, operationId: string) {
    for (const item of unresolved(data)) {
      if (item.operationId !== operationId) continue;
      const label = recoveryLabel(item);
      const preview = { operationId, label };
      const digest = (facts: unknown) => createHash('sha256').update(JSON.stringify([operationId, facts])).digest('hex');
      if (item.kind === 'capture') {
        const { effect, owner } = item;
        const read = await ports.captureEvidence(effect, effect.attemptId ?? operationId);
        const observed = read.receipt === 'saved_locally_pending_sync' && read.actionPresent ? 'confirmed'
          : read.receipt === 'not_saved' && !read.actionPresent ? 'not_saved'
          : read.actionPresent ? 'action_present' : 'action_absent';
        const display: RecoveryPreview = { ...preview, kind: 'capture', observed, target: effect.target, evidence: digest(read),
          originals: originals(data, owner.accountId, Object.keys(effect.versions).map(fromKey)) };
        return { item, display };
      }
      const plan = item.archive.plan;
      const read = await ports.readOriginal(plan.accountId, plan.emailId);
      if (read.accountId !== plan.accountId || read.emailId !== plan.emailId || read.identity !== plan.identity)
        throw new Error('Fastmail could not verify the exact original.');
      const currentMailboxIds = [...read.mailboxIds].sort();
      const display: RecoveryPreview = { ...preview, kind: item.kind, observed: 'mailbox_state', originals: [read.original],
        currentMailboxIds, removedMailboxIds: plan.expectedMailboxIds, evidence: digest([read.identity, currentMailboxIds]) };
      return { item, display };
    }
    throw new Error('This operation no longer needs verification. Refresh Inbox Zero.');
  }
  function view(): View {
    const data = store.read();
    const selected = data.selected;
    const recovery: View['recovery'] = [];
    for (const item of unresolved(data)) {
      recovery.push({ operationId: item.operationId, kind: item.kind, label: recoveryLabel(item) });
      if (recovery.length === recoveryLimit) break;
    }
    if (!selected) return { selected, offset: data.offset, batch: data.batch, mail: [], decisions: [], recovery };
    const account = selected.accountId;
    const sourceOrder = new Map(data.visible.map((id, index) => [id, index]));
    const decisions = Object.values(data.decisions).filter(item => !item.superseded && item.accountId === account &&
      item.sourceIds.some(id => sourceOrder.has(id)));
    const first = (item: Decision) => Math.min(...item.sourceIds.map(id => sourceOrder.get(id) ?? Infinity));
    decisions.sort((left, right) => Number(left.state === 'settled') - Number(right.state === 'settled') || first(left) - first(right));
    return { selected, offset: data.offset, batch: data.batch, recovery,
      mail: data.visible.map(emailId => {
        const value = record(data, account, emailId);
        const original = value?.originals?.find(mail => mail.id === emailId);
        return { emailId, scout: value?.scout ?? 'pending', ...(original ? { original } : {}),
          ...(subscriptionOwnsSource(value) ? { subscriptionBlocked: true as const } : {}),
          ...(value?.thread?.threadId ? { threadId: value.thread.threadId } : {}),
          ...(value?.paperwork && value.paperwork.plan.destMailboxId !== selected.mailboxId ? { paperwork: value.paperwork.status } : {}),
          ...(value?.archive ? { archive: value.archive.status } : value?.retainMail ? { archive: 'retained' as const } : {}) };
      }),
      decisions: decisions.map(({ id, revision, state, summary, uncertainty, action, sourceIds, effectId, accountId, hints, related, suggestedTarget, suggestedCalendar, acknowledged }) => {
        const priorTarget = state === 'open' ? previousCapture(data, { id, revision })?.[1].target : undefined;
        return {
          id, revision, state, summary, sourceIds,
          ...(uncertainty ? { uncertainty } : {}), ...(action ? { action } : {}),
          ...(hints ? { hints } : {}), ...(related ? { related } : {}), ...(suggestedTarget ? { suggestedTarget } : {}),
          ...(priorTarget ? { previousCapture: priorTarget } : {}),
          ...(suggestedCalendar ? { suggestedCalendar } : {}),
          ...(acknowledged ? { acknowledged } : {}),
          originals: originals(data, account, sourceIds),
          reviewNeeded: originals(data, account, sourceIds.filter(sourceId => {
            const source = record(data, account, sourceId);
            return source?.scout !== 'complete' || !source.mailboxId;
          })).map(original => {
            const owner = record(data, account, original.id);
            return { original, mailboxIds: owner?.candidateMailboxIds ?? (owner?.mailboxId ? [owner.mailboxId] : []) };
          }),
          ...(Object.values(data.calendarReferences ?? {}).some(({ state }) => state.preview.ref.id === id &&
            state.preview.ref.revision === revision && state.referenceStatus === 'verified' && state.calendarStatus === 'verified' &&
            !state.closed && !state.sourceChanged && !state.referenceDrift) ? { calendarReferenceVerified: true as const } : {}),
          ...(Object.values(data.replies ?? {}).some(work => work.ref.id === id && work.ref.revision === revision &&
            work.effects.capture?.write === 'verified') ? { replyVerified: true as const } : {}),
          ...(Object.values(data.calendarReferences ?? {}).some(({ state }) => state.preview.ref.id === id &&
            state.resolvedRevision === revision) ? { keptAfterCalendar: true as const } : {}),
          ...(captureBlocked(data, accountId, sourceIds, id) ? { recoveryBlocked: true as const } : {}),
          ...(effectId && data.captures[effectId] ? { outcome: data.captures[effectId].status } : {}),
        };
      }),
    };
  }
  function originals(data: ReviewData, account: string, ids: string[]) {
    return ids.flatMap(id => {
      const value = record(data, account, id)?.originals?.find(mail => mail.id === id);
      return value ? [value] : [];
    });
  }
  function requireDecision(data: ReviewData, ref: Ref) {
    const item = data.decisions[ref.id];
    if (!item || item.superseded || item.revision !== ref.revision || item.state !== 'open') {
      throw new Error('This decision changed. Refresh it and review the current version.');
    }
    return item;
  }
  function addFinding(data: ReviewData, accountId: string, parent: string, item: Prepared) {
    const id = randomUUID();
    data.decisions[id] = { ...item, id, accountId, parent, revision: 1, state: 'open' };
  }
  function validateFindings(items: Finding[], known: string[]) {
    return findings.parse(items).map(item => {
      if (new Set(item.sourceIds).size !== item.sourceIds.length || item.sourceIds.some(id => !known.includes(id)))
        throw new Error('A finding cites email outside the reviewed evidence.');
      const invitation = item.hints?.calendar?.invitationSourceId;
      if (invitation && !item.sourceIds.includes(invitation)) throw new Error('A calendar suggestion must cite the exact invitation.');
      return item;
    });
  }
  function reopen(data: ReviewData, account: string, sourceId: string, version: string) {
    const current = record(data, account, sourceId);
    if (!current?.observedVersion || current.observedVersion === version) return;
    for (const item of linked(data, account, sourceId)) {
      item.revision++;
      item.state = 'open';
      item.uncertainty = 'The email conversation changed. Review this decision again.';
      delete item.suggestedTarget;
      delete item.suggestedCalendar;
      if (!item.effectId || !awaitingEvidence(data.captures[item.effectId]?.status ?? '')) delete item.effectId;
    }
  }
  async function suggestContext(accountId: string, item: Finding, sources: Evidence['messages']) {
    const invitationId = item.hints?.calendar?.invitationSourceId ?? (item.sourceIds.length === 1 ? item.sourceIds[0] : undefined);
    const invitation = sources.find(mail => mail.id === invitationId);
    const [target, calendar] = await Promise.allSettled([
      item.hints?.kind ? ports.suggestTarget?.(item, sources) : undefined,
      invitation && item.hints?.calendar ? ports.suggestCalendar?.(accountId, item, invitation) : undefined,
    ]);
    if (target.status === 'rejected') ports.diagnose('review_suggest_destination', 'unavailable');
    if (calendar.status === 'rejected') ports.diagnose('review_calendar_suggestion', 'unavailable');
    return {
      ...(target.status === 'fulfilled' && target.value ? { suggestedTarget: target.value } : {}),
      ...(calendar.status === 'fulfilled' && calendar.value ? { suggestedCalendar: calendar.value } : {}),
    };
  }
  async function prepareFindings(scope: Scope, source: Evidence, result: (Finding & Pick<Decision, 'reviewedCandidates'>)[], request: AbortSignal) {
    const anchor = source.messages.find(mail => mail.id === source.emailId)!;
    const queries = new Map<string, RelatedMatches>();
    const prepared: Prepared[] = [];
    for (const item of result) {
      request.throwIfAborted();
      const terms = subjectTerms.safeParse(item.hints?.relatedQuery ?? anchor.subject.replace(/^(?:(?:re|fwd?)\s*:\s*)+/i, '').slice(0, 160)).data;
      let related: Decision['related'];
      if (ports.related && terms) {
        let candidates = queries.get(terms);
        if (!candidates) {
          try { candidates = await ports.related(scope.accountId, anchor.id, terms); }
          catch { ports.diagnose('review_related_discovery', 'unavailable'); candidates = { matches: [], incomplete: true }; }
          queries.set(terms, candidates);
        }
        const reviewed = item.reviewedCandidates?.query === terms ? item.reviewedCandidates : undefined;
        const known = new Set([...item.sourceIds, ...source.messages.map(mail => mail.id), ...(reviewed?.ids ?? [])]);
        const matches = candidates.matches.filter(match => !known.has(match.original.id));
        if (matches.length || (candidates.incomplete && !reviewed?.incomplete)) related = { query: terms, matches, incomplete: candidates.incomplete };
      }
      prepared.push({ ...item, ...(related ? { related } : await suggestContext(scope.accountId, item, source.messages)) });
    }
    return prepared;
  }
  async function scoutBatch(scope: Scope, offset: number, round: string, request: AbortSignal, exactEmailId?: string) {
    const key = JSON.stringify(scope);
    const cached = preparedBatch?.scope === key && preparedBatch.offset === offset ? preparedBatch.originals : undefined;
    preparedBatch = undefined;
    let ids: string[];
    try {
      ids = exactEmailId ? [exactEmailId] : await ports.queue(scope, offset);
    } catch {
      ports.diagnose('review_queue', 'unavailable');
      await exclusive(() => {
        const data = store.read();
        if (data.round === round) { data.batch = 'unavailable'; store.save(data); }
      });
      return;
    }
    await exclusive(() => {
      const data = store.read();
      if (data.round !== round) return;
      data.visible = ids;
      data.batch = ids.length ? 'ready' : 'empty';
      for (const id of ids) {
        const original = cached?.get(id);
        if (original) {
          const entry = own(data, scope.accountId, id);
          if (!entry.originals?.length) entry.originals = [original];
        }
      }
      store.save(data);
    });
    // A fixed two-worker batch bounds both provider reads and model calls.
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(ids.length, 2) }, async () => {
      while (index < ids.length && !request.aborted) {
        const id = ids[index++];
        await scout(scope, round, id, request);
      }
    }));
    investigations.clear();
    if (!exactEmailId && ids.length === 5 && !request.aborted) void background(async () => {
      const data = store.read();
      if (data.round !== round) return;
      const nextOffset = offset + ids.length - ids.filter(id => leftFolder(record(data, scope.accountId, id), scope.mailboxId)).length;
      const following = await ports.queue(scope, nextOffset);
      const originals = new Map<string, import('./review-state.ts').Original>();
      for (const id of following) {
        if (request.aborted) return;
        const source = await ports.readOriginal(scope.accountId, id);
        if (source.accountId === scope.accountId && source.emailId === id && source.mailboxIds.includes(scope.mailboxId)) originals.set(id, source.original);
      }
      if (!request.aborted && store.read().round === round) preparedBatch = { scope: key, offset: nextOffset, originals };
    });
  }
  function leftFolder(entry: Source | undefined, mailboxId: string) {
    return ['confirmed', 'skipped'].includes(entry?.archive?.status ?? '') ||
      (entry?.paperwork?.status === 'confirmed' && entry.paperwork.plan.expectedMailboxIds.includes(mailboxId));
  }
  async function scout(scope: Scope, round: string, id: string, request: AbortSignal) {
    const scoutId = randomUUID();
    const admitted = await exclusive(() => {
      const data = store.read();
      if (data.round !== round) return false;
      const entry = own(data, scope.accountId, id);
      if (entry.standing && (entry.standing.status === 'queued' || awaitingEvidence(entry.standing.status))) {
        entry.scout = 'failed'; store.save(data); return false;
      }
      const previous = entry.scout === 'complete';
      entry.scout = 'running';
      entry.scoutId = scoutId;
      entry.mailboxId = scope.mailboxId;
      store.save(data);
      return { previous };
    });
    if (!admitted) return;
    let next: Awaited<ReturnType<typeof prepareFindings>> | null = null;
    let failure = false;
    try {
      const seen = await ports.evidence(scope.accountId, id);
      if (seen.accountId !== scope.accountId || seen.emailId !== id || !seen.mailboxIds.includes(scope.mailboxId) || !seen.messages.some(mail => mail.id === id))
        throw new Error('Missing scoped evidence');
      const proceed = await exclusive(() => {
        const data = store.read();
        const entry = record(data, scope.accountId, id);
        if (entry?.scoutId !== scoutId || data.round !== round) return null;
        const unchanged = (admitted.previous && entry.evidence?.version === seen.version) || seen.messages.some(mail => {
          if (mail.id === id) return false;
          const related = record(data, scope.accountId, mail.id);
          return related?.scout === 'complete' && related.evidence?.version === seen.version;
        });
        for (const { text: _text, ...mail } of seen.messages) {
          const related = own(data, scope.accountId, mail.id);
          reopen(data, scope.accountId, mail.id, seen.version);
          if (related.evidence?.version && related.evidence.version !== seen.version && mail.id !== id) related.scout = 'pending';
          related.originals = [mail];
          related.observedVersion = seen.version;
        }
        const { messages: _messages, ...facts } = seen;
        entry.evidence = facts;
        store.save(data);
        return { unchanged, existing: unchanged ? linked(data, scope.accountId, id) : [] };
      });
      if (proceed?.unchanged) {
        const candidates = proceed.existing.filter(item => !item.related && item.hints?.relatedQuery);
        const fresh = await prepareFindings(scope, seen, candidates, request);
        await exclusive(() => {
          const data = store.read();
          if (data.round !== round || record(data, scope.accountId, id)?.scoutId !== scoutId) return;
          for (const [index, suggestion] of fresh.entries()) {
            const before = candidates[index], item = data.decisions[before.id];
            if (!suggestion.related || !item || item.superseded || item.revision !== before.revision) continue;
            item.revision++;
            item.state = 'open';
            item.related = suggestion.related;
            delete item.suggestedTarget;
            delete item.suggestedCalendar;
          }
          store.save(data);
        });
        next = [];
      } else if (proceed) {
        const key = scope.accountId + ':' + seen.version;
        let investigation = investigations.get(key);
        if (!investigation) {
          investigation = ports.investigate(seen, request);
          investigations.set(key, investigation);
        }
        const result = await investigation;
        next = result && await prepareFindings(scope, seen, validateFindings(result, seen.messages.map(mail => mail.id)), request);
      }
    } catch {
      ports.diagnose('review_scout', request.aborted ? 'interrupted' : 'unavailable');
      failure = true;
      if (!request.aborted) {
        try {
          const snapshot = await ports.readOriginal(scope.accountId, id);
          await exclusive(() => {
            const data = store.read();
            const entry = record(data, scope.accountId, id);
            if (entry?.scoutId !== scoutId || data.round !== round || !snapshot.mailboxIds.includes(scope.mailboxId)) return;
            entry.originals = [snapshot.original];
            entry.individualVersion = snapshot.identity;
            store.save(data);
          });
        } catch {
          ports.diagnose('review_original', 'unavailable');
        }
      }
    }
    await exclusive(async () => {
      const data = store.read();
      const entry = record(data, scope.accountId, id);
      if (entry?.scoutId !== scoutId || entry.scout !== 'running') return;
      const abandoned = data.round !== round || request.aborted;
      entry.scout = abandoned || failure ? 'failed' : next ? 'complete' : 'unavailable';
      if (entry.scout === 'complete' && next) {
        for (const item of next) {
          const duplicate = Object.values(data.decisions).some(prior =>
            prior.accountId === scope.accountId && !prior.superseded &&
            prior.summary === item.summary && prior.action === item.action &&
            JSON.stringify([...prior.sourceIds].sort()) === JSON.stringify([...item.sourceIds].sort()));
          if (!duplicate) addFinding(data, scope.accountId, id, item);
        }
      }
      store.save(data);
      // An empty model response cannot on its own authorize disposition.
      await drain();
    });
  }
  async function sendCapture(data: ReviewData, operationId: string, effect: Capture, item: Decision) {
    try {
      for (const id of item.sourceIds) {
        const expected = effect.versions[scopedKey(id)];
        const source = await (expected.individual ? ports.readOriginal(item.accountId, id) : ports.readSource(item.accountId, id));
        if (source.version === expected.version) continue;
        reopen(data, item.accountId, id, source.version);
        const entry = record(data, item.accountId, id);
        if (entry) {
          if (expected.individual) {
            item.revision++;
            item.state = 'open';
            item.uncertainty = 'The original email changed. Review it again.';
            if (!item.effectId || !awaitingEvidence(data.captures[item.effectId]?.status ?? '')) delete item.effectId;
            entry.individualVersion = source.identity;
          } else entry.observedVersion = source.version;
          entry.scout = 'pending';
        }
        effect.status = 'permanent';
        store.save(data);
        return;
      }
    } catch {
      ports.diagnose('review_capture_evidence', 'retryable');
      effect.status = 'retryable';
      store.save(data);
      return;
    }
    effect.status = 'pending';
    effect.attemptId = effect.attemptId ? randomUUID() : operationId;
    store.save(data);
    await observeCapture(data, operationId, effect, false);
  }
  async function observeCapture(data: ReviewData, operationId: string, effect: Capture, reconcile: boolean) {
    const item = data.decisions[effect.owner.id];
    const current = item?.revision === effect.owner.revision && item.effectId === operationId;
    try {
      effect.status = await ports.capture(effect, effect.attemptId ?? operationId, reconcile);
    } catch {
      ports.diagnose('review_capture', 'uncertain');
      effect.status = 'uncertain';
    }
    if (current && effect.status === 'confirmed') item.state = 'settled';
    if (current && effect.status === 'permanent') item.state = 'open';
    store.save(data);
  }
  async function dispatchCapture(data: ReviewData, operationId: string, effect: Capture) {
    if (awaitingEvidence(effect.status)) {
      await observeCapture(data, operationId, effect, true);
    } else if (effect.status === 'retryable') {
      const item = data.decisions[effect.owner.id];
      if (item?.revision === effect.owner.revision && item.effectId === operationId &&
          !captureBlocked(data, item.accountId, item.sourceIds, item.id))
        await sendCapture(data, operationId, effect, item);
    }
  }
  function dependencies(data: ReviewData, account: string, id: string, entry: Source) {
    if (entry.retainMail || subscriptionOwnsSource(entry) || captureBlocked(data, account, [id]) || entry.scout !== 'complete' || !entry.evidence || !entry.mailboxId ||
      !entry.evidence.mailboxIds.includes(entry.mailboxId)) return;
    const inFlight = Object.values(data.sources[scopedKey(account)] ?? {}).some(source =>
      source.scout === 'running' && source.observedVersion === entry.evidence!.version);
    if (inFlight) return;
    const items = linked(data, account, id);
    if (items.length && items.every(item => item.state === 'settled')) {
      return items.map(({ id, revision }) => ({ id, revision }));
    }
  }
  async function dispatchArchive(data: ReviewData, entry: Source, archive: Archive, reconcile: boolean) {
    if (!reconcile && archive.plan.filing === 'standing' &&
        (subscriptionOwnsSource(entry) || calendarReferenceBlocked(data, archive.plan.accountId, [archive.plan.emailId]))) return;
    if (!reconcile && archive.plan.filing === 'standing' && entry.retainMail) {
      archive.status = 'retained';
      store.save(data);
      return;
    }
    if (!reconcile) {
      archive.status = 'pending';
      store.save(data);
    }
    try {
      archive.status = await ports.archive(archive.plan, archive.operationId, reconcile);
    } catch {
      ports.diagnose('review_archive', 'uncertain');
      archive.status = 'uncertain';
    }
    if (archive.plan.filing === 'paperwork' && archive.status === 'confirmed') {
      if (entry.archive?.status === 'queued') entry.archive.status = 'changed';
      if (entry.mailboxId === archive.plan.expectedMailboxIds[0]) {
        delete entry.mailboxId;
        entry.scout = 'unavailable';
      }
    }
    if (archive.status === 'changed' && archive.plan.filing === 'review') {
      entry.scout = 'pending';
      for (const item of linked(data, archive.plan.accountId, archive.plan.emailId)) {
        item.state = 'open';
        item.revision++;
        item.uncertainty = 'Fastmail evidence changed before archive. Review the source again.';
        if (!item.effectId || !awaitingEvidence(data.captures[item.effectId]?.status ?? '')) delete item.effectId;
      }
    }
    store.save(data);
  }
  async function drain(reconcile = false) {
    const data = store.read();
    let remainingChecks = reconcile ? recoveryLimit : 0;
    function canCheck() {
      if (remainingChecks === 0) return false;
      remainingChecks--;
      return true;
    }
    for (const [operationId, effect] of Object.entries(data.captures)) {
      if (!awaitingEvidence(effect.status) || canCheck()) await dispatchCapture(data, operationId, effect);
    }
    for (const [account, entries] of Object.entries(data.sources)) {
      for (const [key, entry] of Object.entries(entries)) {
        await processSourceArchive(data, fromKey(account), fromKey(key), entry, canCheck);
      }
    }
  }

  async function findRelated(data: ReviewData, input: RelatedSearch) {
    const item = requireDecision(data, input);
    if (captureBlocked(data, item.accountId, item.sourceIds, item.id))
      throw new Error('Resolve pending effects before linking another original.');
    if (!ports.related) throw new Error('Fastmail related mail search is unavailable.');
    const anchor = item.sourceIds.includes(item.parent) ? item.parent : item.sourceIds[0];
    const found = await ports.related(item.accountId, anchor, input.query);
    return { item, anchor, found: { ...found, matches: found.matches.filter(match => !item.sourceIds.includes(match.original.id)) } };
  }

  async function relatedPreview(data: ReviewData, input: RelatedSelection) {
    const { item, anchor, found } = await findRelated(data, input);
    if (new Set(input.emailIds).size !== input.emailIds.length || item.sourceIds.length + input.emailIds.length > 5)
      throw new Error('Choose distinct originals within this five-source decision.');
    const related = await Promise.all(input.emailIds.map(async emailId => {
      const option = found.matches.find(match => match.original.id === emailId);
      if (!option) throw new Error('A related email is no longer in the verified search results.');
      const current = await ports.readOriginal(item.accountId, emailId);
      if (current.accountId !== item.accountId || current.emailId !== emailId || current.original.id !== emailId ||
          current.original.url !== option.original.url || !current.mailboxIds.length)
        throw new Error('The exact related email could not be verified.');
      return current;
    }));
    const originalLinks = originals(data, item.accountId, item.sourceIds);
    if (originalLinks.length !== item.sourceIds.length) throw new Error('An original link is unavailable.');
    const existing = await Promise.all(originalLinks.map(async link => {
      const current = await ports.readOriginal(item.accountId, link.id);
      if (current.accountId !== item.accountId || current.emailId !== link.id || current.original.url !== link.url)
        throw new Error('An exact original could no longer be verified.');
      return current;
    }));
    const sources = [...existing, ...related];
    const proof = createHash('sha256').update(JSON.stringify([
      item.id, item.revision, item.accountId, anchor, input.query, sources,
    ])).digest('hex');
    return { item, anchor, related, sources, originals: sources.map(mail => mail.original), proof };
  }

  async function processSourceArchive(data: ReviewData, accountId: string, id: string, entry: Source, canCheck: () => boolean) {
    if (entry.paperwork && awaitingEvidence(entry.paperwork.status)) {
      if (canCheck()) await dispatchArchive(data, entry, entry.paperwork, true);
      return;
    }
    if (entry.paperwork?.status === 'queued') {
      if (subscriptionOwnsSource(entry) || entry.retainMail || captureBlocked(data, accountId, [id]) || awaitingEvidence(entry.archive?.status ?? '')) {
        entry.paperwork.status = 'changed'; store.save(data);
      } else await dispatchArchive(data, entry, entry.paperwork, false);
      return;
    }
    const standing = entry.standing;
    if (standing?.status === 'queued' && !(entry.archive && awaitingEvidence(entry.archive.status)))
      await dispatchArchive(data, entry, standing, false);
    else if (standing && awaitingEvidence(standing.status) && canCheck())
      await dispatchArchive(data, entry, standing, true);
    if (standing && awaitingEvidence(standing.status)) return;
    const prior = entry.archive;
    if (prior && awaitingEvidence(prior.status)) {
      if (canCheck()) await dispatchArchive(data, entry, prior, true);
      return;
    }
    if (subscriptionOwnsSource(entry) || (prior && ['confirmed', 'skipped', 'permanent', 'retained'].includes(prior.status))) return;
    const refs = dependencies(data, accountId, id, entry);
    if (!refs || !entry.evidence || !entry.mailboxId) {
      if (prior?.status === 'queued') {
        prior.status = 'changed';
        store.save(data);
      }
      return;
    }
    const plan: ArchivePlan = { ...entry.evidence, expectedMailboxIds: [entry.mailboxId], filing: 'review' };
    const archive: Archive = { operationId: randomUUID(), dependency: refs, plan, status: 'queued' };
    if (prior && ['queued', 'retryable'].includes(prior.status) &&
        JSON.stringify([prior.dependency, prior.plan]) === JSON.stringify([refs, plan]))
      archive.operationId = prior.operationId;
    entry.archive = archive;
    store.save(data);
    await dispatchArchive(data, entry, archive, false);
  }

  async function paperPreview(data: ReviewData, emailId: string) {
    const scope = data.selected;
    if (!scope || !data.visible.includes(emailId) || !ports.mailFolders) throw new Error('Choose an original in the current review folder.');
    const entry = record(data, scope.accountId, emailId);
    if (!entry || entry.scout === 'running' || subscriptionOwnsSource(entry) || entry.retainMail || captureBlocked(data, scope.accountId, [emailId]) ||
        [entry.archive, entry.standing, entry.paperwork].some(effect => effect && (awaitingEvidence(effect.status) || effect.status === 'queued')))
      throw new Error('Review existing operations on this original first.');
    const [catalog, read] = await Promise.all([ports.mailFolders(), ports.readOriginal(scope.accountId, emailId)]);
    const inboxPath = catalog.folders.find(folder => folder.inbox)?.path;
    const dest = catalog.folders.filter(folder => isPaperworkFolder(folder.path, inboxPath));
    const from = catalog.folders.find(folder => folder.id === scope.mailboxId);
    if (catalog.accountId !== scope.accountId || read.accountId !== scope.accountId || read.emailId !== emailId || !from ||
        !read.mailboxIds.includes(from.id) || dest.length !== 1 || dest[0].id === from.id)
      throw new Error('The exact source or Paperwork folder is unavailable.');
    const { original, ...source } = read;
    const plan: ArchivePlan = { ...source, expectedMailboxIds: [from.id], destMailboxId: dest[0].id, filing: 'paperwork' };
    const proof = createHash('sha256').update(JSON.stringify([plan, original.url, data.round])).digest('hex');
    return { entry, plan, preview: { original, from: from.path, to: dest[0].path, proof } };
  }
  return {
    view,
    priorAction: (ref: Ref) => exclusive(() => inspectPriorAction(store.read(), ref)),
    withReviewLock: exclusive,
    paperworkPreview: (emailId: string) => exclusive(async () => (await paperPreview(store.read(), emailId)).preview),
    paperwork: (emailId: string, proof: string) => exclusive(async () => {
      const data = store.read();
      const { entry, plan, preview } = await paperPreview(data, emailId);
      if (preview.proof !== proof) throw new Error('Fastmail placement changed. Review it again.');
      const effect: Archive = { operationId: randomUUID(), status: 'queued', dependency: [], plan };
      entry.paperwork = effect;
      store.save(data);
      await dispatchArchive(data, entry, effect, false);
      return view();
    }),
    findRelated: (input: RelatedSearch) => exclusive(async () => (await findRelated(store.read(), input)).found),
    previewRelated: (input: RelatedSelection) => exclusive(async () => {
      const { originals, proof } = await relatedPreview(store.read(), input);
      return { originals, proof };
    }),
    attachRelated: ({ proof, wording, ...input }: RelatedSelection & { proof: string;
      wording?: Pick<Finding, 'summary' | 'action' | 'uncertainty' | 'hints'> }) => exclusive(async () => {
      const data = store.read();
      const preview = await relatedPreview(data, input);
      if (preview.proof !== proof) throw new Error('The verified sources changed. Review them again.');
      const { item, related } = preview;
      const invitation = wording?.hints?.calendar?.invitationSourceId;
      if (invitation && !preview.originals.some(mail => mail.id === invitation)) throw new Error('Choose the exact invitation among the linked originals.');
      for (const mail of related) {
        const entry = own(data, item.accountId, mail.emailId);
        if (!entry.originals?.some(original => original.id === mail.emailId))
          entry.originals = [...(entry.originals ?? []), mail.original];
        entry.individualVersion = mail.identity;
        entry.candidateMailboxIds = mail.mailboxIds;
      }
      item.sourceIds = [...item.sourceIds, ...related.map(mail => mail.emailId)];
      if (item.hints?.kind === 'news' && wording?.hints?.kind === 'news') {
        const candidates = new Set(related.map(mail => mail.emailId));
        // The user explicitly attached these reports under the displayed news wording.
        // A separate commitment or a differently worded news item remains open.
        for (const prior of Object.values(data.decisions)) {
          if (prior.id !== item.id && prior.accountId === item.accountId && !prior.superseded && prior.state === 'open' && !prior.effectId &&
              prior.hints?.kind === 'news' && !captureBlocked(data, prior.accountId, prior.sourceIds, prior.id) &&
              prior.summary.trim().toLowerCase() === wording.summary.trim().toLowerCase() &&
              prior.sourceIds.every(id => candidates.has(id))) prior.superseded = true;
        }
      }
      if (wording) {
        item.summary = wording.summary;
        item.action = wording.action;
        item.uncertainty = wording.uncertainty;
        item.hints = wording.hints;
      }
      if (item.related) item.reviewedCandidates = { query: item.related.query, ids: item.related.matches.map(match => match.original.id), incomplete: item.related.incomplete };
      delete item.related;
      delete item.suggestedTarget;
      delete item.suggestedCalendar;
      Object.assign(item, await suggestContext(item.accountId, item, preview.originals.map(mail => ({ ...mail, text: '' }))));
      item.revision++;
      store.save(data);
      return { revision: item.revision };
    }),
    keepRelated: (ref: Ref) => exclusive(async () => {
      const data = store.read(), item = requireDecision(data, ref);
      if (!item.related) throw new Error('There is no pending related-mail choice.');
      if (captureBlocked(data, item.accountId, item.sourceIds, item.id)) throw new Error('A linked effect is awaiting verification.');
      item.reviewedCandidates = { query: item.related.query, ids: item.related.matches.map(match => match.original.id), incomplete: item.related.incomplete };
      delete item.related;
      Object.assign(item, await suggestContext(item.accountId, item, originals(data, item.accountId, item.sourceIds).map(mail => ({ ...mail, text: '' }))));
      item.revision++;
      store.save(data);
      return { revision: item.revision };
    }),
    async scoutRelated({ proof, ...input }: RelatedSelection & { proof: string }, signal?: AbortSignal) {
      const abort = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
      const preview = await exclusive(async () => {
        const current = await relatedPreview(store.read(), input);
        if (current.proof !== proof) throw new Error('The verified sources changed. Review them again.');
        return current;
      });
      const { item, anchor, originals: selected, sources } = preview;
      const observations = await Promise.all(selected.map(mail => ports.evidence(item.accountId, mail.id)));
      const primary = observations[selected.findIndex(mail => mail.id === anchor)];
      const messages = observations.map((observation, index) => {
        const expected = selected[index];
        const exact = observation.messages.find(mail => mail.id === expected.id && mail.url === expected.url);
        if (observation.accountId !== item.accountId || observation.emailId !== expected.id ||
            observation.identity !== sources[index].identity || !exact)
          throw new Error('The selected source body could not be verified.');
        return exact;
      });
      const results = await ports.investigate({ ...primary, messages }, abort);
      return { findings: results ? validateFindings(results, messages.map(mail => mail.id)) : null };
    },
    async resumeCalendarReferenceArchives(accountId: string, emailIds: string[]) {
      // The calendar/reference settlement is already inside this lane.
      const data = store.read();
      for (const id of emailIds) {
        const entry = record(data, accountId, id);
        if (entry) await processSourceArchive(data, accountId, id, entry, () => false);
      }
    },
    async resumeSubscriptionArchive({ accountId, emailId }: { accountId: string; emailId: string }) {
      // Called only from a subscription settlement already inside this lane.
      const data = store.read();
      const entry = record(data, accountId, emailId);
      if (entry) await processSourceArchive(data, accountId, emailId, entry, () => false);
    },
    discussion(threadId: string) {
      const data = store.read();
      for (const [account, entries] of Object.entries(data.sources)) {
        for (const [id, entry] of Object.entries(entries)) {
          if (entry.thread?.threadId !== threadId) continue;
          return { originals: entry.originals ?? [], scout: entry.scout,
            findings: linked(data, fromKey(account), fromKey(id)).map(({ summary, uncertainty, action }) => ({ summary, uncertainty, action })) };
        }
      }
      return { status: 'unavailable' };
    },
    start: (scope: Scope) => exclusive(() => newBatch(scope, 0)),
    startSource: (input: Ref & { emailId: string; mailboxId: string }) => exclusive(async () => {
      const data = store.read();
      const decision = data.decisions[input.id];
      if (!decision || decision.superseded || decision.revision !== input.revision || !decision.sourceIds.includes(input.emailId))
        throw new Error('Choose an original on the current decision.');
      const valid = await ports.validateFolder?.(decision.accountId, input.mailboxId);
      if (valid !== true) throw new Error('Choose an available Fastmail review folder.');
      const source = await ports.readOriginal(decision.accountId, input.emailId);
      if (source.accountId !== decision.accountId || source.emailId !== input.emailId || !source.mailboxIds.includes(input.mailboxId))
        throw new Error('The original moved. Refresh and choose its current folder.');
      return newBatch({ accountId: decision.accountId, mailboxId: input.mailboxId, order: data.selected?.order ?? 'oldest' },
        0, input.emailId);
    }),
    next: () => exclusive(() => {
      const data = store.read();
      if (!data.selected || data.batch !== 'ready' || data.visible.length !== 5) return view();
      const filed = data.visible.filter(id => leftFolder(record(data, data.selected!.accountId, id), data.selected!.mailboxId)).length;
      return newBatch(data.selected, data.offset + data.visible.length - filed);
    }),
    recheck: () => exclusive(async () => { await drain(true); return view(); }),
    inspectRecovery: (operationId: string) => exclusive(async () => (await inspectRecovery(store.read(), operationId)).display),
    closeRecovery: ({ operationId, evidence }: { operationId: string; evidence: string }) => exclusive(async () => {
      const data = store.read();
      const { item, display } = await inspectRecovery(data, operationId);
      if (display.evidence !== evidence) throw new Error('The provider evidence changed. Inspect this operation again.');
      if (item.kind !== 'capture') {
        item.archive.status = 'retained';
        item.entry.retainMail = true;
        item.archive.resolution = evidence;
      } else {
        const { effect, owner } = item;
        const current = owner.revision === effect.owner.revision && owner.effectId === operationId && !owner.superseded;
        if (display.observed === 'confirmed') {
          effect.status = 'confirmed';
          if (current) owner.state = 'settled';
        } else {
          // Keep the provider state and stop this exact attempt. Any future
          // capture requires a fresh approval. Mail stays outside auto-archive.
          effect.status = 'retained';
          if (owner.effectId === operationId && !owner.superseded) {
            owner.state = current && display.observed === 'action_present' ? 'settled' : 'open';
            owner.revision++;
          }
          for (const key of Object.keys(effect.versions)) own(data, owner.accountId, fromKey(key)).retainMail = true;
        }
        effect.resolution = evidence;
      }
      store.save(data);
      return view();
    }),
    recover: () => exclusive(async () => {
      const data = store.read();
      if (data.batch === 'loading') data.batch = 'unavailable';
      for (const entries of Object.values(data.sources)) for (const entry of Object.values(entries)) {
        if (entry.scout === 'running') entry.scout = 'failed';
      }
      store.save(data);
      await drain(true);
    }),
    untilIdle: async () => { while (workers.size) await Promise.allSettled([...workers]); await lane; },
    async close() { lifetime.abort(); await Promise.allSettled([...workers, lane]); },
    openThread: (emailId: string) => exclusive(async () => {
      const data = store.read();
      if (!data.selected || !(data.visible.includes(emailId) || view().decisions.some(item => item.sourceIds.includes(emailId)))) return { threadId: null };
      const source = own(data, data.selected.accountId, emailId);
      if (source.thread?.threadId) return { threadId: source.thread.threadId };
      const spawn = !source.thread;
      const link = source.thread ??= { requestId: randomUUID() };
      store.save(data);
      try {
        const threadId = await ports.thread(link.requestId, spawn);
        if (threadId) { link.threadId = threadId; store.save(data); }
        return { threadId: threadId ?? null };
      } catch {
        ports.diagnose('review_thread', 'creation_unconfirmed');
        return { threadId: null };
      }
    }),
    record: ({ emailId, findings: items }: Manual) => exclusive(() => {
      const data = store.read();
      if (!data.selected || !data.visible.includes(emailId)) throw new Error('Select this email in the current round.');
      const account = data.selected.accountId;
      if (!originals(data, account, [emailId]).length) throw new Error('The original message link is unavailable.');
      for (const item of validateFindings(items, [emailId])) addFinding(data, account, emailId, item);
      store.save(data);
      return view();
    }),
    approve: ({ id, revision, target, action, correction, project, additionalAction }: Approval) => exclusive(async () => {
      const data = store.read();
      const item = requireDecision(data, { id, revision });
      if (item.related) throw new Error('Review the possible related originals before approving this action.');
      if (captureBlocked(data, item.accountId, item.sourceIds, item.id))
        throw new Error('A linked capture is still awaiting verification. Resolve it before approving another.');
      if (previousCapture(data, item) && !additionalAction) {
        if (!correction) throw new Error('Review the previous action correction or explicitly choose to create another action.');
        const previous = await inspectPriorAction(data, item);
        if (previous?.state === 'verified' && (previous.target.kind !== target.kind || previous.target.source !== target.source || previous.target.id !== target.id ||
            previous.correction.line !== correction.line || previous.correction.version !== correction.version || previous.correction.previous !== correction.previous))
          throw new Error('The previous GTD action changed. Refresh and review the current action.');
      }
      const links = originals(data, item.accountId, item.sourceIds).map(mail => mail.url);
      if (links.length !== item.sourceIds.length) throw new Error('One or more original email links are unavailable.');
      const existing = item.effectId ? data.captures[item.effectId] : undefined;
      if (existing?.status === 'permanent') item.revision++;
      const versions = Object.fromEntries(item.sourceIds.flatMap(sourceId => {
        const source = record(data, item.accountId, sourceId);
        if (source?.individualVersion && source.scout !== 'complete') {
          return [[scopedKey(sourceId), { version: source.individualVersion, individual: true }]];
        }
        return source?.observedVersion ? [[scopedKey(sourceId), { version: source.observedVersion, individual: false }]] : [];
      }));
      if (Object.keys(versions).length !== item.sourceIds.length) throw new Error('Original evidence is incomplete.');
      if (project && !ports.projectDestination) throw new Error('Project creation is unavailable.');
      const destination = project ? await ports.projectDestination!(target, project) : target;
      const projectSetup = project ? { title: project, areaId: target.id } : undefined;
      const signature = JSON.stringify([destination.kind, destination.source, destination.id, action, links, correction, projectSetup]);
      const sameCapture = Object.entries(data.captures).find(([, effect]) =>
        effect.owner.id === item.id && JSON.stringify([effect.target.kind, effect.target.source, effect.target.id, effect.action, effect.links, effect.correction, effect.project]) === signature &&
        effect.status === 'confirmed');
      if (sameCapture) {
        item.state = 'settled';
        item.effectId = sameCapture[0];
        store.save(data);
      } else {
        const operationId = randomUUID();
        const effect: Capture = { owner: { id, revision: item.revision }, target: destination, action, links, versions, status: 'retryable',
          ...(correction ? { correction } : {}), ...(projectSetup ? { project: projectSetup } : {}) };
        item.state = 'approved';
        item.effectId = operationId;
        data.captures[operationId] = effect;
        store.save(data);
        await sendCapture(data, operationId, effect, item);
      }
      await drain();
      return view();
    }),
    dismiss: (ref: Ref) => exclusive(async () => {
      const data = store.read();
      const item = requireDecision(data, ref);
      if (item.related) throw new Error('Review the possible related originals before settling this decision.');
      if (captureBlocked(data, item.accountId, item.sourceIds, item.id))
        throw new Error('A linked capture is still awaiting verification.');
      item.state = 'settled';
      if (item.hints?.kind === 'news') item.acknowledged = true;
      store.save(data);
      await drain();
      return view();
    }),
    split: (ref: Ref & { items: Finding[] }) => exclusive(() => {
      const data = store.read();
      const item = requireDecision(data, ref);
      if (item.related) throw new Error('Resolve the related-original choice before splitting.');
      const proposals = validateFindings(ref.items, item.sourceIds);
      if (item.sourceIds.some(id => !proposals.some(part => part.sourceIds.includes(id))))
        throw new Error('Assign every original to at least one of the resulting decisions.');
      item.superseded = true;
      for (const part of proposals) addFinding(data, item.accountId, item.parent, part);
      store.save(data);
      return view();
    }),
    standing: (input: Standing) => exclusive(async () => {
      const data = store.read();
      for (const entries of Object.values(data.sources)) {
        const entry = entries[scopedKey(input.emailId)];
        const prior = entry?.standing;
        if (prior?.operationId !== input.operationId) continue;
        if (JSON.stringify(prior.paths) !== JSON.stringify(input.paths)) return { status: 'scope_changed' };
        if (awaitingEvidence(prior.status)) await dispatchArchive(data, entry, prior, true);
        else if (prior.status === 'queued') {
          if (subscriptionOwnsSource(entry) || calendarReferenceBlocked(data, prior.plan.accountId, [prior.plan.emailId]))
            return { status: 'review_owned' };
          await dispatchArchive(data, entry, prior, false);
        }
        return { status: prior.status };
      }
      // Bind fresh MCP evidence to the authenticated JMAP account for new claims.
      const observed = await ports.standing(input);
      const existing = record(data, observed.accountId, observed.emailId);
      if (existing?.retainMail || existing?.mailboxId || subscriptionOwnsSource(existing) || linked(data, observed.accountId, observed.emailId).length ||
          (data.selected?.accountId === observed.accountId && data.visible.includes(observed.emailId)))
        return { status: 'review_owned' };
      const entry = own(data, observed.accountId, observed.emailId);
      if (entry.standing) return { status: 'already_claimed' };
      const archive: Archive = { operationId: input.operationId, plan: { ...observed, filing: 'standing' }, dependency: [], paths: input.paths, status: 'queued' };
      entry.standing = archive;
      store.save(data);
      await dispatchArchive(data, entry, archive, false);
      return { status: archive.status };
    }),
  };
}
