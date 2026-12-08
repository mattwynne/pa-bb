import { sameValues, type ActionValues } from '../domain/action.ts';
import type { Candidate, Identity, Observation, RecordKind } from '../domain/shadow.ts';
import type { ActionStore } from './action-store.ts';
import { actionApplication } from './actions.ts';

export type Binding = Identity & { path: string; hash: string | null; declaredId: string | null };
type SavedBinding = Omit<Binding, 'key'> & { id: string; actionIds?: string[]; topLevelActionIds?: string[] };
type DeclaredPath = { kind: RecordKind; path: string; id: string };
type Surface = 'projects' | 'areas' | 'actions' | 'contexts' | 'people' | 'roles' | 'correspondence' | 'nextActions';
type Coverage = 'shared_rule_round_trip' | 'independent_query_parity' | 'imported' | 'different' | 'unverified';
export type Finding = { reason: string; path?: string; surface?: Surface; id?: string; declaredId?: string };
// Comparable evidence uses ordered values. The adapter orders sets and maps
// before submitting them, so their source iteration order carries no meaning.
export type Comparable = string | null | readonly Comparable[];
export type SharedComparison = {
  surface: Exclude<Surface, 'actions' | 'nextActions'>;
  candidate: Comparable | undefined;
  legacy: Comparable | undefined;
  path?: string;
};

type Comparison = SharedComparison | (Omit<SharedComparison, 'surface'> & { surface: 'actions' | 'nextActions' });

export class ShadowHold extends Error {
  constructor(readonly finding: Finding, readonly evidence?: ReturnType<typeof compareShadow>) { super(finding.reason); }
}

type Snapshot = {
  bindings: SavedBinding[];
  declaredPaths: DeclaredPath[];
  legacyReferences: unknown;
};

export interface ShadowStore {
  transaction<T>(scope: string, stage: (store: {
    previous: Snapshot | null;
    reserve(identity: Identity): string;
    actions: ActionStore;
    save(records: Candidate[], snapshot: Snapshot): void;
    readRecords(): Candidate[];
  }) => T): T;
}

