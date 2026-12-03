import { providerPath, vaultScope } from './vaults.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { CalendarEvent, CalendarPreview, CalendarPreviewInput, CalendarReferenceEntry, CalendarSearch, NoteTarget } from './reference-calendar-contract.ts';
import type { ReviewData, ReviewStore, Source } from './review-state.ts';
import type { ReviewPorts } from './review.ts';
import type { decisionRef } from './review-contract.ts';

type Ref = z.infer<typeof decisionRef>;
type Window = CalendarSearch['window'];
type Exclusive = <T>(work: () => T | Promise<T>) => Promise<T>;
type CalendarAnchor = { accountId: string; emailId: string };
type NoteRead = { hash: string; text: string };
type Receipt = 'saved_locally_pending_sync' | 'not_saved' | 'uncertain';
export type CalendarReferencePorts = Pick<ReviewPorts, 'readOriginal' | 'readSource' | 'diagnose'> & {
  find(input: CalendarAnchor & { query: string; window: Window }): Promise<{ invitationUrl: string; events: CalendarEvent[]; incomplete: boolean }>;
  event(input: CalendarAnchor & { query: string; eventId: string; calendarId: string; windows: Window[] }): Promise<{
    invitationUrl: string; event: CalendarEvent | null; incomplete: boolean;
  }>;
  readNote(target: NoteTarget): Promise<NoteRead>;
  writeNote(input: NoteTarget & { expectedHash: string; operationId: string; text: string }): Promise<{ outcome: Receipt; operationId: string; reason?: 'changed' | 'invalid_section' }>;
  noteReceipt(target: NoteTarget, operationId: string): Promise<{ hash: string; receipt: Receipt | null }>;
};
export type CalendarReferenceGroup = {
  state: CalendarReferenceEntry;
  reopenedRevision?: number;
  accountId: string;
  query: string;
  windows: Window[];
  sourceProofs: { emailId: string; identity: string; version?: string }[];
  reference: { target: NoteTarget; expectedHash: string; text: string; expectedLine: string };
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mailKey = (value: string) => 'mail:' + value;
const iso = (ms: number) => new Date(ms).toISOString();
const sameRef = (left: Ref, right: Ref) => left.id === right.id && left.revision === right.revision;
const normalize = (value: string) => value.length === 16 ? value + ':00' : value;

export function calendarReferenceBlocked(data: ReviewData, accountId: string, sources: readonly string[]) {
  return Object.values(data.calendarReferences ?? {}).some(group => group.accountId === accountId && !group.state.closed &&
    !(group.state.calendarStatus === 'verified' && group.state.referenceStatus === 'verified' &&
      !group.state.sourceChanged && !group.state.referenceDrift) &&
    group.sourceProofs.some(source => sources.includes(source.emailId)));
}

function wallTime(value: string, timeZone: string) {
  const local = normalize(value);
  if (local.length !== 19 || !Number.isFinite(Date.parse(local + 'Z'))) throw new Error('Choose a timed calendar occurrence.');
  const utc = Date.parse(local + 'Z');
  if (timeZone === 'America/Vancouver' && value >= '2026-03-08T03:00') {
    return utc + 7 * 3600000;
  }
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  // Check the offsets on each side of the wall time. Reject holes and folds.
  const instants = new Set<number>();
  for (const sample of [utc - 86400000, utc, utc + 86400000]) {
    const offset = Date.parse(formatter.format(sample).replace(' ', 'T') + 'Z') - sample;
    const candidate = utc - offset;
    if (formatter.format(candidate).replace(' ', 'T') === local) instants.add(candidate);
  }
  if (instants.size !== 1) throw new Error('The calendar time is ambiguous in its timezone.');
  return [...instants][0];
}

function eventWindows(window: Window, proposedStart: string, zone: string): Window[] {
  const when = wallTime(proposedStart, zone);
  if (when >= Date.parse(window.after) && when < Date.parse(window.before)) return [window];
  const day = 86400000;
  return [window, { after: iso(when - 3 * day), before: iso(when + 3 * day) }];
}

export function referenceCalendarService(store: ReviewStore, lock: Exclusive, ports: CalendarReferencePorts,
  afterReview: (accountId: string, ids: string[]) => Promise<void>) {
  const list = (offset = 0) => {
    const recent = Object.values(store.read().calendarReferences ?? {}).reverse().map(group => group.state);
    const pending = (state: CalendarReferenceEntry) =>
      !state.closed && (state.referenceStatus !== 'verified' || state.calendarStatus !== 'verified' || state.sourceChanged || state.referenceDrift);
    const sorted = [...recent.filter(pending), ...recent.filter(state => !pending(state))];
    return { entries: sorted.slice(offset, offset + 25), nextOffset: offset + 25 < sorted.length ? offset + 25 : null };
  };
  const source = (data: ReviewData, account: string, id: string): Source | undefined =>
    data.sources[mailKey(account)]?.[mailKey(id)];

  function draft(data: ReviewData, input: CalendarSearch) {
    const decision = data.decisions[input.id];
    if (!decision || decision.superseded || decision.state !== 'open' || decision.revision !== input.revision ||
        !decision.sourceIds.includes(input.emailId) || calendarReferenceBlocked(data, decision.accountId, decision.sourceIds) ||
        Object.values(data.captures).some(capture => ['pending', 'uncertain'].includes(capture.status) &&
          data.decisions[capture.owner.id]?.accountId === decision.accountId &&
          decision.sourceIds.some(id => Object.hasOwn(capture.versions, mailKey(id))))) {
      throw new Error('Open the current decision and resolve any pending writes first.');
    }
    const links = decision.sourceIds.map(id => source(data, decision.accountId, id)?.originals?.find(mail => mail.id === id));
    if (links.some(link => !link)) throw new Error('Verify the original links first.');
    return { decision, links: links.filter(link => link !== undefined),
      anchor: { accountId: decision.accountId, emailId: input.emailId } };
  }

  async function prepare(data: ReviewData, input: CalendarPreviewInput) {
    if (data.decisions[input.id]?.related) throw new Error('Review the possible related originals before approving these changes.');
    const { decision, links, anchor } = draft(data, input);
    const { event: current, invitationUrl } = await ports.event({ ...anchor, query: input.query,
      eventId: input.eventId, calendarId: input.calendarId, windows: [input.window] });
    if (!current || current.eventId !== input.eventId || current.calendarId !== input.calendarId ||
        invitationUrl !== links.find(link => link.id === input.emailId)?.url) throw new Error('Fastmail could not verify the selected event and invitation.');
    const proposedStart = normalize(input.proposedStart);
    wallTime(current.start, current.timeZone);
    if (wallTime(current.start, current.timeZone) === wallTime(proposedStart, current.timeZone))
      throw new Error('Choose a time different from the event’s current start.');
    const { text, oldText, path, heading } = input.note;
    const { vaultId, root } = vaultScope(input.note.vaultId);
    const target = { vaultId, path: providerPath(root, path), heading };
    const note = await ports.readNote(target);
    const linksMarkdown = links.map((link, index) => '[Email ' + (index + 1) + '](' + link.url + ')').join(' ');
    const line = text + ' ' + linksMarkdown;
    let nextText = note.text + (note.text && !note.text.endsWith('\n') ? '\n' : '') + line + '\n';
    if (oldText) {
      const position = note.text.indexOf(oldText);
      if (position < 0 || note.text.indexOf(oldText, position + oldText.length) !== -1)
        throw new Error('Select text that appears exactly once in the reference section.');
      nextText = note.text.slice(0, position) + line + note.text.slice(position + oldText.length);
    }
    if (note.text.includes(line)) throw new Error('The proposed linked text is already in the reference section.');
    const sourceProofs = await Promise.all(links.map(async link => {
      const before = source(data, decision.accountId, link.id);
      const current = before?.scout === 'complete'
        ? await ports.readSource(decision.accountId, link.id) : await ports.readOriginal(decision.accountId, link.id);
      if (current.accountId !== decision.accountId || current.emailId !== link.id ||
          (before?.scout === 'complete' && (current.version !== before.observedVersion || current.identity !== before.evidence?.identity)))
        throw new Error('The source email changed. Review it again.');
      return { emailId: link.id, identity: current.identity, ...(before?.scout === 'complete' ? { version: current.version } : {}) };
    }));
    const ref = { id: decision.id, revision: decision.revision };
    const reference = { target, expectedHash: note.hash, text: nextText, expectedLine: line };
    const preview: CalendarPreview = { ref, invitation: links.find(link => link.id === input.emailId)!, event: current, proposedStart,
      note: { ...target, text, ...(oldText ? { oldText } : {}), sourceLinks: links },
      token: digest([ref, current, proposedStart, reference, sourceProofs, input.query, input.window]),
    };
    return { preview, reference, sourceProofs, accountId: decision.accountId, query: input.query,
      windows: eventWindows(input.window, proposedStart, current.timeZone) };
  }

  async function sourceEvidenceCurrent(group: CalendarReferenceGroup) {
    for (const proof of group.sourceProofs) {
      const current = proof.version ? await ports.readSource(group.accountId, proof.emailId)
        : await ports.readOriginal(group.accountId, proof.emailId);
      if (current.accountId !== group.accountId || current.emailId !== proof.emailId || current.identity !== proof.identity ||
          (proof.version && current.version !== proof.version)) return false;
    }
    return true;
  }

  async function inspectNote(group: CalendarReferenceGroup) {
    const { state, reference } = group;
    const receipt = await ports.noteReceipt(reference.target, state.operationId);
    const note = await ports.readNote(reference.target);
    if (receipt.hash === note.hash && receipt.receipt === 'saved_locally_pending_sync' && note.text.includes(reference.expectedLine))
      state.referenceStatus = 'verified';
    else if (receipt.hash === note.hash && receipt.receipt === 'not_saved' && !note.text.includes(reference.expectedLine))
      state.referenceStatus = 'changed';
    else state.referenceStatus = 'uncertain';
    return { hash: note.hash, receipt: receipt.receipt };
  }

  async function inspectCalendar(group: CalendarReferenceGroup) {
    const { state } = group;
    const current = await ports.event({ accountId: group.accountId, emailId: state.preview.invitation.id,
      query: group.query, windows: group.windows, eventId: state.preview.event.eventId, calendarId: state.preview.event.calendarId });
    if (!current.event || current.invitationUrl !== state.preview.invitation.url ||
        current.event.eventId !== state.preview.event.eventId || current.event.calendarId !== state.preview.event.calendarId) {
      delete state.observed;
      state.calendarStatus = 'unavailable';
      return;
    }
    const before = state.preview.event;
    const observed = state.observed = current.event;
    const sameFields = observed.timeZone === before.timeZone && observed.duration === before.duration;
    state.calendarStatus = sameFields && normalize(observed.start) === state.preview.proposedStart ? 'verified'
      : sameFields && normalize(observed.start) === normalize(before.start) ? 'unchanged' : 'different';
  }

  async function writeReference(data: ReviewData, group: CalendarReferenceGroup) {
    const { state, reference } = group;
    const decision = data.decisions[state.preview.ref.id];
    try {
      if (!decision || decision.superseded || !sameRef(decision, state.preview.ref) || !await sourceEvidenceCurrent(group)) {
        state.referenceStatus = 'changed';
        return;
      }
      await inspectCalendar(group);
      if (state.calendarStatus !== 'unchanged' && state.calendarStatus !== 'verified') {
        state.referenceStatus = 'changed';
        return;
      }
      state.referenceStatus = 'pending';
      store.save(data);
      const receipt = await ports.writeNote({ ...reference.target, expectedHash: reference.expectedHash,
        operationId: state.operationId, text: reference.text });
      if (receipt.operationId !== state.operationId) throw new Error('Mismatched reference receipt.');
      if (receipt.outcome === 'not_saved') state.referenceStatus = receipt.reason === 'invalid_section' ? 'permanent' : 'changed';
      else await inspectNote(group);
    } catch {
      ports.diagnose('calendar_reference_write', 'uncertain');
      state.referenceStatus = state.referenceStatus === 'pending' ? 'uncertain' : 'changed';
    } finally { store.save(data); }
  }

  async function recheck(data: ReviewData, group: CalendarReferenceGroup) {
    const { state } = group;
    if (state.closed) return state;
    if (state.referenceStatus === 'queued') await writeReference(data, group);
    let noteEvidence;
    try {
      if (state.referenceStatus === 'pending' || state.referenceStatus === 'uncertain') noteEvidence = await inspectNote(group);
      else {
        const receipt = await ports.noteReceipt(group.reference.target, state.operationId);
        const note = await ports.readNote(group.reference.target);
        if (receipt.hash === note.hash) {
          noteEvidence = { hash: note.hash, receipt: receipt.receipt };
          if (state.referenceStatus === 'verified' && !note.text.includes(group.reference.expectedLine)) state.referenceDrift = true;
          else delete state.referenceDrift;
        }
      }
    } catch { ports.diagnose('calendar_reference_receipt', 'unavailable'); }
    let calendarRead = false;
    try { await inspectCalendar(group); calendarRead = true; }
    catch {
      ports.diagnose('calendar_reference_readback', 'unavailable');
      state.calendarStatus = 'unavailable';
      delete state.observed;
    }
    const sameSource = await sourceEvidenceCurrent(group).catch(() => false);
    const decision = data.decisions[state.preview.ref.id];
    const current = decision && !decision.superseded && sameRef(decision, state.preview.ref);
    if (!sameSource || !current) state.sourceChanged = true;
    else delete state.sourceChanged;
    if (calendarRead && noteEvidence) state.recoveryProof = digest([
      state.operationId, noteEvidence, state.referenceStatus, state.calendarStatus, state.observed ?? null, sameSource, state.referenceDrift ?? false,
    ]);
    else delete state.recoveryProof;
    if (state.referenceStatus === 'verified' && state.calendarStatus === 'verified' && current && sameSource &&
        !state.referenceDrift && noteEvidence) {
      decision.state = 'settled';
      store.save(data);
      await afterReview(group.accountId, group.sourceProofs.map(proof => proof.emailId));
    } else store.save(data);
    return state;
  }

  return {
    list,
    find: (input: CalendarSearch) => lock(async () => {
      const { anchor, links } = draft(store.read(), input);
      const result = await ports.find({ ...anchor, query: input.query, window: input.window });
      if (result.invitationUrl !== links.find(link => link.id === input.emailId)?.url) throw new Error('The invitation could not be verified.');
      return { events: result.events, incomplete: result.incomplete };
    }),
    preview: (input: CalendarPreviewInput) => lock(async () => (await prepare(store.read(), input)).preview),
    approve: ({ token, ...input }: CalendarPreviewInput & { token: string }) => lock(async () => {
      const data = store.read();
      const { preview, ...prepared } = await prepare(data, input);
      if (preview.token !== token) throw new Error('Calendar, reference or source evidence changed. Review again.');
      const operationId = randomUUID();
      const state: CalendarReferenceEntry = { operationId, preview, referenceStatus: 'queued', calendarStatus: 'waiting' };
      const group = { ...prepared, state };
      (data.calendarReferences ??= {})[operationId] = group;
      data.decisions[preview.ref.id].state = 'approved';
      store.save(data);
      await writeReference(data, group);
      if (state.referenceStatus === 'verified' && state.calendarStatus === 'unchanged') state.calendarStatus = 'waiting';
      store.save(data);
      return state;
    }),
    check: (operationId: string) => lock(async () => {
      const data = store.read();
      const group = data.calendarReferences?.[operationId];
      if (!group) throw new Error('Choose an existing calendar and reference review.');
      return recheck(data, group);
    }),
    closedEntry: (operationId: string) => {
      const group = store.read().calendarReferences?.[operationId];
      if (!group?.state.closed || !group.reopenedRevision) throw new Error('Choose an exact closed attempt.');
      return group.state;
    },
    resolveKept: (operationId: string) => lock(() => {
      const data = store.read();
      const group = data.calendarReferences?.[operationId];
      if (!group?.state.closed || !group.reopenedRevision) throw new Error('Choose an exact closed attempt.');
      const decision = data.decisions[group.state.preview.ref.id];
      if (!decision || decision.superseded || decision.revision !== group.reopenedRevision)
        throw new Error('The remaining decision changed. Review its current state.');
      if (group.state.resolvedRevision === decision.revision) return group.state;
      if (decision.state !== 'open' || group.sourceProofs.some(proof => !source(data, group.accountId, proof.emailId)?.retainMail))
        throw new Error('Check the current state of the decision and original emails.');
      decision.state = 'settled';
      group.state.resolvedRevision = decision.revision;
      store.save(data);
      return group.state;
    }),
    close: (operationId: string, recoveryProof: string) => lock(async () => {
      const data = store.read();
      const group = data.calendarReferences?.[operationId];
      if (!group || group.state.closed || group.state.recoveryProof !== recoveryProof)
        throw new Error('Check the exact reference and event again.');
      const state = await recheck(data, group);
      if (state.recoveryProof !== recoveryProof) throw new Error('Calendar or note evidence changed. Review again.');
      if (state.referenceStatus === 'verified' && state.calendarStatus === 'verified' &&
          !state.sourceChanged && !state.referenceDrift) return state;
      state.closed = true;
      for (const proof of group.sourceProofs) {
        const mail = source(data, group.accountId, proof.emailId);
        if (mail) mail.retainMail = true;
      }
      const decision = data.decisions[state.preview.ref.id];
      if (decision && !decision.superseded && sameRef(decision, state.preview.ref)) {
        decision.revision++;
        group.reopenedRevision = decision.revision;
        decision.state = 'open';
        decision.uncertainty = 'The earlier calendar and reference attempt is closed. The original emails are being kept out of automatic archive.';
      }
      store.save(data);
      return state;
    }),
  };
}
