import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  type commandCard, type commandChoice, type commandDetails, type commandReceipt, type commandRef,
  type commandSelection, type ProviderCommand,
} from './command-contract.ts';
import { reviewPosition } from './review-navigation.ts';
import { isAccountUpdate, subscriptionOwnsSource } from './subscriptions.ts';
import { calendarReferenceBlocked } from './reference-calendar.ts';
import { replyOwnsSource } from './reply.ts';
import type { ArchivePlan, Decision, MailSource, Original, ReviewData, ReviewStore } from './review-state.ts';
import type { ReviewPorts } from './review.ts';

export type Choice = z.infer<typeof commandChoice>;
type Ref = z.infer<typeof commandRef>;
type Selection = z.infer<typeof commandSelection>;
export type Card = z.infer<typeof commandCard>;
export type Details = z.infer<typeof commandDetails>;
export type Receipt = z.infer<typeof commandReceipt>;
export type ScopeEvidence = { accountId: string; emailId: string; mailboxId: string; originals: Original[]; decision?: Decision };
type Parameters = { [key: string]: string | number | boolean | null | undefined | Parameters | Array<string | number | Parameters> };
export type WritePlan = {
  kind: ProviderCommand['kind'];
  input: Parameters;
  archive?: ArchivePlan;
  resource: string;
  expectedHash?: string;
  providerPlanId?: string;
  resultId?: string;
  resultHash?: string;
};
export type Resolution = { card: Omit<Card, 'key' | 'kind'>; plan?: WritePlan };
export type CommandWork = {
  accountId: string; emailId: string; ref: Ref; key: string;
  approved: Details; plan: WritePlan;
  receipt: Receipt;
};
export type CommandPorts = {
  routing(scope: ScopeEvidence): Promise<ProviderCommand[]>;
  resolve(scope: ScopeEvidence, draft: ProviderCommand, choice?: Choice): Promise<Resolution>;
  prepare?(plan: WritePlan): Promise<boolean>;
  write(plan: WritePlan, operationId: string): Promise<Receipt['state']>;
  check(plan: WritePlan, operationId: string): Promise<{ state: Receipt['state']; evidence: unknown }>;
};
type Lock = <T>(work: () => T | Promise<T>) => Promise<T>;

export function commandDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_key, row) => row && typeof row === 'object' && !Array.isArray(row)
    ? Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))) : row)).digest('hex');
}
const key = (id: string) => 'mail:' + id;
const pending = (receipt: Receipt) => receipt.state === 'pending' || receipt.state === 'uncertain';
const sourceOf = (data: ReviewData, accountId: string, id: string) => data.sources[key(accountId)]?.[key(id)];
const sourceLink = (data: ReviewData, accountId: string, id: string) => sourceOf(data, accountId, id)?.originals?.find(mail => mail.id === id);
const label = (draft: ProviderCommand) => ({
  add_action: 'Create action', edit_action: 'Update action', create_project: 'Create project', project_status: 'Change project status',
  attach_email: 'Attach conversation to project', create_event: 'Create calendar event', update_event: 'Update calendar event',
  update_reference: 'Update Obsidian reference', archive: 'Archive', create_contact: 'Create contact', route_sender: 'Route future mail',
})[draft.kind];

