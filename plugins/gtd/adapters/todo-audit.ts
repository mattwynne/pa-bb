import { pathKey } from '../core/path-key.ts';
import type { OwnerBinding } from './owner-binding.ts';
import { ownershipBatchLimit } from './owner-binding.ts';
import { Hold } from './owner-holds.ts';
import type { OwnerInventory } from './owner-inventory.ts';
import { bindingId, ownerKind, type OwnerKind, type productionActionRegistry, type Registry } from './project-action-registry.ts';
import type { MinuteReads } from '../application/minute-batch.ts';
import type { SettledCheck } from '../application/todo-look.ts';
import type { TodoDelivery } from './todo-delivery.ts';
import { digest } from '../core/digest.ts';
import { scopeOf, type VaultAccess } from './vault-access.ts';

/**
 * The TODO audit of a batch of owners. A fresh or recent listing of their folders checks each owner's identity, then
 * each owner's delivery runs under its lock. The note of a Project or Area GTD keeps that has gone is sent back to the
 * projection. `sync` runs the audit for one owner or a page of owners on request, under the same
 * 'audit' lock the scheduled minute takes.
 */

type Registered = ReturnType<typeof productionActionRegistry>;

export function todoAudit({ registry, serial, access, listing, delivery, binding, ownsProject, reproject }: {
  registry: Pick<Registered, 'put' | 'generation' | 'path' | 'page'>;
  serial: <T>(generation: string, run: () => Promise<T>) => Promise<T>;
  access: Pick<VaultAccess, 'selection' | 'refreshAccess' | 'requireGrant'>;
  listing: Pick<OwnerInventory, 'audit' | 'identity'>;
  delivery: Pick<TodoDelivery, 'syncOrHold' | 'identityHeldSince' | 'forgetIdentityHeld'>;
  binding: Pick<OwnerBinding, 'statusRow' | 'status'>;
  ownsProject: (row: Registry) => boolean;
  /** Send an owner whose note has gone back to the projection, which restores a Project note and records an Area's. */
  reproject: (row: Registry) => void }) {
  const { put } = registry;
  const { selection, refreshAccess, requireGrant } = access;
  const { audit, identity } = listing;
  const { syncOrHold, identityHeldSince, forgetIdentityHeld } = delivery;
  const { statusRow, status } = binding;
  async function syncRows(rows: Registry[], signal: AbortSignal, fresh: boolean, expected?: Map<string, string>,
    minute?: Pick<MinuteReads, 'read'>, settled?: SettledCheck) {
    const selected = await selection().catch(() => undefined);
    const selectedScope = selected && digest(selected);
    const inScope = (row: Registry) => selectedScope === digest(scopeOf(row));
    const selectedRows = rows.filter(row => row.active && !row.localOnly && inScope(row));
    const access = selected && selectedRows.length ? await refreshAccess(selected, true) : undefined;
    const kinds = [...new Set(selectedRows.filter(row => row.fingerprint === access).map(ownerKind))];
    const audits = new Map(selected && access ? await Promise.all(kinds.map(async kind =>
      [kind, await audit(selected, access, signal, fresh || kind === 'area', kind)] as const)) : []);
    const results: ReturnType<typeof statusRow>[] = [];
    for (let i = 0; i < rows.length; i += 4) {
      if (signal.aborted) break;
      results.push(...await Promise.all(rows.slice(i, i + 4).map(async row => {
        if (row.localOnly) return statusRow(row);
        const evidence = audits.get(ownerKind(row))?.evidence;
        // Obsidian is a view of GTD's catalog. The projection restores a missing Project note, and records a missing Area note.
        if (ownsProject(row) && evidence && !evidence.paths.has(pathKey(row.path))) {
          reproject(row);
          return statusRow(row);
        }
        return serial(row.generation, async () => {
          const current = registry.generation(row.generation)!;
          if (!current.active || current.move || current.path !== row.path) return statusRow(current);
          const ownerSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
          await syncOrHold(current, ownerSignal, latest => {
            const inventoryForScope = audits.get(ownerKind(latest));
            const selected = inScope(latest);
            if (selected) {
              requireGrant(latest, access);
              if (inventoryForScope) identity(inventoryForScope.evidence, latest.path, bindingId(latest),
                latest.kind === 'area' && latest.undeclared);
              // A complete audit can clear a hold on a later page only if its
              // scan started after this process learned of the identity problem.
              if (latest.identityHeld && (!inventoryForScope ||
                  inventoryForScope.checkedAt <= (identityHeldSince(latest.generation) ?? -Infinity))) throw new Hold('binding');
              if (inventoryForScope && (latest.identityHeld || latest.hold === 'inventory')) {
                put({ ...latest, identityHeld: undefined, hold: latest.hold === 'inventory' ? undefined : latest.hold });
                forgetIdentityHeld(latest.generation);
              }
            }
            return { incomplete: selected && !inventoryForScope, evidence: inventoryForScope?.evidence };
          }, expected?.get(row.generation), minute, settled);
          return statusRow(registry.generation(row.generation)!);
        });
      })));
    }
    return results;
  }
  async function sync(path: string | undefined, source: string | undefined, offset: number, signal: AbortSignal, kind: OwnerKind = 'project') {
    const rows = path ? registry.path(path, source).filter(row => ownerKind(row) === kind)
      : registry.page(ownershipBatchLimit + 1, offset, true);
    if (path && rows.length !== 1) return { state: 'held' as const, path, reason: 'binding' as const };
    const results = await serial('audit', () => syncRows(rows.slice(0, ownershipBatchLimit), signal, true));
    if (signal.aborted) return { state: 'held' as const, reason: 'unavailable' as const, owners: results };
    if (!rows.length && offset === 0) return status();
    if (rows.length === 1 && offset === 0) return results[0];
    return { state: 'multiple' as const, owners: results,
      nextOffset: rows.length > ownershipBatchLimit ? offset + ownershipBatchLimit : null };
  }
  return { syncRows, sync };
}
export type TodoAudit = ReturnType<typeof todoAudit>;
