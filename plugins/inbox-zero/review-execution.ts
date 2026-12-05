import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { bodyUnavailable, mailCard, mailId, proposal, type ChoiceId } from './deck-contract.ts';
import { ReviewCheckError, reviewCheck } from './review-diagnostics.ts';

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
const contactState = z.object({ email: z.email(), contact: z.object({}).nullable(), available: z.boolean(), proof: hash });
const contactResult = z.object({ state: z.enum(['changed', 'confirmed', 'failed', 'uncertain']) });
type RpcInput = Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>;
type Call = <T extends z.ZodType>(method: string, input: RpcInput, schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
type Proposal = z.infer<typeof proposal>;
type MailTarget = { accountId: string; mailboxId: string; conversationId: string; emailIds: string[]; anchorId: string };
export type MailSnapshot = { mail: z.infer<typeof mailCard>; sources: z.infer<typeof source>[] };
export type Approval = { proposal: Proposal; selected: ChoiceId[]; source: MailSnapshot; contactProof?: string };
const noWrite = { status: 'needs_you', sentence: 'Could not verify the approved targets. Check the conversation before trying again.' } as const;

function reference({ kind, source, id }: NonNullable<Proposal['area'] | Proposal['project']>) {
  return { kind, source, id };
}

function sameSources(previous: MailSnapshot, current: MailSnapshot) {
  return isDeepStrictEqual(previous.sources, current.sources);
}

function excerpt(text: string) {
  return text.trim().replace(/\s+/gu, ' ').slice(0, 560);
}

export function reviewExecution(mail: Call, gtd: Call, diagnose: (stage: string, reason: string) => void,
  verificationMail = mail, verificationGtd = gtd) {
  async function readContactProof(accountId: string, { mail: original }: MailSnapshot, signal?: AbortSignal) {
    if (!original.sender) return;
    const state = await verificationMail('inboxZeroRouteState', { accountId, emailId: original.message.id }, contactState, signal);
    if (state.email.toLowerCase() !== original.sender.toLowerCase()) throw new Error('Contact sender changed');
    if (state.available && !state.contact) return state.proof;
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
    if (!detail.messages.length) throw new ReviewCheckError('conversation_evidence', detail.bodyUnavailable ?? 'no_readable_body', anchor.emailId);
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
    const { messages, coverage, sender, bodyUnavailable: unavailable } = detail;
    const prepare = ({ text, ...message }: (typeof messages)[number]) => ({ ...message, excerpt: excerpt(text) });
    const body = messages.find(row => row.id === anchor.emailId);
    const card = mailCard.safeParse({
      message: { ...metadata.original, excerpt: excerpt(body?.text ?? ''), ...(body?.partial ? { partial: true } : {}) },
      ...(sender ? { sender } : {}), total: coverage.total, incomplete: coverage.incomplete || coverage.total > 13,
      ...(unavailable ? { bodyUnavailable: unavailable } : {}),
      context: messages.filter(row => row.id !== anchor.emailId).slice(-12).map(prepare),
    });
    if (!card.success) throw new ReviewCheckError('card_evidence', 'invalid_response', anchor.emailId);
    return { sources, mail: card.data };
  }

  async function checkTargets(value: Proposal, selected?: ChoiceId[], preparing = false) {
    const read: Call = preparing ? (method, input, schema) =>
      reviewCheck(method, () => verificationGtd(method, input, schema)) : gtd;
    const { area, project, action, create } = value;
    const creating = create && (!selected || selected.includes('project'));
    const capturing = action && (!selected || selected.includes('action'));
    const targets = selected ? [creating ? area : capturing ? value[action.destination] : undefined] : [area, project];
    if (!targets.some(Boolean)) return;
    const listed = await read('browseInventory', { includeAreas: targets.some(target => target?.kind === 'area'), fresh: true }, inventory);
    for (const target of targets) {
      if (!target) continue;
      const group = target.kind === 'area' ? listed.areas : listed.projects;
      const records = target.kind === 'area' ? listed.areas?.areas : listed.projects.projects;
      const route = target.href.split('/').at(-1)!;
      const expected = Buffer.from(JSON.stringify([target.source, target.id])).toString('base64url');
      if (group?.source.id !== target.source || !records?.some(row => row.id === target.id && row.title === target.title) ||
          route !== expected || !target.href.startsWith(target.kind === 'area' ? '/plugins/gtd/areas/' : '/plugins/gtd/projects/'))
        throw new ReviewCheckError('gtd_target', 'target_mismatch');
    }
    const { scope, obsidian } = listed.projects.source;
    const projectFolder = [obsidian?.root, scope].filter(Boolean).join('/');
    if (creating &&
        (!listed.projects.complete || area?.source !== listed.projects.source.id ||
          create.expectedId !== projectFolder + '/' + create.title + '.md' ||
          listed.projects.projects.some(item => item.id === create.expectedId || item.title === create.title))) {
      throw new ReviewCheckError('project_destination', 'destination_mismatch');
    }
    if (capturing && action.context) {
      const contexts = await read('listContexts', null, z.object({ source: z.string(), names: z.array(z.string()) }));
      if (contexts.source !== value[action.destination]?.source || !contexts.names.includes(action.context)) {
        throw new ReviewCheckError('gtd_context', 'context_mismatch');
      }
    }
    if (action && !selected) {
      await read('readNoteActions', reference(value[action.destination]!), noteActions);
    }
  }

  async function afterDraft(target: MailTarget, before: MailSnapshot, confirmedDraftId: string) {
    const after = await readMail(target);
    if (sameSources(before, after)) return after;
    const { mail } = after;
    const old = before.mail;
    const { context } = mail;
    if (mail.incomplete || old.incomplete || mail.total !== old.total + 1 ||
        !context.some(message => message.id === confirmedDraftId) ||
        !isDeepStrictEqual(context.filter(message => message.id !== confirmedDraftId), old.context) ||
        !isDeepStrictEqual(mail.message, old.message) ||
        !isDeepStrictEqual(after.sources.map(({ version: _, ...row }) => row), before.sources.map(({ version: _, ...row }) => row))) {
      throw new Error('Mail changed after the draft');
    }
    return after;
  }

  async function execute(target: MailTarget, approved: Approval, signal: AbortSignal, evidenceCurrent = () => true) {
    const { proposal: value, selected, source: before, contactProof } = approved;
    const addContact = selected.includes('contact');
    let stage = 'preflight';
    let savedProject = false, savedAction = false, savedDraft = false, inProgress = false, savedContact = false, archived = 0;
    let contactProblem = 'Could not verify the Fastmail contact choice.';
    try {
      const current = await readMail(target);
      if (!sameSources(before, current)) return { changed: true } as const;
      if (addContact) {
        stage = 'contact_preflight';
        signal.throwIfAborted();
        if (!contactProof || current.mail.sender !== before.mail.sender ||
            await readContactProof(target.accountId, current, signal) !== contactProof) return { changed: true } as const;
      }
      stage = 'preflight';
      await checkTargets(value, selected);
      const create = selected.includes('project') ? value.create! : undefined;
      const action = selected.includes('action') ? value.action! : undefined;
      const draft = selected.includes('draft') ? value.draft! : undefined;
      let owner = action && !create ? reference(value[action.destination]!) : undefined;
      let actions = owner ? await gtd('readNoteActions', owner, noteActions) : undefined;
      const { accountId, emailId, identity } = current.sources.find(row => row.emailId === target.anchorId)!;
      const replyAnchor = { accountId, emailId };
      if (draft) {
        const { source: reply } = await mail('inboxZeroReplySource', replyAnchor, replySource);
        if (reply.identity !== identity) return { changed: true } as const;
        const trace = await mail('inboxZeroReplyTrace', { ...replyAnchor, identity, since: reply.receivedAt }, replyTrace);
        if (trace.incomplete || trace.sent.length || trace.drafts.length) return { report: noWrite };
      }
      if (!evidenceCurrent()) return { changed: true } as const;
      if (create) {
        stage = 'project';
        signal.throwIfAborted();
        const { source, id } = value.area!;
        const result = await gtd('inboxZeroCreateProject', {
          source, id, name: create.title, expectedId: create.expectedId, operationId: randomUUID(),
          links: [current.mail.message.url],
        }, z.object({ state: z.enum(['created', 'exists', 'blocked', 'uncertain']), id: z.string().optional() }));
        if (result.state !== 'created' || result.id !== create.expectedId) throw new Error('Project creation unverified');
        savedProject = true;
        const listed = await gtd('browseInventory', { includeAreas: false, fresh: true }, inventory);
        if (listed.projects.source.id !== source || !listed.projects.projects.some(row =>
          row.id === result.id && row.title === create.title && (row.areaIds ?? [row.areaId]).includes(id)))
          throw new Error('Project read-back unverified');
        if (action) {
          owner = { kind: 'project', source, id: result.id };
          actions = await gtd('readNoteActions', owner, noteActions);
        }
      }
      const actionText = action ? action.title + (action.due ? ' 📅 ' + action.due : '') : '';
      const expected = actionText + (action?.context ? ' [[Contexts/' + action.context + ']]' : '');
      let line: number | undefined;
      if (action && owner && actions) {
        stage = 'capture';
        if (actions.actions.some(item => item.text === expected)) {
          if (!savedProject) return { changed: true } as const;
          throw new Error('Action already exists');
        }
        signal.throwIfAborted();
        const result = await gtd('changeNoteAction', { ...owner, operationId: randomUUID(),
          change: { operation: 'add', text: actionText, version: actions.version, contexts: action.context ? [action.context] : [] },
        }, change);
        if (result.outcome === 'not_saved' && result.reason === 'changed' && !savedProject) return { changed: true } as const;
        if (result.outcome !== 'saved_locally_pending_sync') throw new Error('Action save unverified');
        actions = await gtd('readNoteActions', owner, noteActions);
        const matched = actions.actions.filter(item => item.text === expected && item.status === 'todo');
        if (matched.length !== 1) throw new Error('Action read-back unverified');
        line = matched[0].line;
        savedAction = true;
      }
      let archiveSource = await readMail(target);
      if (!sameSources(current, archiveSource)) {
        if (!savedProject && !savedAction) return { changed: true } as const;
        throw new Error('Mail changed after capture');
      }
      if (draft && owner && actions && line !== undefined) {
        stage = 'draft';
        signal.throwIfAborted();
        const result = await mail('inboxZeroReplyDraft', { ...replyAnchor, identity, body: draft.body },
          z.object({ confirmedDraftId: mailId.nullable(), outcome: z.enum(['confirmed', 'not_dispatched', 'uncertain']) }));
        if (result.outcome !== 'confirmed' || !result.confirmedDraftId) throw new Error('Reply draft unverified');
        savedDraft = true;
        stage = 'set_in_progress';
        signal.throwIfAborted();
        const edited = await gtd('changeNoteAction', { ...owner, operationId: randomUUID(),
          change: { operation: 'edit', line, version: actions.version, status: 'in_progress' },
        }, change);
        if (edited.outcome !== 'saved_locally_pending_sync') throw new Error('Action state unverified');
        const updated = await gtd('readNoteActions', owner, noteActions);
        if (updated.actions.filter(item => item.text === expected && item.status === 'in_progress').length !== 1)
          throw new Error('Action state read-back unverified');
        inProgress = true;
        archiveSource = await afterDraft(target, current, result.confirmedDraftId);
      }
      stage = 'archive_preflight';
      if (action && owner) {
        const verified = await gtd('readNoteActions', owner, noteActions);
        if (verified.actions.filter(item => item.text === expected && item.status === (draft ? 'in_progress' : 'todo')).length !== 1)
          throw new Error('Capture changed before archiving');
      }
      if (addContact) {
        if (!savedProject && !savedAction && !evidenceCurrent()) return { changed: true } as const;
        stage = 'contact';
        signal.throwIfAborted();
        contactProblem = 'The Fastmail contact save could not be confirmed. Check Contacts before trying again.';
        const outcome = await verificationMail('inboxZeroRouteWrite', {
          accountId, emailId, expected: contactProof!,
          name: value.sender?.address.toLowerCase() === current.mail.sender?.toLowerCase()
            ? value.sender?.name ?? current.mail.sender! : current.mail.sender!,
        }, contactResult, signal);
        if (outcome.state === 'changed' && !savedProject && !savedAction) return { changed: true } as const;
        if (outcome.state === 'changed') contactProblem = 'The Fastmail contact choice changed before it could be applied.';
        if (outcome.state === 'failed') contactProblem = 'Fastmail could not save the contact.';
        if (outcome.state !== 'confirmed') throw new Error('Contact unverified');
        savedContact = true;
      }
      stage = 'archive';
      for (const row of archiveSource.sources) {
        if (!archived && !savedProject && !savedAction && !savedContact && !evidenceCurrent()) return { changed: true } as const;
        signal.throwIfAborted();
        const outcome = await mail('inboxZeroArchive', { ...row, expectedMailboxIds: [target.mailboxId],
          filing: 'review', operationId: randomUUID(), reconcile: false }, archiveResult);
        if (outcome === 'changed' && !archived && !savedProject && !savedAction && !savedContact) return { changed: true } as const;
        if (outcome !== 'confirmed') throw new Error('Archive unverified');
        archived++;
      }
      const effects = [savedProject && 'created the GTD project', savedAction && 'captured the GTD action',
        inProgress && 'marked the action In progress', savedDraft && 'saved the Fastmail reply draft',
        savedContact && 'added the sender to Fastmail Contacts', archived === 1 ? 'archived the email' : 'archived ' + archived + ' emails']
        .filter(effect => typeof effect === 'string');
      const summary = new Intl.ListFormat('en', { type: 'conjunction' }).format(effects);
      return { report: { status: 'done', sentence: summary[0].toUpperCase() + summary.slice(1) + '.' } } as const;
    } catch {
      diagnose('checklist_' + stage, 'unverified');
      const effects = [savedProject && 'project created', savedAction && 'action captured',
        savedDraft && 'draft saved', inProgress && 'action marked In progress', savedContact && 'Fastmail contact added',
        archived > 0 && ('archived ' + archived + ' of ' + target.emailIds.length + ' reviewed emails')].filter(Boolean).join(', ');
      const problem = stage.startsWith('contact') ? contactProblem + ' Archive was skipped.'
        : stage === 'archive' ? 'The archive could not be confirmed. Check Fastmail before trying again.'
        : effects ? 'Check the remaining work before trying again.' : noWrite.sentence;
      return { report: { status: 'needs_you', sentence: (effects ? 'Verified changes include ' + effects + '. ' : '') + problem } } as const;
    }
  }

  return { readMail, readRelated, readContactProof, checkTargets, execute };
}
