import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { projectChanges } from '../core/project-changes.ts';
import type { projectActionOwnership } from './project-action-ownership.ts';
import type { LifecycleStatus, ProjectRef, StandaloneStore } from './standalone-sqlite.ts';

type Changes = ReturnType<typeof projectChanges>;
type Target = ProjectRef & { status: LifecycleStatus; expectedHash: string };

export function standaloneObsidian(bb: BbPluginApi, store: StandaloneStore, actions: ReturnType<typeof projectActionOwnership>, changes: Changes) {
  const db = bb.storage.database();
  let running: Promise<void> | undefined;
  let offset = 0;
  function sync(signal: AbortSignal, projectId?: string) {
    if (running) return running;
    running = (async () => {
      const scope = store.scope();
      if (!scope) return;
      const work = store.deliveries();
      const page = projectId ? work.filter(item => item.projectId === projectId) : work.slice(offset, offset + 16);
      if (!projectId) offset = offset + page.length < work.length ? offset + page.length : 0;
      for (const { projectId } of page) {
        if (signal.aborted) break;
        const row = store.byId(projectId);
        const pending = store.deliveryFor(projectId);
        if (!row || !pending) continue;
        const ownerSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
        try {
          let planId = pending.planId;
          if (!planId) {
            const status = row.project.status;
            if (status !== 'active' && status !== 'done') continue;
            const todo = await actions.sync(row.path, scope.source, 0, ownerSignal);
            if (todo.state !== 'owned') throw new Error('TODO delivery needs attention');
            const plan = await changes.prepareStandaloneStatus({ source: scope.source, id: row.path, status }, ownerSignal, {
              attach: (planId, destination) => store.attachPlan(projectId, row.path, destination, status, planId),
            });
            if (plan.state === 'already_complete') {
              store.alreadyAtStatus(projectId, status, row.path);
              continue;
            }
            if (!plan.planId) throw new Error('Move plan unavailable');
            planId = plan.planId;
          }
          const result = await changes.apply({ planId }, ownerSignal);
          if (result.state !== 'links_verified') throw new Error('Move incomplete');
        } catch {
          if (store.holdDelivery(projectId))
            bb.log.warn('GTD standalone stage=move_delivery outcome=held reason=evidence_unavailable');
        }
      }
    })().finally(() => { running = undefined; });
    return running;
  }

  function preview(input: Target, signal: AbortSignal, preview: boolean) {
    const row = store.resolve(input);
    if (!row || store.deliveryFor(row.project.id) || (input.status === 'active' && row.project.status !== 'active' && row.project.status !== 'done'))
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

  return { sync, preview, apply };
}
