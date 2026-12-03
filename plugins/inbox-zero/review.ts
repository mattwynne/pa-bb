import { randomUUID } from 'node:crypto';
import { evidence, finding, type reviewRpc } from './review-contract.ts';
import type { Approval, Archive, ArchiveOutcome, ArchivePlan, Capture, CaptureOutcome, Decision, Finding, MailSource, Scope, Source, ReviewData, ReviewStore, View } from './review-state.ts';
import { z } from 'zod';

type Evidence = z.infer<typeof evidence>;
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
  archive(plan: ArchivePlan, operationId: string, reconcile: boolean): Promise<ArchiveOutcome>;
  standing(input: Standing): Promise<MailSource & { expectedMailboxIds: string[] }>;
  diagnose(stage: string, category: string): void;
};

const findings = z.array(finding).max(8);
const scopedKey = (id: string) => 'mail:' + id;
const fromKey = (key: string) => key.slice(5);

export function reviewService(store: ReviewStore, ports: ReviewPorts) {
  let lane: Promise<unknown> = Promise.resolve();
  const lifetime = new AbortController();
  let batchTask = Promise.resolve();
  let batchLifetime = new AbortController();
  const workers = new Set<Promise<void>>();
  const investigations = new Map<string, Promise<Finding[] | null>>();
  const newBatch = (scope: Scope, offset: number) => {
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
      if (!request.aborted) await scoutBatch(scope, offset, data.round, request);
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
  function view(): View {
    const data = store.read();
    const selected = data.selected;
    if (!selected) return { selected, offset: data.offset, batch: data.batch, mail: [], decisions: [] };
    const account = selected.accountId;
    const sourceOrder = new Map(data.visible.map((id, index) => [id, index]));
    const decisions = Object.values(data.decisions).filter(item => !item.superseded && item.accountId === account &&
      item.sourceIds.some(id => sourceOrder.has(id)));
    const first = (item: Decision) => Math.min(...item.sourceIds.map(id => sourceOrder.get(id) ?? Infinity));
    decisions.sort((left, right) => Number(left.state === 'settled') - Number(right.state === 'settled') || first(left) - first(right));
    return { selected, offset: data.offset, batch: data.batch,
      mail: data.visible.map(emailId => {
        const value = record(data, account, emailId);
        const original = value?.originals?.find(mail => mail.id === emailId);
        return { emailId, scout: value?.scout ?? 'pending', ...(original ? { original } : {}),
          ...(value?.thread?.threadId ? { threadId: value.thread.threadId } : {}),
          ...(value?.archive ? { archive: value.archive.status } : {}) };
      }),
      decisions: decisions.map(({ id, revision, state, summary, uncertainty, action, sourceIds, effectId }) => ({
        id, revision, state, summary, sourceIds,
        ...(uncertainty ? { uncertainty } : {}), ...(action ? { action } : {}),
        originals: originals(data, account, sourceIds),
        ...(effectId && data.captures[effectId] ? { outcome: data.captures[effectId].status } : {}),
      })),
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
  function addFinding(data: ReviewData, accountId: string, parent: string, item: Finding) {
    const id = randomUUID();
    data.decisions[id] = { ...item, id, accountId, parent, revision: 1, state: 'open' };
  }
  function validateFindings(items: Finding[], known: string[]) {
    return findings.parse(items).map(item => {
      if (new Set(item.sourceIds).size !== item.sourceIds.length || item.sourceIds.some(id => !known.includes(id)))
        throw new Error('A finding cites email outside the reviewed evidence.');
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
      // The journal retains the previous approved operation and its outcome.
      delete item.effectId;
    }
  }
  async function scoutBatch(scope: Scope, offset: number, round: string, request: AbortSignal) {
    let ids: string[];
    try {
      ids = await ports.queue(scope, offset);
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
  }
  async function scout(scope: Scope, round: string, id: string, request: AbortSignal) {
    const scoutId = randomUUID();
    const admitted = await exclusive(() => {
      const data = store.read();
      if (data.round !== round) return false;
      const entry = own(data, scope.accountId, id);
      if (entry.standing && ['pending', 'uncertain'].includes(entry.standing.status)) {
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
    let next: Finding[] | null = null;
    let failure = false;
    try {
      const seen = await ports.evidence(scope.accountId, id);
      if (seen.accountId !== scope.accountId || seen.emailId !== id || !seen.mailboxIds.includes(scope.mailboxId) || !seen.messages.some(mail => mail.id === id))
        throw new Error('Missing scoped evidence');
      const proceed = await exclusive(() => {
        const data = store.read();
        const entry = record(data, scope.accountId, id);
        if (entry?.scoutId !== scoutId || data.round !== round) return false;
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
        if (unchanged) entry.scout = 'complete';
        store.save(data);
        return !unchanged;
      });
      if (proceed) {
        const key = scope.accountId + ':' + seen.version;
        let investigation = investigations.get(key);
        if (!investigation) {
          investigation = ports.investigate(seen, request);
          investigations.set(key, investigation);
        }
        const result = await investigation;
        next = result && validateFindings(result, seen.messages.map(mail => mail.id));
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
            delete item.effectId;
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
    if (effect.status === 'pending' || effect.status === 'uncertain') {
      await observeCapture(data, operationId, effect, true);
    } else if (effect.status === 'retryable') {
      const item = data.decisions[effect.owner.id];
      if (item?.revision === effect.owner.revision && item.effectId === operationId)
        await sendCapture(data, operationId, effect, item);
    }
  }
  function dependencies(data: ReviewData, account: string, id: string, entry: Source) {
    if (entry.scout !== 'complete' || !entry.evidence || !entry.mailboxId ||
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
    try {
      archive.status = await ports.archive(archive.plan, archive.operationId, reconcile);
    } catch {
      ports.diagnose('review_archive', 'uncertain');
      archive.status = 'uncertain';
    }
    if (archive.status === 'changed' && archive.plan.filing === 'review') {
      entry.scout = 'pending';
      for (const item of linked(data, archive.plan.accountId, archive.plan.emailId)) {
        item.state = 'open';
        item.revision++;
        item.uncertainty = 'Fastmail evidence changed before archive. Review the source again.';
        delete item.effectId;
      }
    }
    store.save(data);
  }
  async function drain() {
    const data = store.read();
    for (const [operationId, effect] of Object.entries(data.captures)) await dispatchCapture(data, operationId, effect);
    for (const [account, entries] of Object.entries(data.sources)) {
      for (const [key, entry] of Object.entries(entries)) {
        if (entry.standing && ['pending', 'uncertain'].includes(entry.standing.status))
          await dispatchArchive(data, entry, entry.standing, true);
        const prior = entry.archive;
        if (prior && ['pending', 'uncertain'].includes(prior.status)) {
          await dispatchArchive(data, entry, prior, true);
          continue;
        }
        if (prior && ['confirmed', 'skipped', 'permanent'].includes(prior.status)) continue;
        const id = fromKey(key);
        const refs = dependencies(data, fromKey(account), id, entry);
        if (!refs || !entry.evidence || !entry.mailboxId) continue;
        const plan: ArchivePlan = { ...entry.evidence, expectedMailboxIds: [entry.mailboxId], filing: 'review' };
        const archive: Archive = { operationId: randomUUID(), dependency: refs, plan, status: 'pending' };
        // Reusing a retryable intent requires the same revision and filing plan.
        if (prior?.status === 'retryable' && JSON.stringify([prior.dependency, prior.plan]) === JSON.stringify([refs, plan]))
          archive.operationId = prior.operationId;
        entry.archive = archive;
        store.save(data);
        await dispatchArchive(data, entry, archive, false);
      }
    }
  }

  return {
    view,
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
    next: () => exclusive(() => {
      const data = store.read();
      if (!data.selected || data.batch !== 'ready' || data.visible.length !== 5) return view();
      const filed = data.visible.filter(id => ['confirmed', 'skipped'].includes(record(data, data.selected!.accountId, id)?.archive?.status ?? '')).length;
      return newBatch(data.selected, data.offset + data.visible.length - filed);
    }),
    recheck: () => exclusive(async () => { await drain(); return view(); }),
    recover: () => exclusive(async () => {
      const data = store.read();
      if (data.batch === 'loading') data.batch = 'unavailable';
      for (const entries of Object.values(data.sources)) for (const entry of Object.values(entries)) {
        if (entry.scout === 'running') entry.scout = 'failed';
      }
      store.save(data);
      await drain();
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
    approve: ({ id, revision, target, action }: Approval) => exclusive(async () => {
      const data = store.read();
      const item = requireDecision(data, { id, revision });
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
      const signature = JSON.stringify([target.kind, target.source, target.id, action, links]);
      const sameCapture = Object.entries(data.captures).find(([, effect]) =>
        effect.owner.id === item.id && JSON.stringify([effect.target.kind, effect.target.source, effect.target.id, effect.action, effect.links]) === signature &&
        ['pending', 'uncertain', 'confirmed'].includes(effect.status));
      if (sameCapture?.[1].status === 'confirmed') {
        item.state = 'settled';
        item.effectId = sameCapture[0];
        store.save(data);
      } else if (sameCapture) {
        throw new Error('This action has an unresolved write. Check pending results before approving it again.');
      } else {
        const operationId = randomUUID();
        const effect: Capture = { owner: { id, revision: item.revision }, target, action, links, versions, status: 'retryable' };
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
      requireDecision(data, ref).state = 'settled';
      store.save(data);
      await drain();
      return view();
    }),
    split: (ref: Ref & { items: Finding[] }) => exclusive(() => {
      const data = store.read();
      const item = requireDecision(data, ref);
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
        if (['pending', 'uncertain'].includes(prior.status)) await dispatchArchive(data, entry, prior, true);
        return { status: prior.status };
      }
      // Bind fresh MCP evidence to the authenticated JMAP account for new claims.
      const observed = await ports.standing(input);
      const existing = record(data, observed.accountId, observed.emailId);
      if (existing?.mailboxId || linked(data, observed.accountId, observed.emailId).length ||
          (data.selected?.accountId === observed.accountId && data.visible.includes(observed.emailId)))
        return { status: 'review_owned' };
      const entry = own(data, observed.accountId, observed.emailId);
      if (entry.standing) return { status: 'already_claimed' };
      const archive: Archive = { operationId: input.operationId, plan: { ...observed, filing: 'standing' }, dependency: [], paths: input.paths, status: 'pending' };
      entry.standing = archive;
      store.save(data);
      await dispatchArchive(data, entry, archive, false);
      return { status: archive.status };
    }),
  };
}