const declaredIdPattern = /^(project|area)[-_][a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const isDeclaredIdentity = (kind: 'project' | 'area', value: unknown): value is string =>
  typeof value === 'string' && declaredIdPattern.test(value) && value.startsWith(kind);

export function identifyObservation(kind: RecordKind, path: string, hash: string | null, idValue: unknown,
  digest: (value: unknown) => string): Binding {
  let declaredId: string | null = null;
  if ((kind === 'project' || kind === 'area') && idValue !== undefined) {
    if (!isDeclaredIdentity(kind, idValue)) {
      throw new ShadowHold({ reason: 'invalid_declared_identity', path });
    }
    declaredId = idValue;
  }
  return { kind, path, hash, declaredId, certainty: declaredId ? 'declared' : 'provisional',
    key: digest([kind, declaredId ?? path, declaredId ? null : hash]) };
}

export function checkContinuity(previous: readonly SavedBinding[], current: readonly SavedBinding[],
  visiblePaths: ReadonlySet<string>): Finding[] {
  const ids = new Set(current.map(row => row.id));
  const findings: Finding[] = [];
  for (const prior of previous) {
    if (prior.certainty === 'declared' && !ids.has(prior.id)) {
      findings.push({ reason: 'established_identity_missing', path: prior.path, id: prior.id, declaredId: prior.declaredId! });
    } else if (prior.certainty === 'provisional' && !visiblePaths.has(prior.path)) {
      findings.push({ reason: 'previous_path_missing', path: prior.path, id: prior.id });
    }
  }
  return findings;
}

export function compareShadow(comparisons: readonly Comparison[]) {
  const coverage: Record<Surface, Coverage> = {
    projects: 'unverified', areas: 'unverified', actions: 'unverified', contexts: 'unverified',
    people: 'unverified', roles: 'unverified', nextActions: 'unverified',
    correspondence: 'unverified',
  };
  const findings: Finding[] = [];
  const unknown = new Set<Comparison['surface']>();
  for (const { surface, candidate, legacy, path } of comparisons) {
    if (candidate === undefined || legacy === undefined) {
      unknown.add(surface);
      continue;
    }
    if (JSON.stringify(candidate) !== JSON.stringify(legacy)) {
      coverage[surface] = 'different';
      findings.push({ reason: 'semantic_difference', surface, ...(path && { path }) });
    } else if (coverage[surface] !== 'different') {
      coverage[surface] = surface === 'actions' || surface === 'nextActions' ? 'independent_query_parity' : 'shared_rule_round_trip';
    }
  }
  for (const surface of unknown) if (coverage[surface] !== 'different') coverage[surface] = 'unverified';
  return { coverage, findings };
}

// The adapter supplies legacy read results translated to domain values. A
// missing filter means the complete ordered list, and [] means all open rows.
export type LegacyActionQuery = { key: string; contexts?: (string | null)[]; expected: ActionValues[] };
export type LegacyNextQuery = { key: string; topLevel: number[]; expected: ActionValues[] };
const actionValue = ({ title, status, contexts }: ActionValues) => [title, status, contexts] as const;

export function stageShadow(store: ShadowStore, scope: string, input: {
  observations: Observation[];
  bindings: ReadonlyMap<string, Binding>;
  visiblePaths: ReadonlySet<string>;
  legacyActions: LegacyActionQuery[];
  legacyNext: LegacyNextQuery[];
  observationFindings: readonly Finding[];
  sharedComparisons(records: Candidate[]): SharedComparison[];
  legacyReferences(snapshot: Pick<Snapshot, 'bindings' | 'declaredPaths'>): unknown;
}, newId: () => string, evidenceLimit: number) {
  return store.transaction(scope, ({ previous, reserve, actions: actionStore, save, readRecords }) => {
    const ids = new Map(input.observations.map(row => [row.key, reserve(row)]));
    const resolve = (key: string) => {
      const id = ids.get(key);
      if (!id) throw new ShadowHold({ reason: 'unresolved_reference' });
      return id;
    };
    const records = input.observations.map((row): Candidate => {
      const id = resolve(row.key);
      if (row.kind !== 'project' && row.kind !== 'area') return { ...row, id };
      const roles = row.roles?.map(role => ({ ...role, person: resolve(role.person) }));
      if (row.kind === 'area') return { ...row, id, ...(roles && { roles }) };
      return { ...row, id, roles: roles!, areas: row.areas.map(resolve), areaGroups: row.areaGroups.map(resolve) };
    });
    const bindings: SavedBinding[] = records.map(row => {
      const { path, hash, declaredId } = input.bindings.get(row.key)!;
      return { kind: row.kind, path, hash, declaredId, id: row.id, certainty: row.certainty };
    });
    const continuity = checkContinuity(previous?.bindings ?? [], bindings, input.visiblePaths);
    const missing = continuity.filter(finding => finding.reason === 'established_identity_missing');
    if (missing.length) {
      throw new ShadowHold(missing[0], { coverage: compareShadow([]).coverage, findings: missing });
    }

    if (input.observationFindings.length) throw new ShadowHold({ reason: 'unresolved_observation' });

    const actions = actionApplication(actionStore, newId);
    const owners = new Map<string, { kind: 'project' | 'area'; id: string }>();
    for (const [index, row] of records.entries()) {
      if ((row.kind !== 'project' && row.kind !== 'area') || row.actions === undefined) continue;
      const owner = { kind: row.kind, id: row.id };
      owners.set(row.key, owner);
      const baseline = actionStore.read(owner) ? actions.queries.list(owner).map(action => ({ id: action.id, title: action.title, status: action.status, contexts: action.contexts })) : undefined;
      if (!baseline || row.actions.length !== baseline.length || row.actions.some((action, i) => !sameValues(action, baseline[i]))) {
        const result = actions.commands.execute({ kind: 'reconcile', requestId: newId(), owner, actions: row.actions, baseline });
        if ('reason' in result) throw new ShadowHold({ reason: result.reason, path: bindings[index].path });
      }
      bindings[index].actionIds = actions.queries.list(owner).map(action => action.id);
    }
    const nextComparisons: Comparison[] = [];
    for (const { key, topLevel, expected } of input.legacyNext) {
      const owner = owners.get(key);
      const binding = owner && bindings.find(row => row.id === owner.id);
      const ids = binding?.actionIds;
      const eligible = ids && new Set(topLevel.map(index => ids[index]));
      if (binding && eligible) binding.topLevelActionIds = [...eligible];
      const actual = owner && actions.queries.next(owner, eligible);
      nextComparisons.push({ surface: 'nextActions', candidate: actual?.map(actionValue), legacy: expected.map(actionValue),
        path: input.bindings.get(key)?.path });
    }

    // Save provisionally inside the same transaction. Parity compares the
    // persisted query results and any refusal rolls back the entire import.
    const declaredPaths = [...new Map([...(previous?.declaredPaths ?? []),
      ...bindings.filter(row => row.declaredId).map(({ kind, path, id }) => ({ kind, path, id }))]
      .map(row => [JSON.stringify([row.kind, row.path, row.id]), row])).values()];
    const snapshot = { bindings, declaredPaths, legacyReferences: input.legacyReferences({ bindings, declaredPaths }) };
    if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > evidenceLimit) throw new ShadowHold({ reason: 'evidence_limit' });
    save(records, snapshot);
    const comparisons: Comparison[] = [...input.sharedComparisons(readRecords()), ...nextComparisons];
    for (const { key, contexts, expected } of input.legacyActions) {
      const owner = owners.get(key);
      const actual = owner && (contexts === undefined ? actions.queries.list(owner) : actions.queries.open(owner, contexts));
      comparisons.push({ surface: 'actions', candidate: actual?.map(actionValue), legacy: expected.map(actionValue), path: input.bindings.get(key)?.path });
    }
    const compared = compareShadow(comparisons);
    if (compared.findings.length) throw new ShadowHold({ reason: 'parity_difference' }, compared);

    return { ...snapshot, coverage: compared.coverage, findings: continuity };
  });
}
