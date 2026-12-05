import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { bodyUnavailable, executionOrder, mailCard, mailId, type ChecklistItem, type Proposal } from './deck-contract.ts';
import { ReviewCheckError, reviewCheck } from './review-diagnostics.ts';
import { completedText, describeProvider, providerItems, providerTypes, Stop, type ProviderType, type RouteState } from './review-items.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const source = z.object({ accountId: mailId, emailId: mailId, identity: hash, version: hash, mailboxIds: z.array(mailId).max(128) });
const original = z.object({ id: mailId, subject: z.string().max(400), url: z.string(), receivedAt: z.iso.datetime({ offset: true }) });
export const evidence = source.extend({
  messages: z.array(original.extend({ text: z.string().max(12000), partial: z.literal(true).optional() })).max(100),
  coverage: z.object({ total: z.number().int().positive(), incomplete: z.boolean() }),
  sender: z.email().optional(),
  bodyUnavailable: bodyUnavailable.optional(),
});
const noteActions = z.object({ version: hash, actions: z.array(z.object({
  line: z.number().int().positive(), text: z.string(), status: z.enum(['todo', 'in_progress', 'done']),
})) });
const record = z.object({ id: z.string(), title: z.string(), areaId: z.string().optional(), areaIds: z.array(z.string()).optional() });
const inventory = z.object({
  areas: z.object({ source: z.object({ id: z.string() }), areas: z.array(record) }).nullable(),
  projects: z.object({ source: z.object({ id: z.string(), scope: z.string(),
    obsidian: z.object({ root: z.string() }).optional() }), projects: z.array(record), complete: z.boolean() }),
});
const change = z.object({ outcome: z.enum(['saved_locally_pending_sync', 'unchanged', 'not_saved', 'uncertain']),
  reason: z.string().optional() });
const replySource = z.object({ source: z.object({ identity: hash, receivedAt: original.shape.receivedAt, correspondent: z.email() }) });
const replyTrace = z.object({ drafts: z.array(z.unknown()), sent: z.array(z.unknown()), incomplete: z.boolean() });
const archiveResult = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
const group = z.object({ name: z.string() });
const contactState = z.object({ email: z.email(), contact: z.object({}).nullable(), available: z.boolean(), proof: hash,
  groups: z.array(group).default([]), candidates: z.array(group).default([]) });
