import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { GtdError } from '../core/model.ts';
import { pathKey } from '../core/path-key.ts';
import { noteEvidence, relativeFolder, vaultIdSchema } from './obsidian.ts';
import type { OwnerActions } from './owner-actions.ts';
import { reason } from './owner-holds.ts';
import type { OwnerNotes } from './owner-notes.ts';
import type { productionActionRegistry } from './project-action-registry.ts';
import type { TodoDelivery } from './todo-delivery.ts';

/**
 * The SDK the rest of GTD calls Obsidian through: its reads pass, and its writes are admitted only where they cannot
 * break an owner's note. A write to an owner's note is refused, except a Project note's Area or defer date, which runs
 * under the owner's lock with a checked read before and after it. A write into a folder a move is under way in waits.
 */

const hash = noteEvidence.shape.hash;
const pathInput = z.object({ vaultId: vaultIdSchema, path: relativeFolder, destination: relativeFolder.optional() });
const readMethods = new Set(['vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask',
  'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'moveReceipt',
  'readPerson', 'listChildren', 'vaultDirectoryEvidence', 'gtdOwnershipScope']);
const propertyWriter = z.object({ expectedHash: hash, operationId: z.uuid(),
  set: z.strictObject({ area: z.unknown().optional() }).optional(), remove: z.array(z.literal('area')).optional() });
const deferDateWriter = z.object({ expectedHash: hash, operationId: z.uuid() }).and(z.union([
  z.object({ set: z.strictObject({ 'defer-until': z.iso.date() }), remove: z.never().optional() }),
  z.object({ remove: z.tuple([z.literal('defer-until')]), set: z.never().optional() }),
]));
const writes = new Set(['applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath',
  'savePersonAvatar', 'savePersonBio', 'replayLocalMutation']);
const overlap = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function touches(ownerPath: string, path: string) {
  return [ownerPath, ownerPath.slice(0, -3)].some(value => overlap(pathKey(value), pathKey(path)));
}

type Registered = ReturnType<typeof productionActionRegistry>;

export function guardedWrites({ sdk, dispatch, registry, serial, pending, checkedSnapshot, observe, recordHold }: {
  /** The plugin's own SDK, read when needed. */
  sdk: () => BbPluginApi['sdk'];
  /** Write admission: runs a write once GTD admits writes. */
  dispatch: <T>(run: () => Promise<T>) => Promise<T>;
  registry: Pick<Registered, 'hasActive' | 'activeBindings' | 'activePath' | 'generation'>;
  serial: <T>(generation: string, run: () => Promise<T>) => Promise<T>;
  pending: OwnerActions['requests']['pending']; checkedSnapshot: OwnerNotes['checkedSnapshot'];
  observe: TodoDelivery['observe']; recordHold: TodoDelivery['recordHold'] }) {
  // Never read: a fault found and left in Plan 063.
  const enteredWrites = new Set<{ source: string; path: string; destination?: string }>();
  const moveFence = (source: string, path: string, ownPlan?: string) =>
    registry.activeBindings(source).some(row => row.move_destination && row.move_plan !== ownPlan &&
      (touches(row.path, path) || touches(row.move_destination, path)));
  const guardedCall: BbPluginApi['sdk']['plugins']['callRpc'] = options => {
    const call = () => sdk().plugins.callRpc(options);
    if (options.pluginId !== 'obsidian' || readMethods.has(options.method)) return call();
    return dispatch(async () => {
      if (!registry.hasActive()) return call();
      const raw = options.input as { change?: unknown; type?: unknown } | null;
      const change = options.method === 'applyNoteChange' ? raw?.change : raw;
      const target = pathInput.safeParse(change);
      if (!writes.has(options.method) || !target.success) throw new GtdError('invalid_source');
      const { vaultId, path, destination } = target.data;
      if (moveFence(vaultId, path) || destination && moveFence(vaultId, destination))
        throw new GtdError('source_unavailable');
      const bindings = registry.activeBindings(vaultId);
      const touching = bindings.filter(row => row.kind === 'area' && !destination
        ? pathKey(row.path) === pathKey(path) : touches(row.path, path) || destination && touches(row.path, destination));
      const signal = options.signal ?? AbortSignal.timeout(30_000);
      if (!touching.length) {
        const entered = { source: vaultId, path, destination };
        enteredWrites.add(entered);
        try { return await call(); } finally { enteredWrites.delete(entered); }
      }
      const row = touching.length === 1 ? registry.activePath(vaultId, pathKey(path)) : undefined;
      const allowed = options.method === 'writeProperties' && propertyWriter.safeParse(raw).success ||
        options.method === 'writeProperties' && deferDateWriter.safeParse(raw).success;
      if (!row || row.kind === 'area' || path !== row.path || !allowed) throw new GtdError('invalid_source');
      return serial(row.generation, async () => {
        const current = registry.generation(row.generation);
        if (!current?.active || current.path !== path || current.move || current.identityHeld || current.attempt || pending(row.generation))
          throw new GtdError('source_unavailable');
        await checkedSnapshot(current, signal);
        const result = await call();
        // The adjacent write may advance the whole-note hash. Keep local
        // action versions aligned with a checked readback under the same lock.
        try { await observe(current, await checkedSnapshot(current, signal), signal); }
        catch (error) { recordHold(current, reason(error)); }
        return result;
      });
    });
  };
  const base = sdk();
  const guardedSdk: BbPluginApi['sdk'] = Object.create(base, {
    plugins: { value: Object.create(base.plugins, { callRpc: { value: guardedCall } }) },
  });

  return guardedSdk;
}
