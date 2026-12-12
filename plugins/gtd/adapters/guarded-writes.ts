import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { GtdError } from '../core/model.ts';
import { pathKey } from '../core/path-key.ts';
import { relativeFolder, vaultIdSchema } from './obsidian.ts';
import type { productionActionRegistry } from './project-action-registry.ts';

/**
 * The SDK the rest of GTD calls Obsidian through: its reads pass, and its writes are admitted only where they cannot
 * break an owner's note. A write to an owner's note is refused: GTD writes owner notes through its own deliveries and
 * the projection, not through this SDK. A write into a folder a move is under way in waits.
 */

const pathInput = z.object({ vaultId: vaultIdSchema, path: relativeFolder, destination: relativeFolder.optional() });
const readMethods = new Set(['vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask',
  'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'moveReceipt',
  'readPerson', 'listChildren', 'vaultDirectoryEvidence', 'gtdOwnershipScope']);
const writes = new Set(['applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath',
  'savePersonAvatar', 'savePersonBio', 'replayLocalMutation']);
const overlap = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function touches(ownerPath: string, path: string) {
  return [ownerPath, ownerPath.slice(0, -3)].some(value => overlap(pathKey(value), pathKey(path)));
}

type Registered = ReturnType<typeof productionActionRegistry>;

export function guardedWrites({ sdk, dispatch, registry }: {
  /** The plugin's own SDK, read when needed. */
  sdk: () => BbPluginApi['sdk'];
  /** Write admission: runs a write once GTD admits writes. */
  dispatch: <T>(run: () => Promise<T>) => Promise<T>;
  registry: Pick<Registered, 'hasActive' | 'activeBindings'> }) {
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
      if (touching.length) throw new GtdError('invalid_source');
      return await call();
    });
  };
  const base = sdk();
  const guardedSdk: BbPluginApi['sdk'] = Object.create(base, {
    plugins: { value: Object.create(base.plugins, { callRpc: { value: guardedCall } }) },
  });

  return guardedSdk;
}
