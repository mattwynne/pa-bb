import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { destination, decisionRef } from './review-contract.ts';
import type { ReplyCandidate, ReplyDisposition, ReplyEntry, ReplyInput, ReplyPreview, ReplySource, ReplyTrace } from './reply-contract.ts';
import type { Decision, ReviewData, ReviewStore } from './review-state.ts';
import { calendarReferenceBlocked } from './reference-calendar.ts';

type Target = z.infer<typeof destination>;
type Ref = z.infer<typeof decisionRef>;
type Exclusive = <T>(work: () => T | Promise<T>) => Promise<T>;
type NoteStatus = 'todo' | 'in_progress' | 'done';
type NoteSnapshot = { version: string; actions: { line: number; text: string; status: NoteStatus }[] };
type Change = { operation: 'add'; text: string; contexts?: string[] } |
  { operation: 'edit'; line: number; version: string; status?: NoteStatus; text?: string; contexts?: string[] };
type Receipt = 'saved_locally_pending_sync' | 'not_saved' | 'uncertain';
type Intent = {
  id: string; before: string; resulting: string; noteStatus: NoteStatus; action: 'add' | 'edit';
  write: ReplyEntry['effectStatus']; context?: string;
};
type Step = 'capture' | 'progress' | 'done' | 'wait' | 'response';
type SourceRef = { accountId: string; emailId: string };
export type ReplyPorts = {
  source(input: SourceRef): Promise<ReplySource>;
  trace(input: SourceRef & { identity: string; since: string; sentEmailId?: string }): Promise<ReplyTrace>;
  draft(input: SourceRef & { identity: string; body: string }): Promise<{
    confirmedDraftId: string | null; outcome: 'confirmed' | 'not_dispatched' | 'uncertain';
  }>;
  readNote(target: Target): Promise<NoteSnapshot>;
  noteReceipt(target: Target, operationId: string): Promise<{ hash: string; receipt: Receipt | null }>;
  changeNote(target: Target, operationId: string, change: Change): Promise<{ outcome: Receipt | 'unchanged'; reason?: 'changed' | 'invalid_section' | 'missing_action' | 'unavailable' }>;
  contexts(source: string): Promise<string[]>;
  diagnose(stage: string, category: string): void;
};
export type ReplyWork = {
  display: ReplyEntry;
  ref: Ref;
  accountId: string;
  source: ReplySource;
  since: string;
  action: string;
  effects: Partial<Record<Step, Intent>>;
  priorResponses?: Intent[];
  priorEffects?: Intent[];
  draft?: { body: string; id?: string; rfcId?: string };
  draftObserved?: ReplyCandidate;
  waitingText?: string;
  response?: { evidence: ReplyCandidate; classification: ReplyDisposition; correctionId?: string; mailboxIds?: string[] };
};
const stored = (id: string) => 'mail:' + id;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const linkedText = (text: string, label: string, url: string) => text.replace(/[\\`*_{}\[\]<>!~|]/g, '\\$&') + ' [' + label + '](' + url + ')';
const withWaitingContext = (text: string) => text + ' [[Contexts/Waiting For]]';

function distinctCopies(rows: ReplyCandidate[], preferredId?: string) {
  const chosen = new Map<string, ReplyCandidate>();
  for (const row of rows) {
    const prior = chosen.get(row.copyKey);
    if (!prior || (prior.id !== preferredId && (row.id === preferredId || row.id < prior.id))) chosen.set(row.copyKey, row);
  }
  return [...chosen.values()];
}

function safeText(text: string) {
  if (text.length > 2000 || /[\x00-\x1f\x7f]/.test(text)) throw new Error('Choose shorter action wording.');
  return text;
}

export function replyOwnsSource(data: ReviewData, accountId: string, ids: readonly string[]) {
  return Object.values(data.replies ?? {}).some(work => work.accountId === accountId &&
    ids.includes(work.source.id) && work.effects.capture?.write !== 'verified');
}

export function replyService(store: ReviewStore, lock: Exclusive, ports: ReplyPorts,
  afterCapture: (accountId: string, ids: string[]) => Promise<void>) {
  let nextTracked = 0;
  const get = (data: ReviewData, id: string) => {
    const work = data.replies?.[id];
    if (!work) throw new Error('Choose an existing reply.');
    return work;
  };
  const sourceRef = (work: ReplyWork) => ({ accountId: work.accountId, emailId: work.source.id, identity: work.source.identity });
  function display(work: ReplyWork, data: ReviewData = store.read()) {
    const reply = work.display;
    const suggested = reply.confirmedTime;
    const decision = suggested?.decisionId ? data.decisions[suggested.decisionId] : undefined;
    return suggested && decision && !decision.superseded ? { ...reply, confirmedTime: { ...suggested, revision: decision.revision } } : reply;
  }
  function list(offset = 0) {
    const data = store.read();
    const recent = Object.values(data.replies ?? {}).reverse();
    const finished = (work: ReplyWork) => work.display.actionStatus === 'done';
    const rows = [...recent.filter(work => !finished(work)), ...recent.filter(finished)];
    return { entries: rows.slice(offset, offset + 25).map(work => display(work, data)), nextOffset: rows.length > offset + 25 ? offset + 25 : null };
  }
  function getDecision(data: ReviewData, input: ReplyInput): Decision {
    const decision = data.decisions[input.id];
    if (!decision || decision.related || decision.superseded || decision.revision !== input.revision || decision.state !== 'open' ||
        !decision.sourceIds.includes(input.emailId) || calendarReferenceBlocked(data, decision.accountId, decision.sourceIds) || replyOwnsSource(data, decision.accountId, decision.sourceIds) ||
        Object.values(data.captures).some(effect => ['pending', 'uncertain'].includes(effect.status) &&
          data.decisions[effect.owner.id]?.accountId === decision.accountId && decision.sourceIds.some(id => Object.hasOwn(effect.versions, stored(id)))))
      throw new Error('Choose a current reply decision with verified originals and no unresolved capture.');
    return decision;
  }
  async function prepare(data: ReviewData, input: ReplyInput) {
    const decision = getDecision(data, input);
    const source = await ports.source({ accountId: decision.accountId, emailId: input.emailId });
    const found = data.sources[stored(decision.accountId)]?.[stored(input.emailId)]?.originals?.find(mail => mail.id === input.emailId);
    if (!found || source.id !== found.id || source.url !== found.url) throw new Error('The exact incoming Fastmail message could not be verified.');
    if (input.directReplySettles && !input.waitFor) throw new Error('The reply rule needs a Waiting For action.');
    if (input.waitFor && !(await ports.contexts(input.target.source)).includes('Waiting For'))
      throw new Error('Configure the Waiting For context in the selected GTD source or capture the reply alone.');
    const note = await ports.readNote(input.target);
    const before = [decision.id, decision.revision, decision.accountId, source, input.target, input.label, input.waitFor, input.directReplySettles, note.version];
    const preview: ReplyPreview = { proof: digest(before), original: found, recipient: source.correspondent, target: input.target,
      label: input.label, ...(input.waitFor ? { waitFor: input.waitFor } : {}),
      ...(input.directReplySettles ? { directReplySettles: true as const } : {}) };
    return { decision, source, preview, before: { ...note, target: input.target } };
  }
  function plan(work: ReplyWork, phase: Step, action: Intent['action'], before: string, resulting: string, status: NoteStatus, context?: string) {
    const expect = safeText(resulting);
    const effect: Intent = { id: randomUUID(), action, before, resulting: expect, noteStatus: status,
      write: 'queued', ...(context ? { context } : {}) };
    work.effects[phase] = effect;
    return effect;
  }
  const matching = (note: NoteSnapshot, text: string) => note.actions.filter(item => item.text === text);
  async function inspect(work: ReplyWork, effect: Intent) {
    const target = work.display.preview.target;
    const receipt = await ports.noteReceipt(target, effect.id);
    const current = await ports.readNote(target);
    const found = matching(current, effect.resulting);
    if (receipt.hash === current.version && receipt.receipt === 'saved_locally_pending_sync' &&
        found.length === 1 && found[0].status === effect.noteStatus) effect.write = 'verified';
    else if (receipt.receipt === 'not_saved' && receipt.hash === current.version) effect.write = 'retryable';
    else effect.write = 'uncertain';
  }
  async function run(data: ReviewData, work: ReplyWork, effect: Intent) {
    if (effect.write === 'verified' || effect.write === 'refused' || effect.write === 'retryable') return effect.write;
    const target = work.display.preview.target;
    try {
      if (effect.write === 'pending' || effect.write === 'uncertain') {
        await inspect(work, effect);
        return effect.write;
      }
      const note = await ports.readNote(target);
      const found = matching(note, effect.resulting);
      const prior = matching(note, effect.before);
      if (found.length === 1 && found[0].status === effect.noteStatus) { effect.write = 'verified'; return effect.write; }
      if ((effect.action === 'add' && found.length) || (effect.action === 'edit' && prior.length !== 1)) {
        effect.write = 'refused'; return effect.write;
      }
      const change: Change = effect.action === 'add'
        ? { operation: 'add', text: effect.resulting, ...(effect.context ? { contexts: [effect.context] } : {}) }
        : { operation: 'edit', line: prior[0].line, version: note.version, status: effect.noteStatus,
          ...(effect.before !== effect.resulting ? { text: effect.resulting } : {}), ...(effect.context ? { contexts: [effect.context] } : {}) };
      effect.write = 'pending';
      store.save(data);
      const response = await ports.changeNote(target, effect.id, change);
      if (response.outcome === 'not_saved') effect.write = response.reason === 'changed' ? 'retryable' : 'refused';
      else await inspect(work, effect);
    } catch {
      ports.diagnose('reply_gtd_effect', 'uncertain');
      if (effect.write === 'pending') effect.write = 'uncertain';
    } finally { store.save(data); }
    return effect.write;
  }

  async function capture(data: ReviewData, work: ReplyWork) {
    const effect = work.effects.capture!;
    if (effect.write === 'queued') {
      const owner = data.decisions[work.ref.id];
      if (!owner || owner.superseded || owner.revision !== work.ref.revision || !equalSource(work, await ports.source(sourceRef(work)))) {
        effect.write = 'refused'; work.display.effectStatus = 'refused'; store.save(data); return;
      }
    }
    const previous = work.display.actionStatus;
    const result = await run(data, work, effect);
    work.display.effectStatus = result;
    if (result !== 'verified' || previous) { store.save(data); return; }
    work.display.actionStatus = 'todo';
    const decision = data.decisions[work.ref.id];
    const ids = decision?.sourceIds ?? [work.source.id];
    if (decision && !decision.superseded && decision.revision === work.ref.revision) decision.state = 'settled';
    store.save(data);
    await afterCapture(work.accountId, ids);
  }
  const equalSource = (work: ReplyWork, current: ReplySource) => current.id === work.source.id && current.identity === work.source.identity &&
    current.rfcId === work.source.rfcId && current.correspondent === work.source.correspondent && current.url === work.source.url;

  async function progress(data: ReviewData, work: ReplyWork) {
    if (!work.display.started || !work.display.actionStatus || work.display.actionStatus === 'done') return;
    if (work.display.actionStatus === 'todo') {
      const intent = work.effects.progress ?? plan(work, 'progress', 'edit', work.action, work.action, 'in_progress');
      const result = await run(data, work, intent);
      work.display.effectStatus = result;
      if (result === 'verified') work.display.actionStatus = 'in_progress';
      store.save(data);
    }
    if (work.display.actionStatus !== 'in_progress' || work.display.draftStatus !== 'queued' || !work.draft) return;
    work.display.draftStatus = 'pending';
    store.save(data);
    try {
      const outcome = await ports.draft({ ...sourceRef(work), body: work.draft.body });
      if (outcome.outcome === 'confirmed' && outcome.confirmedDraftId) work.draft.id = outcome.confirmedDraftId;
      work.display.draftStatus = outcome.outcome === 'not_dispatched' ? 'manual' : 'uncertain';
    } catch {
      ports.diagnose('reply_draft', 'uncertain');
      work.display.draftStatus = 'uncertain';
    }
    store.save(data);
  }

  function sentAvailable(data: ReviewData, work: ReplyWork, message: ReplyCandidate) {
    return !Object.values(data.replies ?? {}).some(other => other !== work && other.accountId === work.accountId &&
      (other.display.sent?.copyKey === message.copyKey || other.display.sent?.id === message.id));
  }

  async function trackSent(data: ReviewData, work: ReplyWork, messages: ReplyTrace) {
    if (!work.display.actionStatus) return;
    if (!messages.incomplete && !work.display.sent) {
      const unresolvedDraft = !work.draft || ['pending', 'uncertain'].includes(work.display.draftStatus ?? '');
      const matchingDraft = work.draft?.id ? messages.drafts.find(item => item.id === work.draft?.id)
        : work.draftObserved ? messages.drafts.find(item => item.copyKey === work.draftObserved?.copyKey)
          : messages.drafts.length === 1 && messages.sent.length === 0 && unresolvedDraft ? messages.drafts[0] : undefined;
      if (matchingDraft) {
        work.display.started = true;
        work.draftObserved = matchingDraft;
        work.display.draft = matchingDraft;
        work.display.draftStatus = 'ready';
        if (work.draft) work.draft.rfcId = matchingDraft.rfcId;
      }
      const known = work.draft?.rfcId ?? work.draftObserved?.rfcId;
      const sent = (known ? messages.sent.filter(item => item.rfcId === known) : messages.sent)
        .filter(item => sentAvailable(data, work, item));
      if (sent.length === 1 && (unresolvedDraft || Boolean(known))) {
        work.display.started = true;
        work.display.sent = sent[0];
        delete work.display.draft;
        delete work.display.draftStatus;
      }
    }
    if (!work.display.sent) {
      store.save(data);
      if (work.display.started) await progress(data, work);
      return;
    }
    const done = work.effects.done ?? plan(work, 'done', 'edit', work.action, work.action, 'done');
    const status = await run(data, work, done);
    work.display.effectStatus = status;
    if (status !== 'verified') { store.save(data); return; }
    work.display.actionStatus = 'done';
    const ask = work.display.preview.waitFor;
    if (ask && !work.display.waitingStatus) {
      work.waitingText = withWaitingContext(linkedText(ask, 'Sent reply', work.display.sent.url));
      work.display.waitingStatus = 'pending';
    }
    if (work.waitingText && ['pending', 'uncertain'].includes(work.display.waitingStatus ?? '') && !work.response) {
      const wait = work.effects.wait ?? plan(work, 'wait', 'add', '', work.waitingText, 'todo', 'Waiting For');
      const result = await run(data, work, wait);
      work.display.effectStatus = result;
      work.display.waitingStatus = result === 'verified' ? 'open' : 'uncertain';
    }
    store.save(data);
  }

  async function fileResponse(data: ReviewData, work: ReplyWork) {
    const response = work.response;
    const current = work.effects.response;
    if (!response || !current) return;
    const result = await run(data, work, current);
    work.display.effectStatus = result;
    if (result !== 'verified') { work.display.waitingStatus = 'uncertain'; store.save(data); return; }
    const { classification, evidence } = response;
    work.waitingText = current.resulting;
    if (classification.kind === 'promise') {
      work.display.promise = { date: classification.due, summary: classification.summary, email: evidence };
      work.display.waitingStatus = 'promise';
    } else {
      work.display.waitingStatus = 'fulfilled';
      delete work.display.promise;
      if (classification.kind === 'confirmed_time') {
        work.display.confirmedTime = { time: classification.time, summary: classification.summary, email: evidence };
        if (!response.correctionId) {
          try {
            const original = await ports.source({ accountId: work.accountId, emailId: evidence.id });
            if (original.url === evidence.url && original.id === evidence.id && original.rfcId === evidence.rfcId) {
              const id = response.correctionId = randomUUID();
              const owner = (data.sources[stored(work.accountId)] ??= {});
              const entry = (owner[stored(evidence.id)] ??= { scout: 'pending' });
              if (!entry.originals?.some(mail => mail.id === evidence.id))
                entry.originals = [...(entry.originals ?? []), evidence];
              entry.individualVersion = original.identity;
              entry.candidateMailboxIds = original.mailboxIds;
              response.mailboxIds = original.mailboxIds;
              data.decisions[id] = { id, accountId: work.accountId, parent: evidence.id, revision: 1, state: 'open', sourceIds: [evidence.id],
                summary: classification.summary, uncertainty: 'Review the confirmed time ' + classification.time.replace('T', ' ') + ' in the calendar.' };
            }
          } catch { ports.diagnose('reply_calendar_suggestion', 'source_unavailable'); }
        }
        if (response.correctionId) {
          work.display.confirmedTime.decisionId = response.correctionId;
          work.display.confirmedTime.mailboxIds = response.mailboxIds;
        }
      }
    }
    store.save(data);
  }

  async function observe(work: ReplyWork, selectedId?: string) {
    const read = await ports.trace({ ...sourceRef(work), since: work.since, ...(selectedId ? { sentEmailId: selectedId } : {}) });
    return { ...read, drafts: distinctCopies(read.drafts, work.draft?.id), sent: distinctCopies(read.sent, selectedId), responses: distinctCopies(read.responses) };
  }
  async function check(data: ReviewData, work: ReplyWork) {
    await capture(data, work);
    await progress(data, work);
    if (work.effects.capture?.write !== 'verified') return display(work);
    const observed = work.display.sent;
    let messages = await observe(work, observed?.id);
    const survivingCopy = observed && messages.sent.find(item => item.copyKey === observed.copyKey);
    if (survivingCopy && survivingCopy.id !== observed.id) messages = await observe(work, survivingCopy.id);
    work.display.messages = { ...messages, sent: messages.sent.filter(item => sentAvailable(data, work, item)) };
    await trackSent(data, work, messages);
    if (!observed && work.display.sent && messages.sent.length > 1) {
      messages = await observe(work, work.display.sent.id);
      work.display.messages = messages;
    }
    if (work.display.sent && work.display.preview.directReplySettles && work.waitingText && !work.response &&
        work.display.waitingStatus === 'open' && !messages.incomplete && messages.responses.length === 1) {
      const incoming = messages.responses[0];
      work.response = { evidence: incoming, classification: { kind: 'fulfilled', summary: 'A verified direct reply arrived.' } };
      plan(work, 'response', 'edit', work.waitingText, work.waitingText, 'done', 'Waiting For');
      store.save(data);
    }
    if (work.effects.response && (work.effects.response.write !== 'verified' ||
        (work.response?.classification.kind === 'confirmed_time' && !work.response.correctionId))) await fileResponse(data, work);
    else store.save(data);
    return display(work);
  }

  return {
    list,
    preview: (input: ReplyInput) => lock(async () => (await prepare(store.read(), input)).preview),
    approve: ({ proof, ...input }: ReplyInput & { proof: string }) => lock(async () => {
      const data = store.read();
      const { preview, decision, source } = await prepare(data, input);
      if (proof !== preview.proof) throw new Error('The approved source or destination changed.');
      const id = randomUUID();
      const work: ReplyWork = {
        ref: { id: decision.id, revision: decision.revision }, accountId: decision.accountId, source,
        since: source.receivedAt, action: linkedText(input.label, 'Incoming email', source.url),
        display: { operationId: id, preview, started: false, actionStatus: null },
        effects: {},
      };
      (data.replies ??= {})[id] = work;
      plan(work, 'capture', 'add', '', work.action, 'todo');
      decision.state = 'approved';
      store.save(data);
      await capture(data, work);
      return display(work);
    }),
    start: (operationId: string, body?: string) => lock(async () => {
      const data = store.read();
      const work = get(data, operationId);
      if (!work.display.actionStatus || work.display.actionStatus === 'done' || work.display.sent)
        throw new Error('Choose an unsent captured reply.');
      if (body) {
        if (work.draft || work.draftObserved) throw new Error('Inspect the existing draft before preparing another.');
        work.draft = { body };
        work.display.draftStatus = 'queued';
      }
      work.display.started = true;
      store.save(data);
      return check(data, work);
    }),
    check: (id: string) => lock(async () => { const data = store.read(); return check(data, get(data, id)); }),
    retry: (id: string) => lock(async () => {
      const data = store.read(), work = get(data, id);
      const previous = (Object.entries(work.effects) as [Step, Intent][]).filter(([, effect]) => effect.write === 'retryable');
      if (previous.length !== 1) throw new Error('Choose a reply with one confirmed unapplied change.');
      const [stage, effect] = previous[0];
      (work.priorEffects ??= []).push(effect);
      work.effects[stage] = { ...effect, id: randomUUID(), write: 'queued' };
      store.save(data);
      return check(data, work);
    }),
    selectSent: (id: string, emailId: string, copyKey?: string) => lock(async () => {
      const data = store.read(), work = get(data, id);
      if (!work.display.actionStatus || work.display.sent) throw new Error('Choose an unsent captured reply.');
      const messages = await observe(work, emailId);
      const current = messages.sent.find(item => item.id === emailId && (!copyKey || item.copyKey === copyKey));
      if (!current || !sentAvailable(data, work, current))
        throw new Error('The exact sent reply is unavailable or already linked to another action.');
      work.display.started = true; work.display.sent = current; work.display.messages = messages;
      delete work.display.draft;
      delete work.display.draftStatus;
      store.save(data);
      await trackSent(data, work, messages);
      return display(work);
    }),
    classify: (id: string, emailId: string, classification: ReplyDisposition, copyKey?: string) => lock(async () => {
      const data = store.read(), work = get(data, id);
      if (!work.display.sent || !work.waitingText || !['open', 'promise'].includes(work.display.waitingStatus ?? ''))
        throw new Error('Choose an open Waiting For item.');
      let messages = await observe(work, work.display.sent.id);
      const survivingCopy = messages.sent.find(item => item.copyKey === work.display.sent?.copyKey);
      if (survivingCopy && survivingCopy.id !== work.display.sent.id) messages = await observe(work, survivingCopy.id);
      const evidence = messages.responses.find(item => item.id === emailId && (!copyKey || item.copyKey === copyKey));
      if (!evidence) throw new Error('The exact response is unavailable from Fastmail.');
      if (work.response?.evidence.id === emailId && digest(work.response.classification) === digest(classification))
        return display(work);
      work.display.messages = messages;
      if (work.effects.response) (work.priorResponses ??= []).push(work.effects.response);
      const previous = work.waitingText;
      const next = classification.kind === 'promise' ? withWaitingContext(linkedText(
        (work.display.preview.waitFor ?? '') + ' · Promised by ' + classification.due + ' · ' + classification.summary,
        'Response', evidence.url)) : previous;
      plan(work, 'response', 'edit', previous, next, classification.kind === 'promise' ? 'todo' : 'done', 'Waiting For');
      work.response = { evidence, classification };
      store.save(data);
      await fileResponse(data, work);
      return display(work);
    }),
    async checkTracked() {
      const pending = Object.values(store.read().replies ?? {}).filter(work => work.effects.capture?.write === 'verified' &&
        (work.display.actionStatus !== 'done' || (work.display.preview.waitFor && work.display.waitingStatus !== 'fulfilled') ||
          (work.response?.classification.kind === 'confirmed_time' && !work.response.correctionId)));
      if (!pending.length) return;
      const start = nextTracked % pending.length;
      const batch = [...pending.slice(start), ...pending.slice(0, start)].slice(0, 5);
      nextTracked = (start + batch.length) % pending.length;
      for (const work of batch) {
        try {
          await lock(async () => { const data = store.read(); await check(data, get(data, work.display.operationId)); });
        } catch { ports.diagnose('reply_observation', 'unavailable'); }
      }
    },
  };
}
