import { type BbPluginApi } from '@get-bb/plugin-sdk';
import { productionActionRegistry, type Binding, type OwnerKind } from './project-action-registry.ts';
import { guardedWrites } from './guarded-writes.ts';
import { ownerActions } from './owner-actions.ts';
import { ownerBinding } from './owner-binding.ts';
import { ownerImports } from './owner-imports.ts';
import { ownerInventory } from './owner-inventory.ts';
import { ownerNotes } from './owner-notes.ts';
import { todoAudit } from './todo-audit.ts';
import { todoDelivery } from './todo-delivery.ts';
import { todoMinute, type NoteEditLook } from './todo-minute.ts';
import { vaultAccess, type ObsidianCall, type Selection } from './vault-access.ts';
import { readVaultInventory, vaultRpc } from './obsidian.ts';
import type { SqliteProjects } from './project-sqlite.ts';
import type { SqliteAreas } from './area-sqlite.ts';

type LegacyEvidence = { held: boolean; revision: string };

/**
 * GTD's ownership of the Actions in Project and Area notes, put together from its parts. This is the one place that
 * holds the owner lock: each owner's work, and the 'audit' of a batch, runs one at a time through `serial`. Each part
 * is given only what it uses; none reaches back here. Its memory lives in the parts and goes with a reload.
 */
export function projectActionOwnership(bb: BbPluginApi, select: () => Promise<Selection>,
  legacyEvidence: (binding: Binding) => LegacyEvidence,
  dispatch: <T>(run: () => Promise<T>) => Promise<T>,
  catalog?: SqliteProjects, areas?: SqliteAreas,
  listed?: (kind: OwnerKind, copy: { source: string; folder: string; items: string[] }) => void, noteEdits?: NoteEditLook,
  now: () => number = Date.now) {
  const db = bb.storage.database();
  const registry = productionActionRegistry(db);
  const { put } = registry;
  const { actions, requests: { find, pending, settle, recordSave }, ownsProject, owner, current, undelivered, localRow, initializeLocalActions,
    localActions, changeLocal, takeAction } = ownerActions({ db, registry: { put, page: registry.page, generation: registry.generation }, catalog, areas });
  const tails = new Map<string, Promise<unknown>>();
  function serial<T>(generation: string, run: () => Promise<T>) {
    const task = (tails.get(generation) ?? Promise.resolve()).then(run);
    const tail = task.catch(() => {});
    tails.set(generation, tail);
    return task.finally(() => { if (tails.get(generation) === tail) tails.delete(generation); });
  }
  const rpc: ObsidianCall = (method, input, signal) => vaultRpc(bb.sdk, method, input, signal);
  const { selection, scope, refreshAccess, assertAccess, requireGrant, directory } =
    vaultAccess({ select, rpc, grants: { scopeAccess: registry.scopeAccess, recordScopeAccess: registry.recordScopeAccess }, warn: message => bb.log.warn(message) });
  const { snapshot, checkedSnapshot, checkedIdentity, verifyNext, readReceipt } = ownerNotes({ rpc, access: { scope, directory } });
  const { inventory, identity, inspect, audit: listingAudit, forgetListing } =
    ownerInventory({ readInventory: (input, signal) => readVaultInventory(bb.sdk, input, signal), rpc, snapshot, legacyEvidence, listed, notesTakenIn: !!noteEdits });
  const delivery = todoDelivery({ db, registry: { put, generation: registry.generation }, rpc, warn: message => bb.log.warn(message),
    notes: { snapshot, checkedSnapshot, checkedIdentity, verifyNext, readReceipt }, access: { scope, directory, assertAccess },
    owners: { actions, owner, current, ownsProject, requests: { pending, settle, recordSave } },
    noteFields: noteEdits && ((row, properties, signal) => row.kind !== 'area' && catalog?.imported(row.generation)
      ? noteEdits.look({ projectId: row.projectId, generation: row.generation, source: row.source, root: row.root, path: row.path },
        properties, signal) : undefined) });
  const { observe, recordHold, syncOrHold } = delivery;
  const { statusRow, status, activate, holdOwner, rebind, follow, attach } = ownerBinding({ db,
    registry: { put, generation: registry.generation, path: registry.path, page: registry.page }, info: message => bb.log.info(message),
    serial, access: { selection, refreshAccess, assertAccess }, snapshot,
    owners: { actions, owner, current, requests: { pending } }, delivery: { syncOrHold, forgetIdentityHeld: delivery.forgetIdentityHeld }, forgetListing });
  const { importAreas, importCatalog } = ownerImports({ catalog, areas,
    registry: { activePath: registry.activePath, activeBindings: registry.activeBindings, put }, access: { selection, refreshAccess }, snapshot,
    listing: { inventory, identity, inspect }, legacyEvidence, activate, initializeLocalActions });
  const guardedSdk = guardedWrites({ sdk: () => bb.sdk, dispatch,
    registry: { hasActive: registry.hasActive, activeBindings: registry.activeBindings, activePath: registry.activePath, generation: registry.generation },
    serial, pending, checkedSnapshot, observe, recordHold });
  const audit = todoAudit({ registry: { put, generation: registry.generation, path: registry.path, page: registry.page }, serial,
    access: { selection, refreshAccess, requireGrant }, listing: { audit: listingAudit, identity },
    delivery: { syncOrHold, identityHeldSince: delivery.identityHeldSince, forgetIdentityHeld: delivery.forgetIdentityHeld },
    binding: { statusRow, status }, ownsProject, reproject: row => (row.kind === 'area' ? areas : catalog)?.reproject(row.generation) });
  const { sync } = audit;
  const { syncScheduledPage } = todoMinute({ registry: { generation: registry.generation, page: registry.page }, serial, rpc, snapshot,
    access: { selection, refreshAccess }, listing: { audit: listingAudit }, audit: { syncRows: audit.syncRows },
    delivery: { openScheduledMinute: delivery.openScheduledMinute, closeScheduledMinute: delivery.closeScheduledMinute,
      forgetLeftForLater: delivery.forgetLeftForLater, leftForLater: delivery.leftForLater },
    owners: { undelivered, ownsProject, current }, catalog, noteEdits,
    log: { info: message => bb.log.info(message), warn: message => bb.log.warn(message) }, now });
  return { request: find, status, guardedSdk, undelivered,
    importCatalog, importAreas, holdOwner, rebind, follow, attach, takeAction, localRow, localActions, changeLocal, initializeLocalActions,
    sync, syncScheduledPage,
  };
}