export function reviewCommandService(store: ReviewStore, lock: Lock,
  review: Pick<ReviewPorts, 'readSource' | 'readOriginal' | 'diagnose'>, providers: CommandPorts) {
  function current(data: ReviewData, ref: Ref) {
    const scope = data.selected;
    const current = reviewPosition(data).current;
    if (!scope || !current || data.navigation?.scouting || data.batch !== 'ready') throw new Error('Open the current Inbox Zero review item.');
    const item = ref.id ? data.decisions[ref.id] : undefined;
    if (ref.id ? !item || item.revision !== ref.revision || item.superseded || current.kind !== 'finding' ||
        current.decision.id !== ref.id || !item.sourceIds.includes(ref.emailId) : current.kind === 'finding' || current.emailId !== ref.emailId)
      throw new Error('The review item changed. Refresh and review the current selection.');
    const owner = sourceOf(data, scope.accountId, ref.emailId);
    if (!owner?.commandReview && !item?.commands) throw new Error('Open a round with command review available.');
    const ids = [...new Set([ref.emailId, ...(item?.sourceIds ?? []), ...(owner?.conversationIds ?? [])])];
    const originals = ids.flatMap(id => {
      const original = sourceLink(data, scope.accountId, id);
      return original ? [original] : [];
    });
    if (!originals.some(mail => mail.id === ref.emailId)) throw new Error('The verified original is unavailable.');
    return { ...scope, emailId: ref.emailId, originals, decision: item };
  }
  function blocked(data: ReviewData, scope: ScopeEvidence, id: string) {
    const source = sourceOf(data, scope.accountId, id);
    if (subscriptionOwnsSource(source) || calendarReferenceBlocked(data, scope.accountId, [id]) || replyOwnsSource(data, scope.accountId, [id]))
      return true;
    if ([source?.archive, source?.paperwork, source?.standing].some(effect => effect && ['queued', 'pending', 'uncertain'].includes(effect.status))) return true;
    if (Object.values(data.captures).some(effect => ['pending', 'uncertain'].includes(effect.status) && Object.hasOwn(effect.versions, key(id)))) return true;
    return Object.values(data.commandOperations ?? {}).some(work => work.accountId === scope.accountId && pending(work.receipt) &&
      work.approved.originals.some(mail => mail.id === id));
  }
  async function proposals(data: ReviewData, scope: ScopeEvidence) {
    const owner = sourceOf(data, scope.accountId, scope.emailId);
    const inRound = new Set(data.navigation?.loaded ?? data.visible);
    const subscriptionItem = reviewPosition(data).current?.kind === 'subscription';
    const archive = subscriptionItem ? [] : scope.originals.filter(mail => inRound.has(mail.id) &&
      sourceOf(data, scope.accountId, mail.id)?.mailboxId === scope.mailboxId &&
      sourceOf(data, scope.accountId, mail.id)?.archive?.status !== 'confirmed')
      .map(mail => ({ kind: 'archive' as const, sourceIds: [mail.id] }));
    const subscription = owner?.subscription;
    const newsletter = Boolean(subscription?.candidate) && !isAccountUpdate(subscription?.original?.subject ?? '');
    const routeAllowed = !newsletter || ['discovered', 'open', 'kept'].includes(subscription!.status);
    const content = scope.decision?.commands ?? [];
    const offerRouting = routeAllowed && (!newsletter || subscriptionItem || (!scope.decision && !content.length));
    let routing: ProviderCommand[] = [];
    if (offerRouting) {
      try { routing = await providers.routing(scope); }
      catch {
        review.diagnose('commands_route_read', 'unavailable');
        routing = [{ kind: 'route_sender', group: 'Paperwork', sourceIds: [scope.emailId] },
          { kind: 'route_sender', group: 'Feed', sourceIds: [scope.emailId] }];
      }
    }
    if (newsletter) routing = routing.filter(command => command.kind !== 'route_sender' || command.group === 'Feed');
    const entries = [...content, ...routing, ...archive].map(draft => ({
      draft, key: commandDigest([scope.accountId, draft]),
    }));
    return [...new Map(entries.map(row => [row.key, row])).values()];
  }
  function keyDetails(scope: ScopeEvidence, draft: ProviderCommand, labelOverride?: string): Details {
    return { title: labelOverride ?? label(draft), fields: [], originals: scope.originals.filter(mail => draft.sourceIds.includes(mail.id)) };
  }
  async function inspectSources(data: ReviewData, scope: ScopeEvidence, draft: ProviderCommand) {
    const observations: MailSource[] = [];
    const content = !['archive', 'create_contact', 'route_sender'].includes(draft.kind);
    // A new reply anywhere in a cited conversation invalidates its proposed content write.
    const conversations = new Map<string, string>();
    for (const id of new Set([...draft.sourceIds, ...(content ? [scope.emailId] : [])])) {
      const stored = sourceOf(data, scope.accountId, id);
      const known = scope.originals.find(mail => mail.id === id);
      if (!known || !stored) throw new Error('The supporting original could not be verified.');
      const conversation = known.url.replace(/\.[A-Za-z0-9_-]+\?u=/, '?u=');
      if (content && stored.observedVersion && conversations.get(conversation) === stored.observedVersion) continue;
      const { original, sender: _sender, ...individual } = await review.readOriginal(scope.accountId, id);
      if (original.id !== id || original.url !== known.url || individual.accountId !== scope.accountId ||
          individual.emailId !== id || (stored.individualVersion && individual.identity !== stored.individualVersion))
        throw new Error('The supporting original changed.');
      const checkConversation = content || draft.kind === 'archive';
      const observed = checkConversation ? await review.readSource(scope.accountId, id) : individual;
      if (observed.accountId !== scope.accountId || observed.emailId !== id || observed.identity !== individual.identity ||
          (checkConversation && stored.observedVersion && stored.observedVersion !== observed.version))
        throw new Error('The email conversation changed. Review its current messages.');
      observations.push(observed);
      conversations.set(conversation, observed.version);
    }
    return observations;
  }
  async function resolve(data: ReviewData, scope: ScopeEvidence, entry: Awaited<ReturnType<typeof proposals>>[number], choice?: Choice) {
    const { draft, key: proposalKey } = entry;
    const details = keyDetails(scope, draft);
    const unavailable = (reason: string, state: Card['state'] = 'unavailable') => ({ card: { key: proposalKey, kind: draft.kind, details, state, reason } });
    if (details.originals.length !== draft.sourceIds.length) return unavailable('Supporting originals could not be verified.');
    const isDisposition = draft.kind === 'archive' || draft.kind === 'route_sender' || draft.kind === 'create_contact';
    const pendingWork = Object.values(data.commandOperations ?? {}).filter(work => work.accountId === scope.accountId && pending(work.receipt));
    const same = Object.values(data.commandOperations ?? {}).find(work => work.key === proposalKey &&
      (pending(work.receipt) || work.receipt.state === 'confirmed'));
    if (same) return { card: { key: proposalKey, kind: draft.kind, details: same.approved,
      state: (pending(same.receipt) ? 'awaiting_verification' : 'already_applied') as Card['state'] } };
    if (draft.kind === 'archive' && draft.sourceIds.some(id => blocked(data, scope, id))) return unavailable('Resolve pending work for this original before archiving.');
    if (!isDisposition && Object.values(data.captures).some(effect => ['pending', 'uncertain'].includes(effect.status) &&
        draft.sourceIds.some(id => Object.hasOwn(effect.versions, key(id)))))
      return unavailable('Verify the earlier GTD capture for this conversation.', 'awaiting_verification');
    if (!isDisposition && (scope.originals.some(mail => sourceOf(data, scope.accountId, mail.id)?.coverage?.incomplete) ||
        sourceOf(data, scope.accountId, scope.emailId)?.coverage?.incomplete))
      return unavailable('Conversation coverage is incomplete. Review the original messages before proposing a write.');
    const sub = sourceOf(data, scope.accountId, scope.emailId)?.subscription;
    if (draft.kind === 'route_sender' && sub?.candidate && !['discovered', 'open', 'kept'].includes(sub.status))
      return unavailable('Inspect the existing unsubscribe request before changing routing.');
    try {
      const seen = await inspectSources(data, scope, draft);
      const result = await providers.resolve({ ...scope, originals: details.originals }, draft, choice);
      if (result.plan && pendingWork.some(work => work.plan.resource === result.plan!.resource))
        return unavailable('Verify the earlier operation on this record.', 'awaiting_verification');
      return { ...result, card: { ...result.card, key: proposalKey, kind: draft.kind }, seen, draft };
    } catch {
      review.diagnose('commands_preview', 'unavailable');
      return unavailable('Fresh source or destination evidence is unavailable. Review the current email and connection.');
    }
  }
  async function preview(data: ReviewData, selection: Selection) {
    const scope = current(data, selection.ref);
    const available = await proposals(data, scope);
    const selected = await Promise.all(selection.choices.map(choice => {
      const entry = available.find(row => row.key === choice.key);
      if (!entry) throw new Error('The selected proposal changed. Refresh the review item.');
      return resolve(data, scope, entry, choice);
    }));
    if (selected.some(row => row.card.kind === 'archive') && selected.some(row => row.card.kind !== 'archive'))
      throw new Error('Review Archive separately after choosing the other writes.');
    if (selected.filter(row => row.card.kind === 'route_sender' || row.card.kind === 'create_contact').length > 1)
      throw new Error('Choose one contact or routing proposal for this sender.');
    const proof = commandDigest([data.round, selection, selected]);
    return { proof, selection, commands: selected.map(row => row.card), selected, scope };
  }
  function settle(data: ReviewData, work: CommandWork) {
    if (work.receipt.state !== 'confirmed') return;
    const { plan, accountId } = work;
    if (plan.kind === 'route_sender' && plan.input.group === 'Feed') {
      const subscription = sourceOf(data, accountId, work.emailId)?.subscription;
      if (subscription && ['open', 'discovered'].includes(subscription.status)) subscription.status = 'kept';
    }
    if (plan.archive) {
      const emailId = plan.archive.emailId;
      const entry = sourceOf(data, accountId, emailId);
      if (entry) entry.archive = { plan: plan.archive, operationId: work.receipt.operationId, dependency: [], status: 'confirmed' };
      for (const item of Object.values(data.decisions)) {
        if (item.accountId !== accountId || !item.sourceIds.includes(emailId) || item.state !== 'open') continue;
        const admitted = item.sourceIds.filter(id => sourceOf(data, accountId, id)?.mailboxId);
        if (admitted.length && admitted.every(id => sourceOf(data, accountId, id)?.archive?.status === 'confirmed')) item.state = 'settled';
      }
    }
  }
  function receipts(data: ReviewData, scope?: ScopeEvidence) {
    return Object.values(data.commandOperations ?? {}).filter(work => scope
      ? work.accountId === scope.accountId && (work.emailId === scope.emailId || work.ref.id === scope.decision?.id && !!work.ref.id)
      : pending(work.receipt)).slice(-30).reverse().map(work => work.receipt);
  }
  async function readRecovery(data: ReviewData, operationId: string) {
    const work = data.commandOperations?.[operationId];
    if (!work) throw new Error('Choose a recorded operation.');
    if (!pending(work.receipt)) return { work, receipt: work.receipt };
    try {
      const result = await providers.check(work.plan, operationId);
      work.receipt.state = result.state;
      settle(data, work);
      store.save(data);
      const proof = pending(work.receipt) ? commandDigest([operationId, result.evidence]) : undefined;
      return { work, receipt: work.receipt, proof };
    } catch {
      review.diagnose('commands_recovery', 'unavailable');
      return { work, receipt: work.receipt };
    }
  }
  return {
    list: (ref: Ref) => lock(async () => {
      const data = store.read(), scope = current(data, ref);
      const entries = await proposals(data, scope);
      const rows = [];
      for (const entry of entries) rows.push((await resolve(data, scope, entry)).card);
      return { commands: rows, receipts: receipts(data, scope) };
    }),
    outstanding: () => receipts(store.read()),
    preview: (selection: Selection) => lock(async () => {
      const { proof, commands } = await preview(store.read(), selection);
      return { proof, selection, commands };
    }),
    apply: (selection: Selection, proof: string) => lock(async () => {
      const data = store.read();
      const first = await preview(data, selection);
      if (first.proof !== proof || first.selected.some(row => row.card.state !== 'ready' || !('plan' in row) || !row.plan))
        throw new Error('The preview changed. Review the current planned writes.');
      const all = data.commandOperations ??= {};
      const rows = first.selected.map((row, index) => ({ row, choice: selection.choices[index] }))
        .sort((a, b) => Number(a.row.card.kind === 'project_status') - Number(b.row.card.kind === 'project_status'));
      const results: Receipt[] = [];
      const written = new Map<string, WritePlan>();
      const uncertain = new Set<string>();
      for (const { row, choice } of rows) {
        if (!('plan' in row) || !row.plan || !row.draft) continue;
        const plan = row.plan;
        const operationId = randomUUID();
        const receipt: Receipt = { state: 'pending', operationId, details: row.card.details };
        const work: CommandWork = { ...{ accountId: first.scope.accountId, emailId: first.scope.emailId, ref: selection.ref },
          key: choice.key, approved: row.card.details, receipt, plan };
        try {
          if (commandDigest(await inspectSources(data, first.scope, row.draft)) !== commandDigest(row.seen))
            receipt.state = 'changed';
          const predecessor = written.get(plan.resource);
          if (uncertain.has(plan.resource) || predecessor && (!predecessor.resultHash ||
              predecessor.kind !== 'attach_email' || plan.kind !== 'project_status')) receipt.state = 'changed';
          else if (predecessor?.resultHash && predecessor.expectedHash === plan.expectedHash) plan.expectedHash = predecessor.resultHash;
          if (receipt.state === 'pending' && providers.prepare && !await providers.prepare(plan)) receipt.state = 'changed';
          if (receipt.state === 'pending') {
            all[operationId] = work;
            store.save(data);
            receipt.state = await providers.write(plan, operationId);
          }
        } catch {
          review.diagnose('commands_write', all[operationId] ? 'uncertain' : 'not_dispatched');
          receipt.state = all[operationId] ? 'uncertain' : 'failed';
        }
        all[operationId] = work;
        if (receipt.state === 'confirmed') written.set(plan.resource, plan);
        if (pending(receipt)) uncertain.add(plan.resource);
        settle(data, work);
        store.save(data);
        results.push(receipt);
      }
      return results;
    }),
    recover: (input: { operationId: string; action: 'check' | 'close'; proof?: string }) => lock(async () => {
      const data = store.read();
      const { receipt, proof } = await readRecovery(data, input.operationId);
      if (input.action === 'close') {
        if (!proof || input.proof !== proof || !pending(receipt)) throw new Error('Inspect the current result before closing this operation.');
        receipt.state = 'abandoned';
        store.save(data);
      }
      return { receipt, ...(input.action === 'check' && proof ? { proof } : {}) };
    }),
  };
}
