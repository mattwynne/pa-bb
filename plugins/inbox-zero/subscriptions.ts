import { createHash, randomUUID } from 'node:crypto';
import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { subscriptionConfirmation, subscriptionInspection, subscriptionReceipt, subscriptionRef, subscriptionRpc,
  type Subscription, type SubscriptionInspection, type SubscriptionReceipt } from './subscription-contract.ts';
import { reviewPosition } from './review-navigation.ts';
import type { ReviewPorts } from './review.ts';
import type { ReviewData, ReviewStore, Scope, Source } from './review-state.ts';

export type SubscriptionRound = { scope: Scope; offset: number; visible: string[]; next: boolean; unavailable: number };
type RoundEntry = z.infer<typeof subscriptionRpc.subscriptionsRead.output>['email'][number];
type Ref = z.infer<typeof subscriptionRpc.subscriptionsKeep.input>;
type Exclusive = <T>(work: () => T | Promise<T>) => Promise<T>;
type SubscriptionPorts = Pick<ReviewPorts, 'queue' | 'readOriginal' | 'diagnose'> & {
  inspect(ref: Ref): Promise<SubscriptionInspection>;
  apply(ref: Ref & { fingerprint: string }): Promise<SubscriptionReceipt>;
};
const awaitingReceipt = (item: Subscription) => ['pending', 'unverified', 'request_sent', 'manual'].includes(item.status);
const unresolved = (item: Subscription) => item.status === 'open' || awaitingReceipt(item);
export const subscriptionOwnsSource = (entry?: Source) => Boolean(entry?.subscription &&
  (unresolved(entry.subscription) || (entry.subscriptionInReview && entry.subscription.status === 'discovered' && entry.subscription.candidate)));

const key = (id: string) => 'mail:' + id;
export const isAccountUpdate = (subject: string) => /\b(?:receipt|invoice|security alert|verification code|password reset|payment reminder)\b/i.test(subject);
export function subscriptionStatusOf(receipt: SubscriptionReceipt | undefined): Subscription['status'] {
  if (!receipt) return 'discovered';
  if (receipt.status === 'confirmed' || receipt.status === 'request_sent') return receipt.status;
  return receipt.status === 'unverified' || receipt.status === 'in_progress' ? 'unverified' : 'manual';
}