const writeResult = z.object({ state: z.enum(['changed', 'confirmed', 'failed', 'uncertain']) });
type RpcInput = Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>;
type Call = <T extends z.ZodType>(method: string, input: RpcInput, schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
type Target = { kind: 'area' | 'project'; source: string; id: string; title: string; href: string };
export type MailTarget = { accountId: string; mailboxId: string; conversationId: string; emailIds: string[]; anchorId: string };
export type MailSnapshot = { mail: z.infer<typeof mailCard>; sources: z.infer<typeof source>[] };
export type ContactProof = RouteState;
/** A proposed row after Review's own verification. Proofs stay on the server. */
export type PreparedItem = {
  id: string; type: ChecklistItem['type']; item: ChecklistItem; label: string; detail: string; recommended: boolean;
  available: boolean; problem?: string; proof?: string; requires?: string; preview?: string; name?: string;
  data?: Record<string, unknown>;
};
export type ItemResult = { id: string; label: string; status: 'done' | 'needs_you' | 'not_run'; sentence: string };
export type Outcome = { changed: true } | { result: { status: 'done' | 'needs_you'; sentence: string; items: ItemResult[] } };

const reference = ({ kind, source, id }: Target) => ({ kind, source, id });
const excerpt = (text: string) => text.trim().replace(/\s+/gu, ' ').slice(0, 560);
const list = (values: string[]) => new Intl.ListFormat('en', { type: 'conjunction' }).format(values);
const completed: Record<ChecklistItem['type'], string> = {
  project: 'created the GTD project', action: 'added the GTD action', draft: 'saved the reply draft',
  contact: 'added the sender to Fastmail Contacts', ...completedText,
};
const isProvider = (item: ChecklistItem): item is Extract<ChecklistItem, { type: ProviderType }> =>
  (providerTypes as string[]).includes(item.type);

export function reviewExecution(mail: Call, gtd: Call, diagnose: (stage: string, reason: string) => void,
  verificationMail = mail, verificationGtd = gtd, providers: { unsubscribe?: Call; google?: Call } = {}) {
  const items = providerItems({ mail: verificationMail, gtd: verificationGtd, ...providers });
  async function readContactProof(accountId: string, { mail: original }: MailSnapshot, signal?: AbortSignal): Promise<ContactProof | undefined> {
    if (!original.sender) return;
    const state = await verificationMail('inboxZeroRouteState', { accountId, emailId: original.message.id }, contactState, signal);
    if (state.email.toLowerCase() !== original.sender.toLowerCase()) throw new Error('Contact sender changed');
    return { proof: state.proof, contact: Boolean(state.contact), available: state.available,
      groups: state.groups.map(row => row.name), candidates: state.candidates.map(row => row.name) };
  }

  async function readRelated(accountId: string, candidate: { emailId: string; conversationId: string }) {
    const { emailId, conversationId } = candidate;
    const detail = await mail('inboxZeroEvidence', { accountId, emailId }, evidence);
    const message = detail.messages.find(row => row.id === emailId);
    if (detail.accountId !== accountId || detail.emailId !== emailId || !message ||
        new URL(message.url).pathname.split('/').at(-1)?.split('.')[0] !== conversationId)
      throw new Error('Related original could not be verified');
    return { ...message, sender: detail.sender ?? null };
  }

  async function readMail(target: MailTarget): Promise<MailSnapshot> {
    const { accountId, mailboxId, emailIds } = target;
    const anchor = { accountId, emailId: target.anchorId };
    const [detail, metadata, sources] = await Promise.all([
      reviewCheck('conversation_evidence', () => verificationMail('inboxZeroEvidence', { ...anchor, reportEmpty: true }, evidence), anchor.emailId),
      reviewCheck('original_metadata', () => verificationMail('inboxZeroOriginal', anchor, z.object({ original, sender: z.email().optional() })), anchor.emailId),
      Promise.all(emailIds.map(emailId =>
        reviewCheck('archive_preview', () => verificationMail('inboxZeroArchivePreview', { accountId, emailId, mailboxId }, source), emailId))),
    ]);
    if (detail.accountId !== accountId || detail.emailId !== anchor.emailId)
      throw new ReviewCheckError('conversation_evidence', 'source_mismatch', anchor.emailId);
    for (const [index, row] of sources.entries()) {
      const emailId = emailIds[index];
      if (row.accountId !== accountId || row.emailId !== emailId)
        throw new ReviewCheckError('archive_preview', 'source_mismatch', emailId);
      if (!row.mailboxIds.includes(mailboxId))
        throw new ReviewCheckError('archive_preview', 'mailbox_membership_missing', emailId);
      if (row.version !== detail.version)
        throw new ReviewCheckError('archive_preview', 'evidence_version_mismatch', emailId);
    }
    const selected = sources.find(row => row.emailId === anchor.emailId);
    if (!isDeepStrictEqual(selected, source.parse(detail)))
      throw new ReviewCheckError('archive_preview', 'evidence_source_mismatch', anchor.emailId);
    if (metadata.original.id !== anchor.emailId || metadata.sender !== detail.sender)
      throw new ReviewCheckError('original_metadata', 'source_mismatch', anchor.emailId);
    const url = z.url().safeParse(metadata.original.url);
    if (!url.success || new URL(url.data).pathname.split('/').at(-1)?.split('.')[0] !== target.conversationId)
      throw new ReviewCheckError('original_metadata', 'conversation_link_mismatch', anchor.emailId);
    const { messages, coverage, sender } = detail;
    const body = messages.find(row => row.id === anchor.emailId);
    // HTML-only or unreadable bodies still get a card. The owner can open the original.
    const unavailable = body ? undefined : detail.bodyUnavailable ?? 'no_readable_body';
    const prepare = ({ text, ...message }: (typeof messages)[number]) => ({ ...message, excerpt: excerpt(text) });
    const card = mailCard.safeParse({
      message: { ...metadata.original, excerpt: excerpt(body?.text ?? ''), ...(body?.partial ? { partial: true } : {}) },
      ...(sender ? { sender } : {}), total: coverage.total, incomplete: coverage.incomplete || coverage.total > 13,
      ...(unavailable ? { bodyUnavailable: unavailable } : {}),
      context: messages.filter(row => row.id !== anchor.emailId).slice(-12).map(prepare),
    });
    if (!card.success) throw new ReviewCheckError('card_evidence', 'invalid_response', anchor.emailId);
    return { sources, mail: card.data };
  }

  async function checkGtd(read: Call, items: ChecklistItem[]) {
    const targets = items.flatMap(item => item.type === 'project' ? [item.area] : item.type === 'action' ? [item.target] : []);
    if (!targets.length) return;
    const listed = await read('browseInventory', { includeAreas: targets.some(target => target.kind === 'area'), fresh: true }, inventory);
    const valid = (target: Target) => {
      const group = target.kind === 'area' ? listed.areas : listed.projects;
      const records = target.kind === 'area' ? listed.areas?.areas : listed.projects.projects;
      const route = target.href.split('/').at(-1)!;
      return group?.source.id === target.source && records?.some(row => row.id === target.id && row.title === target.title) &&
        route === Buffer.from(JSON.stringify([target.source, target.id])).toString('base64url') &&
        target.href.startsWith(target.kind === 'area' ? '/plugins/gtd/areas/' : '/plugins/gtd/projects/');
    };
    return { listed, valid };
  }

  const senderName = (proposal: Proposal, address?: string) =>
    proposal.sender?.address.toLowerCase() === address?.toLowerCase() ? proposal.sender?.name : undefined;
  const describe = (item: ChecklistItem, proposal: Proposal, address?: string): Pick<PreparedItem, 'label' | 'detail' | 'requires' | 'preview' | 'name'> => {
    if (isProvider(item)) {
      const name = item.type === 'route' ? senderName(proposal, address) : undefined;
      return { ...describeProvider(item, { accountId: '', emailId: '', url: '', subject: '', sender: address }), ...(name ? { name } : {}) };
    }
    switch (item.type) {
      case 'project': return { label: 'Create GTD project', detail: item.title + ' · Area ' + item.area.title };
      case 'action': {
        const project = proposal.items.find(row => row.type === 'project');
        return { label: 'Add GTD action', detail: [item.title, 'In ' + item.target.title + (project ? ' (or ' + project.title + ' if created)' : ''),
          item.context && 'Context ' + item.context, item.due && 'Due ' + item.due].filter(Boolean).join(' · ') };
      }
      case 'draft': return { label: 'Save reply draft', detail: item.title + ' · Fastmail Drafts · marks the action In progress',
        requires: 'action', preview: item.body };
      case 'contact': {
        const name = senderName(proposal, address);
        return { label: 'Add ' + (name ?? 'sender') + ' to Fastmail Contacts', ...(name ? { name } : {}),
          detail: (address ?? 'Sender') + ' · Future mail from this address can bypass Screener under your Fastmail rules.' };
      }
    }
  };

  /** Verify each proposed row while the card is prepared. Unverified rows are shown but cannot be selected. */
  async function prepare(target: MailTarget, snapshot: MailSnapshot, proposal: Proposal, contact?: ContactProof): Promise<PreparedItem[]> {
    const read: Call = (method, input, schema) => reviewCheck(method, () => verificationGtd(method, input, schema));
    const proposed = [...proposal.items];
    if (contact?.available && !contact.contact && !proposed.some(item => item.type === 'contact'))
      proposed.push({ type: 'contact', recommended: false });
    let gtdState: Awaited<ReturnType<typeof checkGtd>> | null = null;
    try { gtdState = await checkGtd(read, proposed); }
    catch { diagnose('prepare_gtd', 'unavailable'); }
    const route = contact ?? (proposed.some(item => item.type === 'route')
      ? await readContactProof(target.accountId, snapshot).catch(() => undefined) : undefined);
    const context = { accountId: target.accountId, emailId: target.anchorId, url: snapshot.mail.message.url,
      subject: snapshot.mail.message.subject, sender: snapshot.mail.sender, route };
    const prepared: PreparedItem[] = [];
    for (const [index, item] of proposed.entries()) {
      const row: PreparedItem = { id: 'i' + index, type: item.type, item, recommended: item.recommended,
        ...describe(item, proposal, snapshot.mail.sender), available: true };
      const unavailable = (problem: string) => Object.assign(row, { available: false, problem });
      try {
        if (item.type === 'project' || item.type === 'action') {
          if (gtdState === null) { unavailable('GTD could not be checked.'); prepared.push(row); continue; }
          const { listed, valid } = gtdState!;
          if (item.type === 'project') {
            const { scope, obsidian } = listed.projects.source;
            const folder = [obsidian?.root, scope].filter(Boolean).join('/');
            if (!valid(item.area)) unavailable('The Area could not be verified.');
            else if (!listed.projects.complete || item.area.source !== listed.projects.source.id ||
                item.expectedId !== folder + '/' + item.title + '.md' ||
                listed.projects.projects.some(row => row.id === item.expectedId || row.title === item.title))
              unavailable('A project with this name exists or the project folder could not be verified.');
          } else if (!valid(item.target)) unavailable('The GTD destination could not be verified.');
          else {
            if (item.context) {
              const contexts = await read('listContexts', null, z.object({ source: z.string(), names: z.array(z.string()) }));
              if (contexts.source !== item.target.source || !contexts.names.includes(item.context))
                unavailable('The context ' + item.context + ' does not exist.');
            }
            const actions = await read('readNoteActions', reference(item.target), noteActions);
            if (actions.actions.some(row => row.text === actionText(item))) unavailable('This action already exists.');
          }
        } else if (item.type === 'draft') {
          const action = prepared.find(row => row.type === 'action');
          if (!action?.available) unavailable('Needs the GTD action.');
        } else if (item.type === 'contact') {
          if (!contact) unavailable('Fastmail Contacts could not be checked.');
          else if (contact.contact) unavailable('The sender is already a Fastmail contact.');
          else if (!contact.available) unavailable('Fastmail cannot create contacts with this connection.');
          else row.proof = contact.proof;
        } else await items.verify(row, context);
      } catch {
        diagnose('prepare_' + item.type, 'unavailable');
        unavailable('This could not be verified.');
      }
      if (!row.available) row.recommended = false;
      prepared.push(row);
    }
    return prepared;
  }

  function actionText(item: Extract<ChecklistItem, { type: 'action' }>) {
    return item.title + (item.due ? ' 📅 ' + item.due : '');
  }

  async function afterDraft(target: MailTarget, before: MailSnapshot, confirmedDraftId: string) {
    const after = await readMail(target);
    if (isDeepStrictEqual(before.sources, after.sources)) return after;
    const { mail } = after;
    const old = before.mail;
    if (mail.incomplete || old.incomplete || mail.total !== old.total + 1 ||
        !mail.context.some(message => message.id === confirmedDraftId) ||
        !isDeepStrictEqual(mail.context.filter(message => message.id !== confirmedDraftId), old.context) ||
        !isDeepStrictEqual(mail.message, old.message) ||
        !isDeepStrictEqual(after.sources.map(({ version: _, ...row }) => row), before.sources.map(({ version: _, ...row }) => row)))
      throw new Stop('The conversation changed after the draft was saved.');
    return after;
  }

  /**
   * Run the approved rows in order with read-back, then archive. `current` is the snapshot
   * from Review's single freshness check. A change found before any write re-prepares the card.
   */
  async function execute(target: MailTarget, current: MailSnapshot, selected: PreparedItem[], signal: AbortSignal): Promise<Outcome> {
    // Routing creates the contact too, so a selected contact row is covered by the route.
    const routing = selected.some(row => row.type === 'route');
    const ordered = executionOrder.flatMap(type => selected.filter(row => row.type === type && !(routing && type === 'contact')));
    const covered = routing ? selected.filter(row => row.type === 'contact') : [];
    const results = new Map<string, ItemResult>([...ordered, ...covered].map(row => [row.id, { id: row.id, label: row.label, status: 'not_run', sentence: 'Not run.' }]));
    const done = (row: PreparedItem, sentence: string) => results.set(row.id, { id: row.id, label: row.label, status: 'done', sentence });
    const anchor = current.sources.find(row => row.emailId === target.anchorId)!;
    const replyAnchor = { accountId: anchor.accountId, emailId: anchor.emailId };
    // A conditional write that reports a change before anything was confirmed re-prepares the card.
    const nothingWritten = () => ![...results.values()].some(entry => entry.status === 'done');
    let archiveSource = current;
    let owner: { kind: 'area' | 'project'; source: string; id: string } | undefined;
    let line: number | undefined;
    let expected = '';
    let stage = 'preflight';
    const write = async <T>(work: () => Promise<T>) => { signal.throwIfAborted(); return work(); };
    let active: PreparedItem | undefined;
    try {
      for (const row of ordered) {
        active = row;
        stage = row.type;
        const item = row.item;
        if (item.type === 'project') {
          const result = await write(() => gtd('inboxZeroCreateProject', {
            source: item.area.source, id: item.area.id, name: item.title, expectedId: item.expectedId, operationId: randomUUID(),
            links: [current.mail.message.url],
          }, z.object({ state: z.enum(['created', 'exists', 'blocked', 'uncertain']), id: z.string().optional() })));
          if (result.state === 'exists') throw new Stop('A project with this name now exists.', true);
          if (result.state !== 'created' || result.id !== item.expectedId) throw new Stop('The project could not be confirmed. Check GTD before trying again.');
          const listed = await gtd('browseInventory', { includeAreas: false, fresh: true }, inventory);
          if (listed.projects.source.id !== item.area.source || !listed.projects.projects.some(entry =>
            entry.id === result.id && entry.title === item.title && (entry.areaIds ?? [entry.areaId]).includes(item.area.id)))
            throw new Stop('The project could not be read back. Check GTD before trying again.');
          owner = { kind: 'project', source: item.area.source, id: result.id };
          done(row, 'Created ' + item.title + '.');
        } else if (item.type === 'action') {
          owner ??= reference(item.target);
          expected = actionText(item) + (item.context ? ' [[Contexts/' + item.context + ']]' : '');
          const before = await gtd('readNoteActions', owner, noteActions);
          if (before.actions.some(entry => entry.text === expected)) throw new Stop('This action already exists.', true);
          const result = await write(() => gtd('changeNoteAction', { ...owner!, operationId: randomUUID(),
            change: { operation: 'add', text: actionText(item), version: before.version, contexts: item.context ? [item.context] : [] },
          }, change));
          if (result.outcome === 'not_saved' && result.reason === 'changed') throw new Stop('The GTD note changed.', true);
          if (result.outcome !== 'saved_locally_pending_sync') throw new Stop('The action could not be confirmed. Check GTD before trying again.');
          const after = await gtd('readNoteActions', owner, noteActions);
          const matched = after.actions.filter(entry => entry.text === expected && entry.status === 'todo');
          if (matched.length !== 1) throw new Stop('The action could not be read back. Check GTD before trying again.');
          line = matched[0].line;
          done(row, 'Added to ' + (owner.kind === 'project' && ordered.some(entry => entry.type === 'project') ? 'the new project' : item.target.title) + '.');
        } else if (item.type === 'draft') {
          if (!owner || line === undefined) throw new Stop('The draft needs the GTD action.', true);
          const { source: reply } = await mail('inboxZeroReplySource', replyAnchor, replySource);
          if (reply.identity !== anchor.identity) throw new Stop('The email changed.', true);
          const trace = await mail('inboxZeroReplyTrace', { ...replyAnchor, identity: anchor.identity, since: reply.receivedAt }, replyTrace);
          if (trace.incomplete || trace.sent.length || trace.drafts.length) throw new Stop('A reply or draft already exists. Check Fastmail.', true);
          const result = await write(() => mail('inboxZeroReplyDraft', { ...replyAnchor, identity: anchor.identity, body: item.body },
            z.object({ confirmedDraftId: mailId.nullable(), outcome: z.enum(['confirmed', 'not_dispatched', 'uncertain']) })));
          if (result.outcome !== 'confirmed' || !result.confirmedDraftId) throw new Stop('The draft could not be confirmed. Check Fastmail Drafts before trying again.');
          stage = 'set_in_progress';
          const actions = await gtd('readNoteActions', owner, noteActions);
          const edited = await gtd('changeNoteAction', { ...owner, operationId: randomUUID(),
            change: { operation: 'edit', line, version: actions.version, status: 'in_progress' } }, change);
          if (edited.outcome !== 'saved_locally_pending_sync') throw new Stop('The draft was saved, but the action state could not be confirmed.');
          const updated = await gtd('readNoteActions', owner, noteActions);
          if (updated.actions.filter(entry => entry.text === expected && entry.status === 'in_progress').length !== 1)
            throw new Stop('The draft was saved, but the action state could not be read back.');
          archiveSource = await afterDraft(target, current, result.confirmedDraftId);
          done(row, 'Saved in Fastmail Drafts. The action is In progress.');
        } else if (item.type === 'contact') {
          const state = await readContactProof(target.accountId, current, signal);
          if (state?.proof !== row.proof) throw new Stop('The contact changed before it could be added.', true);
          const sender = current.mail.sender!;
          const outcome = await write(() => verificationMail('inboxZeroRouteWrite', {
            ...replyAnchor, expected: row.proof!, name: row.name ?? sender,
          }, writeResult, signal));
          if (outcome.state === 'changed') throw new Stop('The contact changed before it could be added.', true);
          if (outcome.state !== 'confirmed') throw new Stop(outcome.state === 'failed' ? 'Fastmail could not save the contact.'
            : 'The contact save could not be confirmed. Check Contacts before trying again.');
          done(row, 'Added ' + sender + '.');
        } else {
          const outcome = await items.run(row, { accountId: anchor.accountId, emailId: anchor.emailId, url: current.mail.message.url,
            subject: current.mail.message.subject, sender: current.mail.sender, name: row.name }, signal);
          if (outcome.needsYou) results.set(row.id, { id: row.id, label: row.label, status: 'needs_you', sentence: outcome.sentence });
          else done(row, outcome.sentence);
          for (const contact of row.type === 'route' ? covered : []) done(contact, 'Added with the ' + (row.item as { group: string }).group + ' routing.');
        }
      }
      active = undefined;
      stage = 'archive_preflight';
      if (owner && line !== undefined) {
        const verified = await gtd('readNoteActions', owner, noteActions);
        const status = ordered.some(row => row.type === 'draft') ? 'in_progress' : 'todo';
        if (verified.actions.filter(entry => entry.text === expected && entry.status === status).length !== 1)
          throw new Stop('The action changed before archiving.');
      }
      if (!nothingWritten() && !ordered.some(row => row.type === 'draft')) {
        const latest = await readMail(target);
        if (!isDeepStrictEqual(latest.sources, current.sources)) throw new Stop('The email changed before archiving.');
        archiveSource = latest;
      }
      stage = 'archive';
      let archived = 0;
      for (const row of archiveSource.sources) {
        signal.throwIfAborted();
        const outcome = await mail('inboxZeroArchive', { ...row, expectedMailboxIds: [target.mailboxId],
          filing: 'review', operationId: randomUUID(), reconcile: false }, archiveResult);
        if (outcome === 'changed' && !archived && nothingWritten()) return { changed: true };
        if (outcome !== 'confirmed') throw new Stop(archived ? 'Archived ' + archived + ' of ' + archiveSource.sources.length +
          ' emails. Check Fastmail before trying again.' : 'The archive could not be confirmed. Check Fastmail before trying again.');
        archived++;
      }
      const rows = [...results.values()];
      const finished = ordered.filter(row => results.get(row.id)!.status === 'done').map(row => completed[row.type]);
      const sentence = list([...finished, archived === 1 ? 'archived the email' : 'archived ' + archived + ' emails']);
      const open = rows.filter(row => row.status === 'needs_you');
      return { result: { status: open.length ? 'needs_you' : 'done', items: rows, sentence: sentence[0].toUpperCase() + sentence.slice(1) + '.' +
        open.map(row => ' ' + row.label + ': ' + row.sentence).join('') } };
    } catch (error) {
      if (error instanceof Stop && error.unchanged && nothingWritten()) return { changed: true };
      diagnose('checklist_' + stage, 'unverified');
      const sentence = error instanceof Stop ? error.sentence : signal.aborted
        ? 'Review stopped before this could be confirmed. Check the effects before trying again.'
        : 'This could not be confirmed. Check the effects before trying again.';
      if (active) results.set(active.id, { id: active.id, label: active.label, status: 'needs_you', sentence });
      return { result: { status: 'needs_you', items: [...results.values()], sentence: sentence + (stage === 'archive' ? '' : ' The email was not archived.') } };
    }
  }

  return { readMail, readRelated, readContactProof, prepare, execute };
}
