import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import { checkSuppliedMoveReceipt, type checkInput, type projectChanges } from '../core/project-changes.ts';
import type { projectActionOwnership } from './project-action-ownership.ts';
import type { LifecycleStatus, ProjectRef, StandaloneStore } from './standalone-sqlite.ts';

type Changes = ReturnType<typeof projectChanges>;
type Target = ProjectRef & { status: LifecycleStatus; expectedHash: string };

export function standaloneObsidian(bb: BbPluginApi, store: StandaloneStore, actions: ReturnType<typeof projectActionOwnership>, changes: Changes) {
  const db = bb.storage.database();
  let running: Promise<void> | undefined;
  let offset = 0;
  function sync(signal: AbortSignal, projectId?: string, retryPlanId?: string): Promise<void> {
    if (running) return retryPlanId ? running.then(() => sync(signal, projectId, retryPlanId)) : running;
    running = (async () => {
      const scope = store.scope();
      if (!scope) return;
      const work = store.deliveries();
      const page = projectId ? work.filter(item => item.projectId === projectId) : work.slice(offset, offset + 16);
      if (!projectId) offset = offset + page.length < work.length ? offset + page.length : 0;
      for (const { projectId } of page) {
        if (signal.aborted) break;
        const before = store.byId(projectId);
        const pending = store.deliveryFor(projectId);
        if (!before || !pending || retryPlanId && pending.planId !== retryPlanId) continue;
        const refused = !!pending.planId && store.moveEvidence(pending.planId)?.state === 'move_not_verified';
        if (refused && !retryPlanId && pending.status === before.project.status) continue;
        const ownerSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
        try {
          let planId = refused ? null : pending.planId;
          if (planId === null) {
            let todo = await actions.sync(before.path, scope.source, 0, ownerSignal);
            const moved = store.byId(projectId);
            if (moved && moved.path !== before.path && store.deliveryFor(projectId))
              todo = await actions.sync(moved.path, scope.source, 0, ownerSignal);
            const row = store.byId(projectId);
            const latest = store.deliveryFor(projectId);
            if (!row || !latest) continue;
            const replacing = refused && latest.planId === pending.planId ? pending.planId : null;
            if (latest.planId !== replacing) continue;
            const status = row.project.status;
            if (status !== 'active' && status !== 'done') continue;
            if (todo.state !== 'owned' || todo.path !== row.path) throw new Error('TODO delivery needs attention');
            const plan = await changes.prepareStandaloneStatus({ source: scope.source, id: row.path, status }, ownerSignal, {
              attach: (planId, destination) => store.attachPlan(projectId, row.path, destination, status, planId, replacing),
            });
            if (plan.state === 'already_complete') {
              store.alreadyAtStatus(projectId, status, row.path, replacing);
              continue;
            }
            if (!plan.planId) throw new Error('Move plan unavailable');
            planId = plan.planId;
          }
          const result = await changes.apply({ planId }, ownerSignal);
          if (store.moveEvidence(planId)?.state === 'move_not_verified')
            bb.log.warn('GTD standalone stage=move_delivery outcome=held reason=move_refused');
          else if (result.state !== 'links_verified') throw new Error('Move incomplete');
        } catch {
          if (store.holdDelivery(projectId))
            bb.log.warn('GTD standalone stage=move_delivery outcome=held reason=evidence_unavailable');
        }
      }
    })().finally(() => { running = undefined; });
    return running;
  }

  async function checkOutcome(input: z.infer<typeof checkInput>, signal: AbortSignal) {
    const evidence = store.moveEvidence(input.planId);
    const outcome = store.moveOutcome(input.planId);
    if (!evidence || !outcome) return;
    if (input.receipt) {
      const plan = evidence.source === null ? changes.standalonePlan(input.planId) : undefined;
      checkSuppliedMoveReceipt(input.receipt, { operationId: input.planId, source: evidence.source ?? plan?.source ?? null,
        owner: evidence.owner ?? plan?.from ?? null, destination: evidence.destination ?? plan?.to ?? null,
        refused: evidence.state === 'move_not_verified' });
    }
    if (input.finishLinks && evidence.state === 'move_not_verified' && store.ownsPlan(input.planId)) {
      await sync(signal, evidence.projectId, input.planId);
      return { ...outcome, delivery: store.deliveryFor(evidence.projectId) ?? null };
    }
    return outcome;
  }

  function preview(input: Target, signal: AbortSignal, preview: boolean) {
    const row = store.resolve(input);
    if (!row || !store.hasProjection(row) || store.deliveryFor(row.project.id) ||
        (input.status === 'active' && row.project.status !== 'active' && row.project.status !== 'done'))
      return { state: 'blocked' } as const;
    return changes.prepareStandaloneStatus({ ...input, id: row.path }, signal, { expectedHash: input.expectedHash, preview });
  }

  async function apply(planId: string, signal: AbortSignal) {
    const outcome = store.moveOutcome(planId);
    if (outcome) return outcome;
    const plan = changes.standalonePlan(planId);
    if (!plan || plan.settled || store.ownsPlan(planId)) return changes.apply({ planId }, signal);
    const row = store.resolve({ source: plan.source, id: plan.from });
    if (!row || row.path !== plan.from || row.project.status === plan.status || store.deliveryFor(row.project.id))
      return { state: 'blocked' } as const;
    const checked = await preview({ source: plan.source, id: plan.from, status: plan.status, expectedHash: plan.expectedHash }, signal, true);
    if (!('reviewProof' in checked) || checked.reviewProof !== plan.reviewProof) return { state: 'blocked' } as const;
    signal.throwIfAborted();
    const admitted = db.transaction(() => {
      const latest = store.byId(row.project.id);
      if (!latest || latest.revision !== row.revision || latest.path !== plan.from || store.deliveryFor(row.project.id)) return false;
      const result = store.command({ projectId: row.project.id, status: plan.status, origin: 'gtd', requestId: planId });
      if (result.state !== 'committed') return false;
      store.attachPlan(row.project.id, plan.from, plan.to, plan.status, planId);
      return true;
    }).immediate();
    if (!admitted) return { state: 'blocked' } as const;
    return changes.apply({ planId }, signal);
  }

  return { sync, preview, apply, checkOutcome };
}