export function subscriptionService(store: ReviewStore, lock: Exclusive, ports: SubscriptionPorts,
  reevaluate: (ref: Ref) => Promise<void> = async () => {}) {
  const get = (data: ReviewData, { accountId, emailId }: Ref) => data.sources[key(accountId)]?.[key(emailId)];
  const reviewSelected = (data: ReviewData, ref: Ref) => data.selected?.accountId === ref.accountId &&
    (data.navigation?.loaded ?? data.visible).includes(ref.emailId);
  const view = (unified = false) => {
    const data = store.read();
    const round = data.subscriptions;
    const scope = unified ? data.selected ?? round?.scope : round?.scope;
    const current = unified && data.selected ? reviewPosition(data).current : undefined;
    const visible = unified ? (current?.kind === 'subscription' ? [current.emailId] : []) : round?.visible ?? [];
    const email = scope ? visible.flatMap(emailId => {
      const entry = get(data, { accountId: scope.accountId, emailId })?.subscription;
      return entry ? [entry] : [];
    }) : [];
    const pending = Object.values(scope ? data.sources[key(scope.accountId)] ?? {} : {})
      .flatMap(entry => entry.subscription && (unresolved(entry.subscription) || (unified && subscriptionOwnsSource(entry) &&
          !reviewSelected(data, { accountId: scope!.accountId, emailId: entry.subscription.emailId }))) ? [entry.subscription] : [])
      .filter(item => !visible.includes(item.emailId));
    const open = Object.values(data.decisions).filter(item => item.accountId === scope?.accountId &&
      !item.superseded && item.state !== 'settled');
    const contextualize = (entry: Subscription): RoundEntry => {
      const openDecisions = open.filter(item => item.sourceIds.includes(entry.emailId)).slice(0, 5).map(item => item.summary);
      const accountUpdate = isAccountUpdate(entry.original?.subject ?? '');
      const suggestion = !entry.candidate ? 'open_original' : accountUpdate ? 'keep_account_updates' :
        openDecisions.length ? 'review_other_work' : 'consider_unsubscribe';
      return { ...entry, suggestion, openDecisions };
    };
    return { scope: scope ?? null, offset: unified ? data.offset : round?.offset ?? 0, email: email.map(contextualize),
      unresolved: pending.slice(0, 20).map(contextualize), unresolvedCount: pending.length,
      next: unified ? false : round?.next ?? false, unavailable: unified ? 0 : round?.unavailable ?? 0 };
  };
  function current(data: ReviewData, ref: Ref) {
    const item = get(data, ref)?.subscription;
    const legacy = data.subscriptions?.scope.accountId === ref.accountId &&
      (data.subscriptions.visible.includes(ref.emailId) || item && unresolved(item));
    const earlier = data.selected?.accountId === ref.accountId && subscriptionOwnsSource(get(data, ref));
    if (!item || (!legacy && !earlier && !reviewSelected(data, ref)))
      throw new Error('Choose the exact email in the current review.');
    return item;
  }
  function folder(data: ReviewData, ref: Ref) {
    return reviewSelected(data, ref) ? data.selected!.mailboxId : data.subscriptions?.scope.mailboxId;
  }
  async function inspectOriginal(ref: Ref, inspect = () => ports.inspect(ref)) {
    const [original, evidence] = await Promise.all([ports.readOriginal(ref.accountId, ref.emailId), inspect()]);
    if (original.accountId !== ref.accountId || original.emailId !== ref.emailId || original.original.id !== ref.emailId)
      throw new Error('Could not verify the exact Fastmail original.');
    return { original, evidence };
  }
  async function load(scope: Scope, offset: number) {
    const emailIds = await ports.queue(scope, offset);
    const data = store.read();
    const entries = data.sources[key(scope.accountId)] ??= {};
    const snapshots = await Promise.all(emailIds.map(async emailId => {
      try {
        const ref = { accountId: scope.accountId, emailId };
        return await inspectOriginal(ref, async () => {
          try { return await ports.inspect(ref); }
          catch {
            ports.diagnose('subscriptions_evidence', 'unavailable');
            return { candidate: null, reason: 'message_unavailable' };
          }
        });
      }
      catch { ports.diagnose('subscriptions_evidence', 'unavailable'); return null; }
    }));
    const round: SubscriptionRound = { scope, offset, visible: [], next: emailIds.length === 5, unavailable: 0 };
    data.subscriptions = round;
    for (const [index, emailId] of emailIds.entries()) {
      const entry = entries[key(emailId)] ??= { scout: 'pending' };
      const snapshot = snapshots[index];
      if (!snapshot || !snapshot.original.mailboxIds.includes(scope.mailboxId)) {
        round.unavailable++;
        continue;
      }
      round.visible.push(emailId);
      if (entry.subscription && entry.subscription.status !== 'discovered') continue;
      entry.subscription = { ...snapshot.evidence, emailId, original: snapshot.original.original, status: subscriptionStatusOf(snapshot.evidence.receipt) };
    }
    store.save(data);
    return view();
  }
  async function fresh(ref: Ref, item: Subscription) {
    const { original, evidence } = await inspectOriginal(ref);
    const receipt = evidence.receipt;
    // A transport failure is not a fresh read. A successful but missing
    // receipt leaves the request uncertain and still permits an explicit close.
    const status = receipt ? subscriptionStatusOf(receipt) : item.status === 'pending' ? 'unverified' : item.status;
    const recoveryProof = createHash('sha256').update(JSON.stringify([
      ref, item.operationId ?? null, original.identity, [...original.mailboxIds].sort(), evidence.candidate?.fingerprint ?? null, status,
    ])).digest('hex');
    return { ...item, original: original.original, status, ...(receipt ? { receipt } : {}), recoveryProof };
  }
  return {
    view,
    lookup: (ref: Ref) => current(store.read(), ref),
    start: (scope: Scope) => lock(() => load(scope, 0)),
    next: () => lock(async () => {
      const round = store.read().subscriptions;
      return round?.next ? load(round.scope, round.offset + 5) : view();
    }),
    begin: (ref: Ref) => lock(() => {
      const data = store.read();
      const item = current(data, ref);
      if (item.status === 'discovered' && item.candidate) {
        item.status = 'open';
        const mailboxId = folder(data, ref);
        if (mailboxId && !item.mailboxId) item.mailboxId = mailboxId;
        store.save(data);
      }
      return view();
    }),
    keep: (ref: Ref) => lock(async () => {
      const data = store.read();
      const item = current(data, ref);
      if (item.status !== 'open' && item.status !== 'discovered')
        throw new Error('Inspect the existing request before closing this decision.');
      const blocked = subscriptionOwnsSource(get(data, ref));
      item.status = 'kept';
      store.save(data);
      if (blocked) await reevaluate(ref);
      return view();
    }),
    apply: (ref: Ref & { fingerprint: string }) => lock(async () => {
      const data = store.read();
      const item = current(data, ref);
      if (item.status !== 'open' || item.candidate?.fingerprint !== ref.fingerprint)
        throw new Error('The subscription decision changed. Review its current status.');
      const source = get(data, ref);
      if (source?.commandReview) {
        const current = reviewPosition(data).current;
        if (current?.kind !== 'subscription' || current.emailId !== ref.emailId ||
            Object.values(data.commandOperations ?? {}).some(work => work.accountId === ref.accountId &&
              work.emailId === ref.emailId && work.plan.kind === 'route_sender' &&
              ['pending', 'uncertain', 'confirmed'].includes(work.receipt.state)))
          throw new Error('Review the current newsletter routing or pending request first.');
      }
      const mailboxId = item.mailboxId ?? folder(data, ref);
      const snapshot = await ports.readOriginal(ref.accountId, ref.emailId);
      if (snapshot.accountId !== ref.accountId || snapshot.emailId !== ref.emailId ||
          (!mailboxId || !snapshot.mailboxIds.includes(mailboxId)))
        throw new Error('This email moved. Review it from the current Fastmail folder.');
      item.status = 'pending';
      item.mailboxId = mailboxId;
      item.operationId = randomUUID();
      store.save(data);
      try {
        item.receipt = await ports.apply(ref);
        item.status = subscriptionStatusOf(item.receipt);
      } catch {
        item.status = 'unverified';
        ports.diagnose('subscriptions_apply', 'uncertain');
      }
      store.save(data);
      if (item.status === 'confirmed') await reevaluate(ref);
      return view();
    }),
    inspect: (ref: Ref) => lock(async () => {
      const data = store.read();
      const item = current(data, ref);
      if (!awaitingReceipt(item)) return item;
      const readback = await fresh(ref, item);
      Object.assign(item, readback);
      store.save(data);
      if (item.status === 'confirmed') await reevaluate(ref);
      return item;
    }),
    close: (ref: Ref & { proof: string }) => lock(async () => {
      const data = store.read();
      const item = current(data, ref);
      if (!awaitingReceipt(item) || item.recoveryProof !== ref.proof) throw new Error('Inspect this request again before closing it.');
      const readback = await fresh({ accountId: ref.accountId, emailId: ref.emailId }, item);
      if (readback.recoveryProof !== ref.proof) throw new Error('Provider evidence changed. Inspect this request again.');
      Object.assign(item, readback, { status: 'kept' });
      store.save(data);
      await reevaluate(ref);
      return view();
    }),
  };
}

