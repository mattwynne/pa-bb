import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { digest } from '../core/digest.ts';
import { sameValues } from '../domain/action.ts';
import type { OwnerActions } from './owner-actions.ts';
import { Hold, reason } from './owner-holds.ts';
import type { OwnerInventory, Review } from './owner-inventory.ts';
import type { OwnerNotes } from './owner-notes.ts';
import { bindingOf, ownerKind, sameIdentity, type OwnerKind, type productionActionRegistry, type Registry } from './project-action-registry.ts';
import { ProjectionHold } from './project-obsidian.ts';
import type { SettledCheck } from '../application/todo-look.ts';
import type { TodoDelivery } from './todo-delivery.ts';
import { observeTodo } from './todo-section.ts';
import { scopeOf, type VaultAccess } from './vault-access.ts';

/**
 * Which note each Project's or Area's Action owner is bound to: its status, a new owner made from a note, and pointing
 * an owner at the note the projection created or moved, then delivering its TODO section. The projection's own work on
 * an owner runs under the owner's lock through `holdOwner`.
 */

/** How many owners a page of `status` and of `sync` on request shows. */
export const ownershipBatchLimit = 16;
type Db = ReturnType<BbPluginApi['storage']['database']>;
type Registered = ReturnType<typeof productionActionRegistry>;

