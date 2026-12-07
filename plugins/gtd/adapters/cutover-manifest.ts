import { createHash } from 'node:crypto';
import type { stageShadow } from '../application/shadow.ts';
import type { RecordKind } from '../domain/shadow.ts';
import type { ShadowScope } from './obsidian-shadow.ts';

const fields: Record<RecordKind, readonly string[]> = {
  project: ['title', 'status', 'defer-until', 'area', 'TODO', 'relationships',
    'Correspondence', 'Active conversations', 'Archived conversations', 'Snoozed conversations'],
  area: ['title', 'TODO', 'relationships'],
  context: ['title', 'color'],
  person: ['name', 'organization'],
};

type Evidence = Pick<ReturnType<typeof stageShadow>, 'bindings' | 'declaredPaths' | 'legacyReferences' | 'coverage'>;
export function cutoverManifest(scope: ShadowScope, evidence: Evidence, inventory: {
  watchRevision: string | null;
  inventoryRevision: string;
  unmappedNotes: string[];
}, fingerprint: string | null) {
  const aliases = new Map<string, { kind: RecordKind; path: string; ids: Set<string> }>();
  for (const { kind, path, id } of [...evidence.declaredPaths, ...evidence.bindings]) {
    const key = JSON.stringify([kind, path]);
    const entry = aliases.get(key) ?? { kind, path, ids: new Set<string>() };
    entry.ids.add(id);
    aliases.set(key, entry);
  }
  const reviewed = {
    version: 1, scope, fingerprint, inventory,
    bindings: evidence.bindings.map(binding => ({
      ...binding,
      fields: binding.kind === 'area' && !binding.actionIds ? ['title'] : fields[binding.kind],
    })),
    aliases: [...aliases.values()].map(({ kind, path, ids }) => ({
      kind, path, candidates: [...ids].sort(), resolution: ids.size > 1 ? 'ambiguous' : 'unreviewed',
    })),
    references: evidence.legacyReferences,
    coverage: evidence.coverage,
  };
  const revision = createHash('sha256').update(JSON.stringify(reviewed)).digest('hex');
  return { ...reviewed, revision };
}

// This is a boundary report. A passed revision comparison carries no
// authority to dispatch, or to infer that old work has been delivered.
export function rehearseCutover(reviewed: string, observed: ReturnType<typeof cutoverManifest>, legacy: {
  pending: number;
  unresolved: number;
  providerPending: boolean | null;
}) {
  const findings = ['writer_coverage_unverified', 'physical_note_identity_unverified'];
  if (reviewed !== observed.revision) findings.unshift('manifest_changed');
  if (legacy.pending) findings.push('legacy_pending');
  if (legacy.unresolved || legacy.providerPending === null) findings.push('legacy_receipts_unresolved');
  if (legacy.providerPending) findings.push('provider_pending');
  if (!observed.fingerprint) findings.push('physical_scope_unverified');
  if (observed.aliases.some(alias => alias.resolution === 'ambiguous')) findings.push('ambiguous_alias');
  if (observed.bindings.some(binding => binding.certainty === 'provisional')) findings.push('provisional_identity');
  return { state: 'held' as const, authority: 'legacy' as const, observedRevision: observed.revision, findings, legacy };
}