export function inspectSubscription(bb: BbPluginApi, { accountId, emailId }: Ref, signal: AbortSignal) {
  return bb.sdk.plugins.callRpc({
    pluginId: 'email-unsubscribe', method: 'unsubscribeReviewInspect', input: { account: accountId, emailId },
    outputSchema: subscriptionInspection, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  }).then(raw => subscriptionInspection.parse(raw));
}

export function registerSubscriptions(bb: BbPluginApi, store: ReviewStore, lock: Exclusive, review: ReviewPorts,
  reevaluate: (ref: Ref) => Promise<void>) {
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const service = subscriptionService(store, lock, {
    ...review,
    inspect: ref => inspectSubscription(bb, ref, lifetime.signal),
    apply: ({ accountId, emailId, fingerprint }) => bb.sdk.plugins.callRpc({
      pluginId: 'email-unsubscribe', method: 'unsubscribeReviewApply', input: { account: accountId, emailId, fingerprint },
      outputSchema: subscriptionReceipt, signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(45000)]),
    }).then(raw => subscriptionReceipt.parse(raw)),
  }, reevaluate);
  const requireClient = (context: { experimental_caller: { kind: string } }) => {
    if (context.experimental_caller.kind !== 'client')
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use Inbox Zero subscription review.' });
  };
  bb.rpc.register(subscriptionRpc, {
    subscriptionsRead: (_, context) => { requireClient(context); return service.view(); },
    reviewSubscriptionsRead: (_, context) => { requireClient(context); return service.view(true); },
    subscriptionsStart: (scope, context) => { requireClient(context); return service.start(scope); },
    subscriptionsNext: (_, context) => { requireClient(context); return service.next(); },
    subscriptionsBegin: (ref, context) => { requireClient(context); return service.begin(ref); },
    subscriptionsKeep: (ref, context) => { requireClient(context); return service.keep(ref); },
    subscriptionsApply: (ref, context) => { requireClient(context); return service.apply(ref); },
    subscriptionsInspect: (ref, context) => { requireClient(context); return service.inspect(ref); },
    subscriptionsClose: (ref, context) => { requireClient(context); return service.close(ref); },
  }, { experimental_discoverable: false });

  bb.agents.registerTool({
    name: 'inbox_zero_subscriptions',
    parameters: z.strictObject({
      operation: z.enum(['read', 'read_review', 'start', 'next', 'review', 'keep', 'unsubscribe', 'inspect', 'close']),
      scope: subscriptionRpc.subscriptionsStart.input.optional(), email: subscriptionRef.optional(),
    }),
    description: 'Use read_review for the current unified Review subscription decision and earlier requests. The legacy read, start, and next operations browse a subscription round in an exact Fastmail folder and order. Pass the exact account ID and email ID. Review saves an open subscription decision. Unsubscribe and close require confirmation for that one email. Settling a subscription can release an otherwise eligible archive under existing review or standing authorization.',
    async execute(input, context) {
      try {
        const output = async () => {
          switch (input.operation) {
            case 'read': return service.view();
            case 'read_review': return service.view(true);
            case 'start': return service.start(subscriptionRpc.subscriptionsStart.input.parse(input.scope));
            case 'next': return service.next();
          }
          const ref = subscriptionRef.parse(input.email);
          if (input.operation === 'review') return service.begin(ref);
          if (input.operation === 'keep') return service.keep(ref);
          if (input.operation === 'inspect') return service.inspect(ref);
          if (input.operation === 'unsubscribe') await service.begin(ref);
          const current = input.operation === 'close' ? await service.inspect(ref) : service.lookup(ref);
          if (!current.original) return { status: 'unavailable' };
          let payload: z.infer<typeof subscriptionConfirmation>;
          if (input.operation === 'unsubscribe') {
            if (current.status !== 'open' || !current.candidate) return { status: 'unavailable' };
            const { listId, listName, method } = current.candidate;
            payload = { kind: 'unsubscribe', original: current.original, listId, ...(listName ? { listName } : {}), method };
          } else {
            if (!current.recoveryProof || !awaitingReceipt(current)) return { status: 'unavailable' };
            payload = { kind: 'close', original: current.original, status: current.status, ...(current.receipt ? { receipt: current.receipt } : {}) };
          }
          const approval = await bb.ui.requestInput({ threadId: context.threadId, rendererId: 'confirm-subscription',
            title: 'Review subscription', payload }, { signal: context.signal });
          if (approval.outcome !== 'submitted' || approval.value !== true) return { status: 'cancelled' };
          return input.operation === 'unsubscribe' ? service.apply({ ...ref, fingerprint: current.candidate!.fingerprint })
            : service.close({ ...ref, proof: current.recoveryProof! });
        };
        return JSON.stringify(await output());
      } catch {
        review.diagnose('subscriptions_tool', 'unavailable');
        return { isError: true, content: [{ type: 'text' as const, text: 'Subscription review could not be confirmed. Refresh the exact email before trying again.' }] };
      }
    },
  });
}