export function ownerBinding({ db, registry, info, serial, access, snapshot, owners, delivery, forgetListing, settled }: {
  db: Db; registry: Pick<Registered, 'put' | 'generation' | 'path' | 'page'>; info: (message: string) => void;
  /** The owner lock: runs work for one owner after the work before it. */
  serial: <T>(generation: string, run: () => Promise<T>) => Promise<T>;
  access: Pick<VaultAccess, 'selection' | 'refreshAccess' | 'assertAccess'>; snapshot: OwnerNotes['snapshot'];
  owners: Pick<OwnerActions, 'actions' | 'owner' | 'current'> & { requests: Pick<OwnerActions['requests'], 'pending'> };
  delivery: Pick<TodoDelivery, 'syncOrHold' | 'forgetIdentityHeld'>; forgetListing: OwnerInventory['forgetListing'];
  /** Whether the rebind's delivery may take in a changed TODO section: only once it has settled (Plan 068). */
  settled?: SettledCheck }) {
  const { put } = registry;
  const { selection, refreshAccess, assertAccess } = access;
  const { actions, owner, current, requests: { pending } } = owners;
  const { syncOrHold, forgetIdentityHeld } = delivery;
  function statusRow(row: Registry) {
    const request = pending(row.generation);
    return { state: row.active ? row.hold || row.move ? 'held' as const : 'owned' as const : 'released' as const, ...bindingOf(row),
      generation: row.generation, baselineHash: row.baseline.hash, observation: row.observation, reason: row.move ? 'pending' as const : row.hold,
      ...(row.move && { move: { planId: row.move.planId, destination: row.move.destination } }),
      pending: request ? { requestId: request.id, saveOperationId: request.save_id } : null };
  }
  function status(path?: string, source?: string, offset = 0, kind: OwnerKind = 'project') {
    const rows = path ? registry.path(path, source).filter(row => row.path === path && ownerKind(row) === kind)
      : registry.page(ownershipBatchLimit + 1, offset, false);
    if (path && rows.length !== 1) return { state: 'held' as const, path, reason: 'binding' as const };
    if (!rows.length && offset === 0) return { state: 'legacy' as const };
    if (rows.length === 1 && offset === 0) return statusRow(rows[0]);
    return { state: 'multiple' as const, owners: rows.slice(0, ownershipBatchLimit).map(statusRow),
      nextOffset: rows.length > ownershipBatchLimit ? offset + ownershipBatchLimit : null };
  }

  function activate(result: Review, generation = randomUUID()) {
    const { binding, note, values } = result;
    return db.transaction(() => {
      assertAccess(binding);
      const seeded = actions.commands.execute({ kind: 'reconcile', requestId: `production:${generation}:observe:1`,
        owner: { kind: ownerKind(binding), id: generation }, actions: values });
      if (!('baseline' in seeded) || !seeded.baseline) throw new Hold('section');
      const row = { ...binding, generation, active: true, observation: 1,
        baseline: { hash: note.hash, actions: [...seeded.baseline], text: note.section, newline: note.sectionNewline,
          missing: note.sectionMissing } };
      put(row);
      return statusRow(row);
    }).immediate();
  }
  /** Run projection work for one Project while its TODO delivery is settled and locked. */
  function holdOwner<T>(generation: string, run: () => Promise<T>) {
    return serial(generation, async () => {
      const row = registry.generation(generation);
      if (!row?.active || row.move) throw new ProjectionHold('binding');
      if (row.attempt || pending(generation)) throw new ProjectionHold('todo_pending');
      return run();
    });
  }
  /** Point the Action owner at the note the projection created or moved, then deliver its TODO section. */
  async function rebind(generation: string, path: string, signal: AbortSignal) {
    const row = registry.generation(generation)!;
    const selected = await selection();
    const fingerprint = await refreshAccess(selected, true);
    if (!fingerprint) throw new ProjectionHold('scope');
    const bound = { ...row, ...scopeOf(selected), path, fingerprint, localOnly: undefined, hold: undefined, identityHeld: undefined };
    if (row.localOnly) {
      const note = await snapshot(bound, signal).catch(error => { throw new ProjectionHold(reason(error)); });
      if (!sameIdentity(bound, note.properties)) throw new ProjectionHold('changed');
      // Task lines already in the note are taken in as an owner's edits are: a line with the words of an Action GTD
      // holds is that Action, which GTD then writes as it holds it; any other line becomes a new Action.
      const values = (() => { try { return observeTodo(note.section, note.sectionNewline).map(line => line.value); }
      catch (error) { throw new ProjectionHold(reason(error)); } })();
      const held = new Map(current(row).map(action => [action.id, action]));
      const lines = db.transaction(() => {
        const observation = row.observation + 1;
        const seeded = actions.commands.execute({ kind: 'reconcile', requestId: `production:${generation}:observe:${observation}`,
          owner: owner(row), baseline: [], actions: values });
        if (!('baseline' in seeded) || !seeded.baseline) throw new ProjectionHold(
          seeded.status === 'rejected' && seeded.reason === 'duplicate_title' ? 'duplicate_action' : 'gtd_fault');
        put({ ...bound, observation, baseline: { hash: note.hash, actions: [...seeded.baseline], text: note.section,
          newline: note.sectionNewline, missing: note.sectionMissing } });
        return seeded.baseline;
      }).immediate();
      const matched = lines.filter(line => held.has(line.id));
      if (lines.length) info(`GTD ownership stage=bind outcome=taken_in matched=${matched.length} ` +
        `rewritten=${matched.filter(line => !sameValues(line, held.get(line.id)!)).length} new=${lines.length - matched.length}`);
    } else if (digest(bindingOf(row)) !== digest(bindingOf(bound)) || row.hold || row.identityHeld) put(bound);
    else return;
    forgetIdentityHeld(generation);
    forgetListing('project');
    // The owner is bound to its new note above, at once; a changed TODO section is taken in once it has settled. A
    // note bound from GTD's local list was just taken in above, as before.
    await syncOrHold(registry.generation(generation)!, signal, undefined, undefined, undefined, row.localOnly ? undefined : settled);
  }
  /**
   * Point a child Area's Action owner at where its note now is, after its parent's folder moved. Its TODO section
   * cannot be delivered until then, so unsent Actions do not hold this; an attempt in flight does.
   */
  function follow(generation: string, path: string, signal: AbortSignal) {
    return serial(generation, async () => {
      const row = registry.generation(generation);
      if (!row?.active || row.move) throw new ProjectionHold('binding');
      if (row.localOnly || row.path === path) return;
      if (row.attempt) throw new ProjectionHold('todo_pending');
      await rebind(generation, path, signal);
    });
  }
  /**
   * Bind an Action owner GTD alone holds to its Area's note at another path, and deliver its TODO section: a note GTD has
   * just made, or one the projection found carrying the Area's ID, such as a note that came back. Task lines already in
   * it are taken in as `rebind` says. Any other owner, including one whose own note has gone, is left as it is. Runs
   * under the owner's hold.
   */
  async function attach(generation: string, path: string, signal: AbortSignal) {
    const row = registry.generation(generation);
    if (!row?.localOnly || row.path === path) return;
    await rebind(generation, path, signal);
  }
  return { statusRow, status, activate, holdOwner, rebind, follow, attach };
}
export type OwnerBinding = ReturnType<typeof ownerBinding>;
