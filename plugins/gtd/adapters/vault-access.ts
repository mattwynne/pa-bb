import { z } from 'zod';
import { digest } from '../core/digest.ts';
import { noteEvidence, relativeFolder, vaultIdSchema, type vaultRpc } from './obsidian.ts';
import { Hold } from './owner-holds.ts';
import type { Binding, productionActionRegistry } from './project-action-registry.ts';

/**
 * Whether GTD may act on the selected vault folder for an owner: the folders the settings select, and Obsidian's grant
 * for them, which GTD records and checks each owner against. A grant is asked again at most every 5 seconds unless a
 * caller needs a fresh one; one question at a time per folder.
 */

/** How GTD calls the Obsidian plugin. */
export type ObsidianCall = (method: string, input: Parameters<typeof vaultRpc>[2], signal: AbortSignal) => ReturnType<typeof vaultRpc>;
/** The vault folder the settings select, as the settings give it. */
export type Selection = { vaultId: string; projectsFolder: string; areasFolder: string };
/** The vault folder an owner's binding was made in. */
export type Selected = Pick<Binding, 'source' | 'root' | 'projectsFolder' | 'areasFolder'>;
/** Obsidian's grant: its fingerprint, null when denied, undefined when Obsidian did not answer. */
export type ScopeAccess = string | null | undefined;
export const scopeOf = ({ source, root, projectsFolder, areasFolder }: Selected) => ({ source, root, projectsFolder, areasFolder });

export const scopeEvidence = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('granted'), fingerprint: noteEvidence.shape.hash }), z.strictObject({ state: z.literal('denied') }),
]);

export function vaultAccess({ select, rpc, grants, warn }: { select: () => Promise<Selection>; rpc: ObsidianCall;
  grants: Pick<ReturnType<typeof productionActionRegistry>, 'scopeAccess' | 'recordScopeAccess'>; warn: (message: string) => void }) {
  async function selection() {
    const { vaultId, projectsFolder, areasFolder } = await select();
    const [source, ...parts] = vaultId.split('/');
    const root = parts.join('/');
    if (!vaultIdSchema.safeParse(source).success || vaultId === '__none__' || root && !relativeFolder.safeParse(root).success ||
        !relativeFolder.safeParse(projectsFolder).success || !relativeFolder.safeParse(areasFolder).success) throw new Hold('scope');
    return { source, root, projectsFolder, areasFolder };
  }
  async function scope(binding: Binding) {
    if (digest(await selection()) !== digest(scopeOf(binding))) throw new Hold('scope');
  }
  const accessChecks = new Map<string, Promise<ScopeAccess>>();
  let lastAccess: { key: string; checkedAt: number; state: ScopeAccess } | undefined;
  function refreshAccess({ source, root }: Pick<Binding, 'source' | 'root'>, fresh: boolean) {
    const key = JSON.stringify([source, root]);
    const running = accessChecks.get(key);
    if (running) return running;
    if (!fresh && lastAccess?.key === key && performance.now() - lastAccess.checkedAt < 5000)
      return Promise.resolve(lastAccess.state);
    const check = rpc('gtdOwnershipScope', { vaultId: source, root }, AbortSignal.timeout(5000)).then(raw => {
      const parsed = scopeEvidence.safeParse(raw);
      if (!parsed.success) return undefined;
      const grant = parsed.data;
      const fingerprint = grant.state === 'denied' ? null : grant.fingerprint;
      const previous = grants.scopeAccess(source, root);
      grants.recordScopeAccess(source, root, fingerprint);
      if (previous?.fingerprint !== fingerprint && (fingerprint === null || previous?.fingerprint))
        warn('GTD ownership stage=access outcome=changed reason=scope');
      return fingerprint;
    }, () => undefined).then(state => {
      lastAccess = { key, state, checkedAt: performance.now() };
      return state;
    }).finally(() => accessChecks.delete(key));
    accessChecks.set(key, check);
    return check;
  }
  function assertAccess(binding: Binding) {
    if (grants.scopeAccess(binding.source, binding.root)?.fingerprint !== binding.fingerprint) throw new Hold('scope');
  }
  function requireGrant(binding: Binding, access: ScopeAccess) {
    if (access === undefined) {
      if (grants.scopeAccess(binding.source, binding.root)) assertAccess(binding);
      throw new Hold('unavailable');
    }
    if (access !== binding.fingerprint) throw new Hold('scope');
    assertAccess(binding);
  }
  async function directory(binding: Binding, signal: AbortSignal) {
    signal.throwIfAborted();
    const access = await refreshAccess(binding, true);
    signal.throwIfAborted();
    requireGrant(binding, access);
  }
  return { selection, scope, refreshAccess, assertAccess, requireGrant, directory };
}
export type VaultAccess = ReturnType<typeof vaultAccess>;
