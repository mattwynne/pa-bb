import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { personLinks, splitContextLinks } from 'bb-plugin-gtd/action-text-parser';
import { bodyUnavailable, draftEnvelope, draftReceipt, executionOrder, mailCard, mailId, type eventSourceDisplay, type ActionDisplay, type ChecklistItem, type Proposal, type ReplyContext } from './deck-contract.ts';
import { ReviewCheckError, reviewCheck, rpcFailure, type CorrespondenceDiagnostic } from './review-diagnostics.ts';
import { conversation } from './folder-review.ts';
import { completedText, correspondenceProject, describeProvider, providerItems, providerTypes, Stop, type ProviderType, type RouteState, type RowOutcome } from './review-items.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const exactSource = z.object({ accountId: mailId, emailId: mailId, identity: hash, mailboxIds: z.array(mailId).max(128) });
const source = exactSource.extend({ version: hash });
const previewSource = exactSource.extend({ conversationId: mailId });
const conversationSource = source.extend({ conversationId: mailId, memberIds: z.array(mailId).min(1) });
const original = z.object({ id: mailId, subject: z.string().max(400), url: z.string(), receivedAt: z.iso.datetime({ offset: true }) });
export const evidence = source.extend({
  messages: z.array(original.extend({ text: z.string().max(12000), partial: z.literal(true).optional() })).max(100),
  coverage: z.object({ total: z.number().int().positive(), incomplete: z.boolean() }),
  sender: z.email().optional(),
  bodyUnavailable: bodyUnavailable.optional(),
});
const actions = z.array(z.object({ text: z.string(), status: z.enum(['todo', 'in_progress', 'done']) }));
const record = z.object({ id: z.string(), title: z.string(), areaId: z.string().optional(), areaIds: z.array(z.string()).optional() });
const inventory = z.object({
  areas: z.object({ source: z.object({ id: z.string() }), areas: z.array(record) }).nullable(),
  projects: z.object({ source: z.object({ id: z.string(), scope: z.string(), backend: z.string().optional(),
    obsidian: z.object({ root: z.string() }).optional() }), projects: z.array(record), complete: z.boolean() }),
});
const gtdAcceptance = z.enum(['accepted', 'rejected']);
const gtdOutcome = z.enum(['pending', 'applied', 'needs_attention', 'not_found']);
const replySource = z.object({ source: z.object({ identity: hash, receivedAt: original.shape.receivedAt, correspondent: z.email() }) });
const replyMessage = mailCard.shape.message;
const replyTrace = z.object({ drafts: z.array(replyMessage).max(10), sent: z.array(replyMessage).max(10), incomplete: z.boolean() });
const readyDraft = z.discriminatedUnion('state', [
  z.object({ state: z.literal('ready'), envelope: draftEnvelope, proof: hash }),
  z.object({ state: z.enum(['unavailable', 'existing_reply', 'changed']) }),
]);
const savedDraft = z.discriminatedUnion('state', [
  z.object({ state: z.literal('confirmed'), draft: draftReceipt }),
  z.object({ state: z.enum(['pending', 'needs_attention', 'not_found']) }),
]);
const archiveResult = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
const group = z.object({ name: z.string() });
const contextCatalog = z.object({ source: z.string(), names: z.array(z.string()), colors: z.record(z.string(), z.string()).optional() });
const resolvedPeople = z.object({ source: z.string(), people: z.array(z.object({ link: z.string(), name: z.string(), href: z.string() })) });
const contactState = z.object({ email: z.email(), contact: z.object({}).nullable(), available: z.boolean(), proof: hash,
  groups: z.array(group).default([]), candidates: z.array(group).default([]) });
const writeResult = z.object({ state: z.enum(['changed', 'confirmed', 'failed', 'uncertain']) });
type RpcInput = Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>;
type Call = <T extends z.ZodType>(method: string, input: RpcInput, schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
type Target = { kind: 'area' | 'project'; source: string; id: string; title: string; href: string };
export type MailTarget = { accountId: string; mailboxId: string; conversationId: string; emailIds: string[]; anchorId: string };
export type MailSnapshot = { mail: z.infer<typeof mailCard>; sources: z.infer<typeof source>[]; memberIds?: string[] };
export type ContactProof = RouteState;
/** A proposed row after Review's own verification. Proofs stay on the server. */
export type PreparedItem = {
  id: string; type: ChecklistItem['type']; item: ChecklistItem; label: string; detail: string; recommended: boolean;
  available: boolean; problem?: string; proof?: string; requires?: string; preview?: string; name?: string;
  data?: Record<string, unknown>; action?: ActionDisplay; draftEnvelope?: z.infer<typeof draftEnvelope>;
  validation?: 'verified' | 'rejected' | 'unavailable';
  eventSource?: z.infer<typeof eventSourceDisplay>; eventSourceProof?: string;
};
export type ItemResult = { id: string; label: string; type?: ChecklistItem['type']; status: 'done' | 'needs_you' | 'not_run' | 'pending';
  sentence: string; nextStep?: string; followUpOutcome?: 'done' | 'needs_you' | 'unconfirmed'; diagnostic?: CorrespondenceDiagnostic;
  draft?: z.infer<typeof draftReceipt>; eventId?: string };
export type ChecklistProgress = {
  items: ItemResult[];
  current?: string;
  archive?: { confirmed: number; total: number };
  gtdDelivery?: GtdDelivery;
  archiveSource?: MailSnapshot;
  draftRequested?: true;
};
export type GtdDelivery = {
  method: 'requestProjectCreation' | 'addAction' | 'changeAction';
  input: { requestId: string } & RpcInput;
  draftId?: string;
};
export type ArchiveGtd = { requestId: string; rowId: string };
export type ArchiveAction = {
  owner: { kind: 'area' | 'project'; source: string; id: string }; expected: string; status: 'todo' | 'in_progress';
};
export type Outcome = { changed: true } | { retry: true } | { archiveSource?: MailSnapshot; archiveGtd?: ArchiveGtd[]; result: { status: 'done' | 'needs_you'; sentence: string; items: ItemResult[]; archiveHeld?: true; archiveState?: 'confirmed' | 'unconfirmed' | 'partial' | 'not_run' } };

class RetryDelivery extends Error {}

type Action = Extract<ChecklistItem, { type: 'action' }>;
type Draft = Extract<ChecklistItem, { type: 'draft' }>;

function draftInput(target: MailTarget, anchor: MailSnapshot['sources'][number], item: Draft, from = item.from) {
  return { accountId: anchor.accountId, emailId: anchor.emailId, threadId: target.conversationId, identity: anchor.identity,
    mode: 'explicit_cc' as const, ...(from ? { from } : {}), cc: item.cc!, body: item.body, format: 'text' as const };
}

export function replayableDraftStep(progress: ChecklistProgress | undefined, rows: PreparedItem[]) {
  if (!progress?.current) return true;
  const row = rows.find(row => row.id === progress.current);
  if (!row) return false;
  const result = progress.items.find(item => item.id === row.id);
  return result?.status === 'done' || result?.status === 'pending' || ['action', 'draft', 'project'].includes(row.type) || Boolean(customAction(row.item));
}
export function gtdArchivePolicy(item: ChecklistItem) {
  if (item.type === 'project' || item.type === 'action' || item.type === 'draft')
    return item.archiveAfterGtd ?? 'applied';
  if (item.type === 'custom' && item.operation.kind === 'add_action') return item.operation.archiveAfterGtd ?? 'applied';
}

function ticketSource(item: ChecklistItem, target: MailTarget, snapshot: MailSnapshot) {
  if (item.type !== 'event' || !target.emailIds.includes(item.sourceEmailId ?? '')) return;
  const selected = snapshot.sources.find(source => source.emailId === item.sourceEmailId && source.accountId === target.accountId);
  if (selected) return { emailId: selected.emailId, identity: selected.identity, conversationId: target.conversationId };
}
const customAction = (item: ChecklistItem): Action | undefined => {
  if (item.type !== 'custom' || item.operation.kind !== 'add_action') return;
  const { target, title, context, due, archiveAfterGtd } = item.operation;
  return { type: 'action', recommended: false, target, title, context, due, archiveAfterGtd };
};
function gtdRequestId(approval: string, row: string) {
  const bytes = createHash('sha256').update(JSON.stringify([approval, row])).digest('hex');
  return `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-8${bytes.slice(13, 16)}-8${bytes.slice(17, 20)}-${bytes.slice(20, 32)}`;
}
const archiveDetail = (item: { archiveAfterGtd?: 'accepted' | 'applied' }) =>
  item.archiveAfterGtd === 'accepted' ? ' · Archive after GTD accepts' : '';
const reference = ({ kind, source, id }: Target) => ({ kind, source, id });
const list = (values: string[]) => new Intl.ListFormat('en', { type: 'conjunction' }).format(values);
const completed: Record<ChecklistItem['type'], string> = {
  project: 'submitted the GTD project', action: 'submitted the GTD action', draft: 'saved the reply draft',
  contact: 'added the sender to Fastmail Contacts', custom: 'linked the conversation to the project', ...completedText,
};
const isProvider = (item: ChecklistItem): item is Extract<ChecklistItem, { type: ProviderType }> =>
  (providerTypes as readonly string[]).includes(item.type);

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

  async function readRelated(accountId: string, candidate: { emailId: string; conversationId: string }, expected?: z.infer<typeof source>) {
    const { emailId, conversationId } = candidate;
    const detail = await reviewCheck('body_evidence', () => verificationMail('readMailEvidence', { accountId, emailId }, evidence), emailId);
    if (expected && (detail.identity !== expected.identity || detail.version !== expected.version ||
        !isDeepStrictEqual(detail.mailboxIds, expected.mailboxIds)))
      throw new ReviewCheckError('body_evidence', 'selected_evidence_changed', emailId);
    const message = detail.messages.find(row => row.id === emailId);
    if (detail.accountId !== accountId || detail.emailId !== emailId || !message ||
        new URL(message.url).pathname.split('/').at(-1)?.split('.')[0] !== conversationId)
      throw new Error('Related original could not be verified');
    return { ...message, sender: detail.sender ?? null };
  }

  async function readOriginal(target: MailTarget) {
    const { accountId, anchorId: emailId, conversationId } = target;
    const metadata = await reviewCheck('original_metadata', () => verificationMail('inboxZeroOriginal', { accountId, emailId },
      source.extend({ original, sender: z.email().optional() })), emailId);
    if (metadata.accountId !== accountId || metadata.emailId !== emailId || metadata.original.id !== emailId)
      throw new ReviewCheckError('original_metadata', 'source_mismatch', emailId);
    const card = mailCard.safeParse({ message: metadata.original, ...(metadata.sender ? { sender: metadata.sender } : {}) });
    if (!card.success) throw new ReviewCheckError('card_evidence', 'invalid_response', emailId);
    if (new URL(card.data.message.url).pathname.split('/').at(-1) !== conversationId + '.' + emailId)
      throw new ReviewCheckError('original_metadata', 'conversation_link_mismatch', emailId);
    return { identity: metadata.identity, mail: card.data };
  }

  /** Card metadata and source fingerprints. Cards do not read message bodies; the agent supplies the quote. */
  async function readMail(target: MailTarget, rememberOriginal?: (link: { emailId: string; url: string }) => void): Promise<MailSnapshot> {
    const { accountId, mailboxId, emailIds } = target;
    const anchor = { accountId, emailId: target.anchorId };
    const originalRead = readOriginal(target).then(metadata => {
      rememberOriginal?.({ emailId: metadata.mail.message.id, url: metadata.mail.message.url });
      return metadata;
    });
    const [metadata, conversation, previews] = await Promise.all([
      originalRead,
      reviewCheck('conversation_evidence', () => verificationMail('readMailConversation', anchor, conversationSource), anchor.emailId),
      Promise.all(emailIds.map(emailId =>
        reviewCheck('archive_preview', () => verificationMail('previewArchive', { accountId, emailId, mailboxId }, previewSource), emailId))),
    ]).catch(async error => {
      // A failed preview can finish before the exact original read. Keep that verified link on the flagged card.
      if (rememberOriginal) await originalRead.catch(() => {});
      throw error;
    });
    const members = new Set(conversation.memberIds);
    if (conversation.accountId !== accountId || conversation.emailId !== anchor.emailId ||
        conversation.conversationId !== target.conversationId || members.size !== conversation.memberIds.length ||
        !emailIds.every(emailId => members.has(emailId)))
      throw new ReviewCheckError('conversation_evidence', 'source_mismatch', anchor.emailId);
    for (const [index, row] of previews.entries()) {
      const emailId = emailIds[index];
      if (row.accountId !== accountId || row.emailId !== emailId || row.conversationId !== target.conversationId)
        throw new ReviewCheckError('archive_preview', 'source_mismatch', emailId);
      if (!row.mailboxIds.includes(mailboxId))
        throw new ReviewCheckError('archive_preview', 'mailbox_membership_missing', emailId);
    }
    const exactAnchor = previews.find(row => row.emailId === anchor.emailId);
    if (metadata.identity !== exactAnchor?.identity || conversation.identity !== exactAnchor.identity ||
        !isDeepStrictEqual(conversation.mailboxIds, exactAnchor.mailboxIds))
      throw new ReviewCheckError('original_metadata', 'source_mismatch', anchor.emailId);
    const sources = previews.map(({ conversationId: _, ...row }) => ({ ...row, version: conversation.version }));
    return { sources, mail: metadata.mail, memberIds: [...members].sort() };
  }

  async function traceReply(read: Call, anchor: MailSnapshot['sources'][number]) {
    const input = { accountId: anchor.accountId, emailId: anchor.emailId };
    const { source: reply } = await read('inboxZeroReplySource', input, replySource);
    if (reply.identity !== anchor.identity) throw new Stop('The email changed.', true);
    return read('inboxZeroReplyTrace', { ...input, identity: anchor.identity, since: reply.receivedAt }, replyTrace);
  }

  async function readReplyContext(target: MailTarget, snapshot: MailSnapshot): Promise<ReplyContext> {
    try {
      const anchor = snapshot.sources.find(row => row.emailId === target.anchorId)!;
      const { drafts, sent, incomplete } = await traceReply(verificationMail, anchor);
      if (incomplete) diagnose('prepare_reply_context', 'partial');
      return { status: incomplete ? 'partial' : 'checked', drafts, sent };
    } catch {
      diagnose('prepare_reply_context', 'unavailable');
      return { status: 'unavailable', drafts: [], sent: [] };
    }
  }

  async function checkGtd(read: Call, items: ChecklistItem[]) {
    const targets = items.flatMap(item => item.type === 'project' ? [item.area] : item.type === 'action' ? [item.target] :
      item.type === 'custom' && item.operation.kind === 'link_conversation' ? [item.operation.project] :
        item.type === 'custom' && item.operation.kind === 'add_action' ? [item.operation.target] : []);
    if (!targets.length) return;
    const listed = await read('browseInventory', { includeAreas: targets.some(target => target.kind === 'area'), fresh: true }, inventory);
    const aliases = new Map<string, string>();
    if (listed.projects.source.backend === 'gtd') {
      const paths = [...new Set(targets.filter(target => target.kind === 'project' && target.source === listed.projects.source.id &&
        !listed.projects.projects.some(row => row.id === target.id)).map(target => target.id))];
      await Promise.all(paths.map(async id => {
        const canonical = await read('resolveProjectReference', { source: listed.projects.source.id, id }, z.string().nullable());
        if (canonical) aliases.set(id, canonical);
      }));
    }
    const valid = (target: Target) => {
      const group = target.kind === 'area' ? listed.areas : listed.projects;
      const records = target.kind === 'area' ? listed.areas?.areas : listed.projects.projects;
      const route = target.href.split('/').at(-1)!;
      const id = target.kind === 'project' ? aliases.get(target.id) ?? target.id : target.id;
      return group?.source.id === target.source && records?.some(row => row.id === id && row.title === target.title) &&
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
      case 'custom': {
        const operation = item.operation;
        if (operation.kind === 'link_conversation') return describeProvider({ type: 'correspondence', recommended: false, project: operation.project },
          { accountId: '', emailId: '', url: '', subject: '' });
        if (operation.kind === 'add_action') {
          const row = describe(customAction(item)!, { ...proposal, items: [] }, address);
          return { ...row, detail: row.detail.slice(0, 600) };
        }
        return { label: operation.effect, detail: operation.target + ' · Follow-up in this email thread' +
          (operation.blocksArchive ? ' · Archive waits for completion' : '') };
      }
      case 'project': return { label: 'Create GTD project', detail: item.title + ' · Area ' + item.area.title + archiveDetail(item) };
      case 'action': {
        const project = proposal.items.find(row => row.type === 'project');
        return { label: 'Add GTD action', detail: [item.title, 'In ' + item.target.title + (project ? ' (or ' + project.title + ' if created)' : ''),
          item.context && 'Context ' + item.context, item.due && 'Due ' + item.due].filter(Boolean).join(' · ') + archiveDetail(item) };
      }
      case 'draft': return { label: item.cc ? 'Save reply draft with Cc' : 'Save reply draft', detail: item.title +
        (item.cc ? ' · GTD marks the action In progress' : ' · Fastmail Drafts · marks the action In progress') + archiveDetail(item),
        requires: 'action', preview: item.body };
      case 'contact': {
        const name = senderName(proposal, address);
        return { label: 'Add ' + (name ?? 'sender') + ' to Fastmail Contacts', ...(name ? { name } : {}),
          detail: (address ?? 'Sender') + ' · Future mail from this address can bypass Screener under your Fastmail rules.' };
      }
    }
  };

  /** Verify each proposed row while the card is prepared. Unverified rows are shown but cannot be selected. */
  async function prepare(target: MailTarget, snapshot: MailSnapshot, proposal: Proposal, contact?: ContactProof,
    replies?: ReplyContext): Promise<PreparedItem[]> {
    const read: Call = (method, input, schema) => reviewCheck(method, () => verificationGtd(method, input, schema));
    const proposed = [...proposal.items];
    const hasRoute = proposed.some(item => item.type === 'route');
    const group = proposed.some(item => item.type === 'contact_address') ? 'no_suggestion' : proposal.senderRouting;
    if (contact && !hasRoute && (group === 'Feed' || group === 'Paperwork'))
      proposed.push({ type: 'route', group, recommended: false });
    else if (!group && !hasRoute && contact?.available && !contact.contact && !proposed.some(item => item.type === 'contact'))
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
      const row: PreparedItem = { id: item.type === 'custom' ? item.id : 'i' + index, type: item.type, item,
        recommended: item.type === 'unsubscribe' && item.nomination ? false : item.recommended,
        ...describe(item, proposal, snapshot.mail.sender), available: true };
      const action = item.type === 'action' ? item : customAction(item);
      if (action) {
        const project = item.type === 'action' ? proposal.items.find(entry => entry.type === 'project') : undefined;
        row.action = { text: action.title + (action.context ? ' [[Contexts/' + action.context + ']]' : ''), contextColors: {}, target: action.target,
          ...(project ? { newProject: project.title } : {}), ...(action.due ? { due: action.due } : {}), people: [] };
      }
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
            await prepareAction(row, item, read);
          }
        } else if (item.type === 'draft') {
          if (item.cc) {
            row.recommended = false;
            const anchor = snapshot.sources.find(row => row.emailId === target.anchorId)!;
            const draft = await verificationMail('prepareReplyDraft', draftInput(target, anchor, item), readyDraft);
            if (draft.state === 'ready' && (!item.from || draft.envelope.from === item.from.toLowerCase()) &&
                isDeepStrictEqual([...draft.envelope.cc].sort(), item.cc.map(value => value.toLowerCase()).sort())) {
              row.draftEnvelope = draft.envelope;
              row.proof = draft.proof;
            } else unavailable(draft.state === 'existing_reply' ? 'A reply or draft already exists for this email.' :
              'Fastmail could not verify the sending address and recipients.');
          } else if (!prepared.some(row => row.type === 'action' && row.available)) unavailable('Needs the GTD action.');
          else {
            const trace = replies ?? await readReplyContext(target, snapshot);
            if (trace.sent.length) unavailable('A reply was already sent for this email.');
            else if (trace.drafts.length) unavailable('A reply draft already exists for this email.');
            else if (trace.status !== 'checked') unavailable('Existing Fastmail replies and drafts could not be fully checked.');
          }
        } else if (item.type === 'contact') {
          if (!contact) unavailable('Fastmail Contacts could not be checked.');
          else if (contact.contact) unavailable('The sender is already a Fastmail contact.');
          else if (!contact.available) unavailable('Fastmail cannot create contacts with this connection.');
          else row.proof = contact.proof;
        } else if (item.type === 'custom') {
          if (!item.evidenceIds.every(id => target.emailIds.includes(id))) unavailable('The evidence is outside this conversation.');
          if (action) {
            if (!gtdState?.valid(action.target)) unavailable('The GTD destination could not be verified.');
            else await prepareAction(row, action, read);
            if (proposed.some(other => {
              if (other === item) return false;
              const existing = other.type === 'action' ? other : customAction(other);
              return existing && existing.target.id === action.target.id && existing.target.source === action.target.source &&
                exactActionText(existing) === exactActionText(action);
            })) unavailable('Another row proposes the same GTD action.');
          }
          if (item.operation.kind === 'link_conversation') {
            const project = item.operation.project;
            if (!gtdState?.listed.projects.complete || !gtdState.valid(project)) unavailable('The GTD destination could not be verified.');
            else {
              const providerRow = { ...row, item: { type: 'correspondence' as const, recommended: false, project } };
              await items.verify(providerRow, context);
              if (!providerRow.available) unavailable(providerRow.problem ?? 'The project link could not be verified.');
            }
            if (proposed.some(other => other !== item && (
              other.type === 'correspondence' && other.project.id === project.id && other.project.source === project.source ||
              other.type === 'custom' && other.operation.kind === 'link_conversation' &&
              other.operation.project.id === project.id && other.operation.project.source === project.source)))
              unavailable('Another row proposes the same project link.');
          }
        } else await items.verify(row, { ...context, ticket: ticketSource(item, target, snapshot) });
      } catch {
        diagnose('prepare_' + item.type, 'unavailable');
        unavailable('This could not be verified.');
      }
      if (!row.available) row.recommended = false;
      prepared.push(row);
    }
    const draft = prepared.find(row => row.type === 'draft');
    if (draft?.available && !prepared.some(row => row.type === 'action' && row.available)) {
      draft.available = false;
      draft.recommended = false;
      draft.problem = 'Needs the GTD action.';
    }
    return prepared;
  }

  async function prepareAction(row: PreparedItem, item: Action, read: Call) {
    if (item.context) {
      const contexts = await read('listContexts', null, contextCatalog);
      if (contexts.source !== item.target.source || !contexts.names.includes(item.context)) {
        row.available = false;
        row.problem = 'The context ' + item.context + ' does not exist.';
      } else {
        const color = contexts.colors && Object.hasOwn(contexts.colors, item.context) ? contexts.colors[item.context] : undefined;
        if (color && /^#[0-9a-f]{6}$/i.test(color)) row.action!.contextColors = { [item.context]: color };
      }
    }
    row.action!.people = await verifiedPeople(read, item);
    const current = await read('listActions', reference(item.target), actions);
    if (current.some(action => sameAction(action.text, item))) {
      row.available = false;
      row.problem = 'This action already exists.';
    }
  }

  /** People links in the action that name existing GTD People notes. Others show as plain text. */
  async function verifiedPeople(read: Call, item: Extract<ChecklistItem, { type: 'action' }>): Promise<ActionDisplay['people']> {
    const links = personLinks(item.title).slice(0, 20);
    if (!links.length) return [];
    try {
      const resolved = await read('resolvePeople', { links }, resolvedPeople);
      if (resolved.source !== item.target.source) return [];
      return resolved.people.filter(person => links.includes(person.link) && /^\/plugins\/gtd\/people\/[A-Za-z0-9_-]{1,12000}$/.test(person.href))
        .map(({ link, name, href }) => ({ link, name: name.slice(0, 240), href }));
    } catch {
      diagnose('prepare_people', 'unavailable');
      return [];
    }
  }

  function actionText(item: Extract<ChecklistItem, { type: 'action' }>) {
    return item.title + (item.due ? ' 📅 ' + item.due : '');
  }

  /** A saved draft changes the conversation version. Accept only that: same messages, identities and folder membership. */
  async function afterDraft(target: MailTarget, before: MailSnapshot, draftId?: string) {
    const after = await readMail(target);
    if (draftId && (!before.memberIds || before.memberIds.includes(draftId) ||
        !isDeepStrictEqual(after.memberIds, [...before.memberIds, draftId].sort())))
      throw new Stop('The conversation changed after the draft was saved.');
    if (isDeepStrictEqual(before.sources, after.sources)) return after;
    const { rows } = await mail('inboxZeroReviewConversation', { accountId: target.accountId, mailboxId: target.mailboxId,
      order: 'oldest', before: new Date().toISOString(), conversationId: target.conversationId }, conversation);
    if (!isDeepStrictEqual(rows.map(row => row.emailId).sort(), [...target.emailIds].sort()) ||
        !isDeepStrictEqual(after.mail, before.mail) ||
        !isDeepStrictEqual(after.sources.map(({ version: _, ...row }) => row), before.sources.map(({ version: _, ...row }) => row)))
      throw new Stop('The conversation changed after the draft was saved.');
    return after;
  }

  const exactActionText = (item: Action) => actionText(item) + (item.context ? ' [[Contexts/' + item.context + ']]' : '');
  const sameAction = (text: string, item: Action) => splitContextLinks(text).body === actionText(item);

  async function deliverGtd(delivery: GtdDelivery, signal: AbortSignal) {
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      try {
        return await verificationGtd(delivery.method, delivery.input, gtdAcceptance, signal);
      } catch (error) {
        if (['invalid_input', 'forbidden', 'unknown_method'].includes(rpcFailure(error))) return 'rejected' as const;
      }
    }
    return 'unconfirmed' as const;
  }

  async function checkGtdArchive(commands: ArchiveGtd[], signal?: AbortSignal) {
    const states = await Promise.all(commands.map(async ({ requestId }) =>
      verificationGtd('mutationOutcome', { requestId }, gtdOutcome, signal).catch(() => 'unavailable' as const)));
    if (states.some(state => state === 'needs_attention' || state === 'not_found')) return 'needs_attention' as const;
    return states.every(state => state === 'applied') ? 'applied' as const : 'pending' as const;
  }

  /** Run approved rows with read-back before archiving the checked snapshot. */
  async function execute(target: MailTarget, current: MailSnapshot, selected: PreparedItem[], signal: AbortSignal,
    handoff?: (item: Extract<ChecklistItem, { type: 'custom' }>) => Promise<void>, pendingAction?: ArchiveAction,
    approvalIsCurrent = async (expected: MailSnapshot) => isDeepStrictEqual((await readMail(target)).sources, expected.sources),
    options?: { deferred?: boolean; approval?: string; resume?: ChecklistProgress; includeEventSourceLink?: true;
      checkpoint?: (progress: ChecklistProgress) => void }): Promise<Outcome> {
    // Routing creates the contact too, so a selected contact row is covered by the route.
    const routing = selected.some(row => row.type === 'route');
    const ordered = executionOrder.flatMap(type => selected.filter(row => row.type === type && !(routing && type === 'contact')));
    const covered = routing ? selected.filter(row => row.type === 'contact') : [];
    const results = new Map<string, ItemResult>([...ordered, ...covered].map(row => [row.id, { id: row.id, label: row.label, type: row.type, status: 'not_run', sentence: 'Not run.' }]));
    const explicit = ordered.find(row => row.draftEnvelope);
    const durable = Boolean(explicit);
    const resume = durable ? options?.resume : undefined;
    for (const result of resume?.items ?? []) results.set(result.id, result);
    const done = (row: PreparedItem, sentence: string) => results.set(row.id, { id: row.id, label: row.label, type: row.type, status: 'done', sentence });
    const anchor = current.sources.find(row => row.emailId === target.anchorId)!;
    const replyAnchor = { accountId: anchor.accountId, emailId: anchor.emailId };
    // A conditional write that reports a change before anything was confirmed re-prepares the card.
    const nothingWritten = () => ![...results.values()].some(entry => entry.status === 'done' || entry.status === 'pending' || entry.draft);
    let archiveSource = resume?.archiveSource ?? current;
    let owner: { kind: 'area' | 'project'; source: string; id: string } | undefined;
    let projectRequest: string | undefined;
    let actionRequest: string | undefined;
    const approval = options?.approval ?? randomUUID();
    const archiveGtd: ArchiveGtd[] = [];
    let gtdAccepted = false;
    let gtdDelivery: GtdDelivery | undefined;
    let stage = 'preflight';
    const write = async <T>(work: () => Promise<T>) => { signal.throwIfAborted(); return work(); };
    let active: PreparedItem | undefined;
    let archiveHeld = false;
    let archived = resume?.archive?.confirmed ?? 0;
    let draftRequested = resume?.draftRequested;
    const checkpoint = () => options?.checkpoint?.({ items: [...results.values()], current: active?.id,
      ...(gtdDelivery ? { gtdDelivery } : {}),
      ...(durable ? { archiveSource } : {}),
      ...(draftRequested ? { draftRequested } : {}),
      ...(stage === 'archive' ? { archive: { confirmed: archived, total: archiveSource.sources.length } } : {}) });
    const rememberGtd = (row: PreparedItem, requestId: string) => {
      const policy = gtdArchivePolicy(row.item);
      const handoff = durable && (row.item.type === 'draft' || row.item.type === 'action') && row.item.archiveAfterGtd === undefined;
      if (policy !== 'accepted' && !handoff) archiveGtd.push({ requestId, rowId: row.id });
      gtdAccepted = true;
    };
    const submitGtd = async (row: PreparedItem, delivery: GtdDelivery) => {
      gtdDelivery = delivery;
      checkpoint();
      const state = await deliverGtd(delivery, signal);
      if (durable && state === 'unconfirmed') throw new RetryDelivery();
      if (state !== 'unconfirmed') gtdDelivery = undefined;
      if (state !== 'accepted') {
        archiveHeld = true;
        const saved = delivery.draftId ? 'The draft is saved. ' : '';
        throw new Stop(saved + (state === 'rejected' ? 'GTD rejected the request.' : 'GTD did not confirm receipt of the request.'));
      }
      rememberGtd(row, delivery.input.requestId);
      if (delivery.draftId) results.set(row.id, { id: row.id, label: row.label, type: row.type, status: 'needs_you',
        sentence: 'Saved in Fastmail Drafts. GTD accepted the action update.', nextStep: 'Review and send the reply in Fastmail Drafts.' });
      checkpoint();
      return delivery.input.requestId;
    };
    const addAction = (row: PreparedItem, target: ReturnType<typeof reference>, item: Action, afterProject?: string) =>
      submitGtd(row, { method: 'addAction', input: { requestId: gtdRequestId(approval, row.id), target,
        text: actionText(item), contexts: item.context ? [item.context] : [], ...(afterProject ? { afterProject } : {}) } });
    const ensureNoReply = async () => {
      const trace = await traceReply(mail, anchor);
      if (trace.incomplete || trace.sent.length || trace.drafts.length) throw new Stop('A reply or draft already exists, or the check was incomplete. Check Fastmail.', true);
    };
    async function saveDurableDraft(row: PreparedItem, item: Draft) {
      const prior = results.get(row.id)!;
      if (prior.draft) return prior.draft;
      if (!row.draftEnvelope || !row.proof) throw new Stop('Review could not verify the approved draft.', true);
      if (!draftRequested) {
        const stillCurrent = await approvalIsCurrent(current).catch(() => { throw new RetryDelivery(); });
        if (!stillCurrent) throw new Stop('The approved conversation changed before the draft was requested.');
        draftRequested = true;
        checkpoint();
      }
      const requestId = gtdRequestId(approval, 'fastmail:' + row.id);
      const draft = draftInput(target, anchor, item, row.draftEnvelope.from);
      const accepted = await write(() => verificationMail('saveReplyDraft', { requestId, draft, proof: row.proof! }, gtdAcceptance, signal))
        .catch(error => {
          if (['invalid_input', 'forbidden', 'unknown_method'].includes(rpcFailure(error))) return 'rejected' as const;
          throw new RetryDelivery();
        });
      if (accepted !== 'accepted') throw new Stop('Fastmail did not accept the approved draft. Check the conversation.');
      const saved = await write(() => verificationMail('inspectReplyDraft', { requestId }, savedDraft, signal)).catch(() => { throw new RetryDelivery(); });
      if (saved.state === 'pending') throw new RetryDelivery();
      if (saved.state !== 'confirmed') throw new Stop('Fastmail could not confirm the draft. Check Fastmail Drafts.');
      const url = new URL(saved.draft.url);
      if (saved.draft.threadId !== target.conversationId || url.searchParams.get('u') !== anchor.accountId.slice(1) ||
          url.pathname.split('/').at(-1) !== saved.draft.threadId + '.' + saved.draft.emailId)
        throw new Stop('Fastmail could not verify the draft link in this conversation.');
      results.set(row.id, { ...prior, draft: saved.draft, sentence: 'Saved as an unsent draft.' });
      checkpoint();
      return saved.draft;
    }
    try {
      if (!resume && explicit?.item.type === 'draft') {
        const input = draftInput(target, anchor, explicit.item, explicit.draftEnvelope?.from);
        const state = await verificationMail('prepareReplyDraft', input, readyDraft, signal).catch(() => { throw new RetryDelivery(); });
        if (state.state === 'unavailable') throw new RetryDelivery();
        if (state.state !== 'ready' || state.proof !== explicit.proof || !isDeepStrictEqual(state.envelope, explicit.draftEnvelope))
          throw new Stop('The approved reply evidence changed.', true);
      } else if (!resume && ordered.some(row => row.type === 'draft')) {
        await ensureNoReply();
      }
      for (const row of ordered) {
        const item = row.item;
        const previous = results.get(row.id)!;
        if (durable && previous.status !== 'not_run') {
          const requestId = gtdRequestId(approval, row.id);
          if (item.type === 'project') {
            projectRequest = requestId;
            owner = { kind: 'project', source: item.area.source, id: item.expectedId };
          }
          if (item.type === 'action') actionRequest = requestId;
          if (previous.status === 'done' && gtdArchivePolicy(item)) rememberGtd(row, requestId);
          if (previous.status === 'pending' && item.type === 'custom' && item.operation.kind === 'follow_up') archiveHeld ||= item.operation.blocksArchive;
          continue;
        }
        active = row;
        stage = row.type;
        checkpoint();
        if (item.type === 'project') {
          projectRequest = await submitGtd(row, { method: 'requestProjectCreation', input: {
            requestId: gtdRequestId(approval, row.id), area: { source: item.area.source, id: item.area.id },
            projectId: item.expectedId, name: item.title,
          } });
          owner = { kind: 'project', source: item.area.source, id: item.expectedId };
          done(row, 'GTD accepted the request to create ' + item.title + '.');
        } else if (item.type === 'action') {
          owner ??= reference(item.target);
          actionRequest = await addAction(row, owner, item, projectRequest);
          done(row, 'GTD accepted the action for ' + (projectRequest ? 'the new project' : item.target.title) + '.');
        } else if (item.type === 'draft') {
          if (!actionRequest) throw new Stop('The draft needs the GTD action.', true);
          if (item.cc) {
            const saved = await saveDurableDraft(row, item);
            stage = 'set_in_progress';
            await submitGtd(row, { method: 'changeAction', input: {
              requestId: gtdRequestId(approval, row.id), action: { addedBy: actionRequest }, status: 'in_progress',
            } });
            archiveSource = await afterDraft(target, current, saved.emailId).catch(error => { if (error instanceof Stop) throw error; throw new RetryDelivery(); });
            results.set(row.id, { ...results.get(row.id)!, status: 'done', draft: saved, sentence: 'Saved as an unsent draft. GTD accepted the action update.' });
          } else {
            await ensureNoReply();
            const result = await write(() => mail('inboxZeroReplyDraft', { ...replyAnchor, identity: anchor.identity, body: item.body },
              z.object({ confirmedDraftId: mailId.nullable(), outcome: z.enum(['confirmed', 'not_dispatched', 'uncertain']) })));
            if (result.outcome !== 'confirmed' || !result.confirmedDraftId) throw new Stop('The draft could not be confirmed. Check Fastmail Drafts before trying again.');
            results.set(row.id, { id: row.id, label: row.label, type: row.type, status: 'needs_you',
              sentence: 'Saved in Fastmail Drafts. The action update has yet to be submitted.',
              nextStep: 'Review and send the reply in Fastmail Drafts.' });
            stage = 'set_in_progress';
            await submitGtd(row, { method: 'changeAction', draftId: result.confirmedDraftId,
              input: { requestId: gtdRequestId(approval, row.id), action: { addedBy: actionRequest }, status: 'in_progress' } });
            archiveSource = await afterDraft(target, current);
          }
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
        } else if (item.type === 'custom' && item.operation.kind === 'add_action') {
          if (row.validation !== 'verified') throw new Stop('The custom action could not be verified.');
          const action = customAction(item)!;
          const state = await checkGtd(verificationGtd, [item]);
          if (!state?.valid(action.target)) throw new Stop('The custom GTD destination changed.', true);
          if (action.context) {
            const contexts = await verificationGtd('listContexts', null, contextCatalog);
            if (contexts.source !== action.target.source || !contexts.names.includes(action.context))
              throw new Stop('The custom GTD context changed.', true);
          }
          await addAction(row, reference(action.target), action);
          done(row, 'GTD accepted the action for ' + action.target.title + '.');
        } else if (item.type === 'custom' && item.operation.kind === 'follow_up') {
          if (row.validation !== 'verified' || !handoff) throw new Stop('The follow-up could not be started.');
          archiveHeld ||= item.operation.blocksArchive;
          await write(() => handoff(item));
          results.set(row.id, { id: row.id, label: row.label, type: row.type, status: 'pending', sentence: 'Follow-up dispatched to the BB conversation.' });
        } else {
          if (item.type === 'custom' && row.validation !== 'verified') throw new Stop('The custom action could not be verified.');
          const context = { accountId: anchor.accountId, emailId: anchor.emailId, url: current.mail.message.url,
            subject: current.mail.message.subject, sender: current.mail.sender, name: row.name, ticket: ticketSource(item, target, current) };
          let providerRow = row;
          if (item.type === 'custom' && item.operation.kind === 'link_conversation') {
            const projects = await checkGtd(verificationGtd, [item]);
            if (!projects?.listed.projects.complete || !projects.valid(item.operation.project))
              throw new Stop('The custom project destination changed.', true);
            providerRow = { ...row, item: { type: 'correspondence', recommended: false, project: item.operation.project } };
            await items.verify(providerRow, context);
            if (!providerRow.available) throw new Stop('The custom project link changed.', true);
          }
          const project = correspondenceProject(providerRow.item);
          const outcome = await items.run(providerRow, context, signal, item.type === 'event' && options?.includeEventSourceLink)
            .catch(async (error): Promise<RowOutcome> => {
              if (!project || signal.aborted || !(error instanceof Stop) || error.diagnostic?.outcome !== 'unconfirmed')
                throw error;
              const evidence = await items.inspectCorrespondence(providerRow.item, context.url, error.diagnostic.operationId, signal);
              if (evidence !== 'linked' || signal.aborted) throw error;
              return { sentence: 'Linked to ' + project.title + '.' };
            });
          if (outcome.needsYou) results.set(row.id, { id: row.id, label: row.label, type: row.type, status: 'needs_you', sentence: outcome.sentence });
          else done(row, outcome.sentence);
          if (project) {
            checkpoint();
            signal.throwIfAborted();
            const currentApproval = await approvalIsCurrent(archiveSource).catch(() => null);
            signal.throwIfAborted();
            if (!currentApproval) {
              archiveHeld = true;
              throw new Stop(currentApproval === null
                ? 'Review confirmed the project link but could not recheck the approved email.'
                : 'Review confirmed the project link. The approved checklist or email changed before archiving.');
            }
          }
          for (const contact of row.type === 'route' ? covered : []) done(contact, 'Added with the ' + (row.item as { group: string }).group + ' routing.');
        }
        active = undefined;
        checkpoint();
      }
      active = undefined;
      stage = 'archive_preflight';
      if (pendingAction) {
        archiveHeld = true;
        throw new Stop('This earlier approval requires a GTD save. Check GTD before archiving.');
      }
      if (!nothingWritten() && !ordered.some(row => row.type === 'draft')) {
        const latest = await readMail(target);
        if (!isDeepStrictEqual(latest.sources, current.sources)) throw new Stop('The email changed before archiving.');
        archiveSource = latest;
      }
      if (archiveGtd.length) {
        const state = await checkGtdArchive(archiveGtd, signal);
        if (durable && state === 'pending') throw new RetryDelivery();
        if (state !== 'applied') return { archiveSource, archiveGtd, result: {
          status: 'needs_you', archiveHeld: true, items: [...results.values()],
          ...(state === 'needs_attention' ? { archiveState: 'not_run' as const } : {}),
          sentence: state === 'needs_attention' ? 'A required GTD change needs attention. Check GTD before archiving.'
            : 'Archive is waiting for GTD to apply the approved changes.',
        } };
      }
      if (archiveHeld) return { archiveSource, result: { status: 'needs_you', archiveHeld: true, items: [...results.values()],
        sentence: 'Archive is waiting for the approved follow-up.' } };
      if (!resume?.archive && (options?.deferred || gtdAccepted) && !await approvalIsCurrent(archiveSource).catch(error => {
        if (durable) throw new RetryDelivery();
        throw error;
      })) {
        archiveHeld = true;
        throw new Stop('The approved conversation changed before archiving.');
      }
      stage = 'archive';
      checkpoint();
      for (const { version, ...row } of archiveSource.sources.slice(archived)) {
        signal.throwIfAborted();
        const input = { ...row, removeMailboxIds: [target.mailboxId], threadVersion: version };
        const readBack = resume?.archive && await mail('archive', { ...input, reconcile: true }, archiveResult, signal)
          .catch(() => { throw new RetryDelivery(); });
        const outcome = readBack === 'confirmed' ? readBack : await mail('archive', input, archiveResult, signal).catch(error => {
          if (durable) throw new RetryDelivery();
          throw error;
        });
        if (durable && (outcome === 'retryable' || outcome === 'uncertain')) throw new RetryDelivery();
        if (outcome === 'changed' && !archived && nothingWritten()) return { changed: true };
        if (outcome !== 'confirmed') throw new Stop(archived ? 'Archived ' + archived + ' of ' + archiveSource.sources.length +
          ' emails. Check Fastmail before trying again.' : 'The archive could not be confirmed. Check Fastmail before trying again.');
        archived++;
        checkpoint();
      }
      const rows = [...results.values()];
      const finished = ordered.filter(row => {
        const result = results.get(row.id)!;
        return result.status === 'done' || row.type === 'draft' && Boolean(result.nextStep);
      }).map(row => {
        const type = customAction(row.item) ? 'action' : row.type;
        const applied = archiveGtd.some(command => command.rowId === row.id);
        if (applied && type === 'project') return 'created the GTD project';
        if (applied && type === 'action') return 'added the GTD action';
        return completed[type];
      });
      const sentence = list([...finished, archived === 1 ? 'archived the email' : 'archived ' + archived + ' emails']);
      const open = rows.filter(row => row.status === 'needs_you' || row.status === 'pending');
      const handoffs = open.filter(row => row.status === 'needs_you' && !row.nextStep)
        .map(row => ' ' + row.label + ': ' + row.sentence).join('').slice(0, 250);
      return { result: { status: open.length ? 'needs_you' : 'done', items: rows, archiveState: 'confirmed',
        sentence: sentence[0].toUpperCase() + sentence.slice(1) + '.' + handoffs } };
    } catch (error) {
      if (error instanceof RetryDelivery) return { retry: true };
      if (error instanceof Stop && error.unchanged && nothingWritten()) return { changed: true };
      const diagnostic = error instanceof Stop ? error.diagnostic : undefined;
      if (diagnostic) diagnose('correspondence_' + diagnostic.stage,
        diagnostic.code + ' outcome=' + diagnostic.outcome + ' operationId=' + diagnostic.operationId);
      else diagnose('checklist_' + stage, 'unverified');
      const sentence = error instanceof Stop ? error.sentence : signal.aborted
        ? 'Review stopped before this could be confirmed. Check the effects before trying again.'
        : 'This could not be confirmed. Check the effects before trying again.';
      const eventId = error instanceof Stop ? error.eventId : undefined;
      if (active) results.set(active.id, { ...results.get(active.id)!, status: 'needs_you', sentence,
        ...(diagnostic ? { diagnostic } : {}), ...(eventId ? { eventId } : {}) });
      return { archiveSource, result: { status: 'needs_you', items: [...results.values()], archiveState: stage === 'archive' ? archived ? 'partial' : 'unconfirmed' : 'not_run',
        ...(durable || archiveHeld || diagnostic || archiveGtd.length ? { archiveHeld: true as const } : {}),
        sentence: sentence + (stage === 'archive' ? '' : ' The email was not archived.') } };
    }
  }

  return { readMail, readRelated, readContactProof, readReplyContext, unsubscribeEvidence: items.unsubscribeEvidence, inspectCorrespondence: items.inspectCorrespondence, prepare, execute, checkGtdArchive, deliverGtd };
}
