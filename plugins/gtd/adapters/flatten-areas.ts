import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { AreaStandard } from '../application/areas.ts';
import { checkedSaveOutcome } from '../application/action-delivery.ts';
import { sectionSaveResult } from '../contract.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { parseRelationships, renderRelationships, sameRelationships } from '../core/relationships.ts';
import { standardRefusal, standardText } from '../core/standard-section.ts';
import { duplicateTitle, sameValues, type BoundAction } from '../domain/action.ts';
import { readAreaStandard, sqliteAreaStore } from './area-sqlite.ts';
import { noteConflict, vaultRpc } from './obsidian.ts';
import { noteSnapshot, receiptEvidence, type NoteSnapshot } from './owner-notes.ts';
import { type Registry, sameIdentity } from './project-action-registry.ts';
import { obsidianVault, ProjectionHold } from './project-obsidian.ts';
import { sqliteProjectStore, type CatalogScope } from './project-sqlite.ts';
import { scopeFor, type Config } from './settings.ts';
import { normalizedTodo, observeTodo, renderTodo } from './todo-section.ts';
import { scopeEvidence } from './vault-access.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
type Area = { id: string; parent_id: string | null; generation: string; path: string; folder: number };
type Role = { owner_id: string; person_id: string; role: string; position: number; cell: string | null; line: string | null; path: string | null };
type RoleTable = { baseline: string; pending: number; failure: string | null };
type Cleanup = { area_id: string; path: string; expected_hash: string; before: string; after: string; operation_id: string };
const problem = {
  parent_missing: 'A former Area has no valid top-level destination.',
  source_changed: 'The configured vault or its access differs from the catalog.',
  note_conflict: 'Obsidian reports a sync conflict on an affected Area note.',
  note_missing: 'GTD could not find a note it owns or already began updating.',
  note_identity: 'An affected note or owner has a different path, identity or vault grant.',
  note_changed: 'A note changed during the upgrade checks.',
  action_save_pending: 'An affected Area has an unfinished Action save or note move.',
  action_owner_missing: 'An Area has no matching Action owner.',
  action_order: 'The Action order does not account for every current Action.',
  todo_changed: 'The note’s TODO section differs from the Action record.',
  todo_unreadable: 'GTD cannot read or safely update the old TODO section.',
  action_title_collision: 'Two Actions would have the same title in the destination Area.',
  todo_projection: 'GTD cannot safely fit the combined Actions into the destination TODO section.',
  standard_changed: 'The note’s Standard differs from the catalog or is already held.',
  standard_collision: 'The Areas have different Standards or the Standard cannot be copied safely.',
  relationships_changed: 'GTD cannot reconcile the Relationships section with the catalog.',
  role_collision: 'One person has different roles in the Areas being combined.',
  role_person_missing: 'A stored role has no matching Person or Relationships record.',
  child_cleanup_unconfirmed: 'GTD could not verify the Obsidian save for the old TODO section.',
  unavailable: 'GTD could not finish checking the catalog and its Obsidian notes.',
};
type Reason = keyof typeof problem;

export class AreaFlatteningHold extends Error {
  constructor(readonly reason: Reason, readonly areaId?: string) {
    super(problem[reason]);
  }
}
const stop = (reason: Reason, area?: Area): never => { throw new AreaFlatteningHold(reason, area?.id); };
const hasTable = (db: Db, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
export const areaCleanupAttempts = (db: Db) => hasTable(db, 'gtd_area_flattening_writes')
  ? db.prepare<[], { count: number }>('SELECT count(*) AS count FROM gtd_area_flattening_writes').get()!.count : 0;
export const areaFlatteningSummary = (db: Db) => hasTable(db, 'gtd_retired_areas')
  ? { state: 'applied', retiredAreas: db.prepare<[], { count: number }>('SELECT count(*) AS count FROM gtd_retired_areas').get()!.count,
    cleanupOperations: areaCleanupAttempts(db) } : undefined;

type Owner = { area: Area; registry: Registry; order: string[]; actions: BoundAction[]; note: NoteSnapshot | null;
  standard?: AreaStandard; roles: Role[]; table?: RoleTable };

function withoutCheckboxes(note: NoteSnapshot) {
  let text = note.section;
  // Keep the original items, including nested prose, list structure, and links. Remove only checkbox syntax.
  for (const { span } of observeTodo(note.section, note.sectionNewline).reverse())
    text = text.slice(0, span.markerStart) + text.slice(span.textStart);
  if (observeTodo(text, note.sectionNewline).length) throw new Error('checkbox remained');
  return text;
}

/** Before the flat catalog is served, preflight the legacy owners and retire them once. An Obsidian CAS and receipt
 * precede the single catalog transaction. A restart can resume the same save without adopting edited note content. */
export async function flattenAreas(db: Db, sdk: BbPluginApi['sdk'], config: () => Promise<Config>,
  clock: () => number, signal: AbortSignal) {
  if (!hasTable(db, 'gtd_areas')) return;
  const all = db.prepare<[], Area>('SELECT * FROM gtd_areas ORDER BY id').all();
  const children = all.filter(area => area.parent_id !== null);
  if (!children.length) return;
  const byId = new Map(all.map(area => [area.id, area]));
  const parentOf = new Map(children.map(child => {
    const seen = new Set([child.id]);
    let parent = byId.get(child.parent_id!);
    while (parent?.parent_id && !seen.has(parent.id)) {
      seen.add(parent.id);
      parent = byId.get(parent.parent_id);
    }
    if (!parent || parent.parent_id) return stop('parent_missing', child);
    return [child.id, parent] as const;
  }));
  const storedScope = db.prepare<[], { scope: string }>('SELECT scope FROM gtd_project_catalog WHERE slot = 1').get();
  const selected = storedScope && JSON.parse(storedScope.scope) as CatalogScope;
  const selectedScope = async () => {
    const settings = scopeFor(await config());
    return selected && settings.vaultId === selected.source && settings.root === selected.root &&
      settings.areasFolder === selected.areasFolder && settings.folder === selected.projectsFolder;
  };
  if (!selected || !await selectedScope()) return stop('source_changed');
  const { source, root, areasFolder } = selected;
  const folder = posix.join(root, areasFolder);
  const rpc = (method: string, args: Parameters<typeof vaultRpc>[2]) => vaultRpc(sdk, method, args, signal);
  const vault = obsidianVault(sdk, source, root);
  const grant = scopeEvidence.safeParse(await rpc('gtdOwnershipScope', { vaultId: source, root }));
  if (!grant.success || grant.data.state !== 'granted') return stop('source_changed');
  const fingerprint = grant.data.fingerprint;
  const peopleFolder = posix.join(root, 'People');
  const existing = hasTable(db, 'gtd_area_flattening_writes')
    ? db.prepare<[], Cleanup>('SELECT * FROM gtd_area_flattening_writes').all() : [];
  const attempts = new Map(existing.map(entry => [entry.area_id, entry]));
  const aliases = db.prepare<[], { path: string; path_key: string; area_id: string }>('SELECT * FROM gtd_area_aliases').all();

  async function snapshot(area: Area, path: string) {
    if (!path.startsWith(folder + '/')) return stop('note_identity', area);
    const raw = await rpc('noteEvidence', { vaultId: source, path, requireUnconflicted: true, reportMissing: true,
      requiredSection: 'TODO', allowMissingSection: true });
    return raw === null ? null : noteSnapshot.parse(raw);
  }

  const landing = (area: Area) => area.folder ? area.path.replace(/\/$/u, '') + '.md' : area.path;
  async function readOwner(area: Area, checkRelationships: boolean): Promise<Owner> {
    try {
      const record = db.prepare<[string], { checkpoint: string }>(
        'SELECT checkpoint FROM gtd_production_owners WHERE generation = ? AND active = 1').get(area.generation);
      const registry = record && JSON.parse(record.checkpoint) as Registry;
      if (!registry || registry.kind !== 'area' || registry.areaId !== area.id) return stop('action_owner_missing', area);
      if (registry.path !== area.path || registry.source !== source || registry.root !== root ||
          registry.areasFolder !== areasFolder || registry.projectsFolder !== selected!.projectsFolder ||
          !registry.localOnly && registry.fingerprint !== fingerprint) return stop('note_identity', area);
      if (registry.attempt || registry.move || db.prepare(
        "SELECT 1 FROM gtd_production_requests WHERE generation = ? AND state = 'pending'").get(area.generation))
        return stop('action_save_pending', area);

      const stored = db.prepare<[string], { action_order: string }>(
        "SELECT action_order FROM gtd_production_action_owners WHERE kind = 'area' AND id = ?").get(area.generation);
      const order = stored && JSON.parse(stored.action_order) as string[];
      const rows = db.prepare<[string], { id: string; title: string; status: BoundAction['status']; contexts: string }>(
        "SELECT id, title, status, contexts FROM gtd_production_action_rows WHERE owner_kind = 'area' AND owner_id = ? AND present = 1").all(area.generation);
      const rowsById = new Map(rows.map(row => [row.id, row]));
      if (!order || rows.length !== order.length || new Set(order).size !== rows.length || order.some(id => !rowsById.has(id)))
        return stop('action_order', area);
      const actions = order.map(id => ({ ...rowsById.get(id)!, contexts: JSON.parse(rowsById.get(id)!.contexts) as string[] }));
      const path = landing(area);
      const note = await snapshot(area, path);
      if (note && (area.folder || !(registry.localOnly ? note.properties.id === undefined || note.properties.id === area.id
        : sameIdentity(registry, note.properties)))) return stop('note_identity', area);
      if (!note && (!area.folder || !registry.localOnly || attempts.has(area.id))) return stop('note_missing', area);
      const standard = readAreaStandard(db, area.id);
      const table = checkRelationships
        ? db.prepare<[string], RoleTable>('SELECT * FROM gtd_role_tables WHERE owner_id = ?').get(area.id) : undefined;
      const roles = checkRelationships
        ? db.prepare<[string], Role>(`SELECT r.*, p.path FROM gtd_roles r LEFT JOIN gtd_people p ON p.id = r.person_id
          WHERE r.owner_id = ? ORDER BY position`).all(area.id) : [];
      if (roles.some(role => !role.path) || roles.length && !table) return stop('role_person_missing', area);
      if (note) {
        const std = await vault.checkedSection(path, 'Standard', signal);
        const relationships = checkRelationships ? await vault.checkedSection(path, 'Relationships', signal) : null;
        if (!std || std.hash !== note.hash || checkRelationships && relationships?.hash !== note.hash) return stop('note_changed', area);
        const actual = standardText(std.text);
        if (standard?.failure || actual !== (standard?.baseline ?? '') && actual !== standard?.text) return stop('standard_changed', area);
        if (relationships) {
          const wanted = renderRelationships(table?.baseline ?? '', peopleFolder, roles.map(role => ({ ...role, path: role.path! })));
          if (table?.failure || !sameRelationships(relationships.text, table?.baseline ?? '', peopleFolder) &&
              !sameRelationships(relationships.text, wanted, peopleFolder)) return stop('relationships_changed', area);
        }
      }
      return { area, registry, order, actions, note, standard, table, roles };
    } catch (error) {
      if (error instanceof AreaFlatteningHold) throw error;
      if (noteConflict(error) || error instanceof ProjectionHold && error.reason === 'conflict') return stop('note_conflict', area);
      return stop('unavailable', area);
    }
  }

  const owners = new Map<string, Owner>();
  const roleDestinations = new Set<string>();
  // Check every retiring child's section for roles that GTD hasn't taken in. The destination's section matters only for a merge.
  for (const child of children) {
    const owner = await readOwner(child, true);
    owners.set(child.id, owner);
    if (owner.roles.length) roleDestinations.add(parentOf.get(child.id)!.id);
  }
  for (const parent of new Set(parentOf.values())) owners.set(parent.id, await readOwner(parent, roleDestinations.has(parent.id)));
  const parents = new Map<string, { owner: Owner; actions: BoundAction[]; standard: string; roles: Role[] }>();
  const cleanups: Cleanup[] = [];
  const actionValues = (area: Area, text: string, newline?: NoteSnapshot['sectionNewline']) => {
    try { return observeTodo(text, newline); } catch { return stop('todo_unreadable', area); }
  };
  const matchesBaseline = (owner: Owner, text: string) => {
    const seen = actionValues(owner.area, text, owner.note?.sectionNewline);
    const baseline = owner.registry.baseline.actions;
    return seen.length === baseline.length && seen.every(({ value }, index) => sameValues(value, baseline[index]!));
  };
  for (const child of children) {
    const from = owners.get(child.id)!;
    const to = owners.get(parentOf.get(child.id)!.id)!;
    const merged = parents.get(to.area.id) ?? { owner: to, actions: to.actions.slice(), standard: to.standard?.text ?? '', roles: to.roles.slice() };
    parents.set(to.area.id, merged);
    const prior = attempts.get(child.id);
    const note = from.note;
    const oldText = prior?.before ?? note?.section ?? '';
    if (prior && (!note || prior.path !== child.path || note.hash !== prior.expected_hash && note.section !== prior.after))
      return stop('note_changed', child);
    if (note && !from.registry.localOnly && !matchesBaseline(from, oldText)) return stop('todo_changed', child);
    const spans = actionValues(child, oldText, note?.sectionNewline);
    for (const { value } of spans) {
      if (!from.registry.localOnly) break;
      const known = from.actions.find(action => action.title === value.title);
      if (known && !sameValues(known, value)) return stop('todo_changed', child);
      if (!known) from.actions.push({ ...value, id: randomUUID() });
    }
    merged.actions.push(...from.actions);
    if (duplicateTitle(merged.actions) !== undefined) return stop('action_title_collision', child);
    if (note && spans.length) {
      let after: string;
      try { after = withoutCheckboxes({ ...note, section: oldText }); } catch { return stop('todo_unreadable', child); }
      cleanups.push(prior ?? { area_id: child.id, path: child.path, operation_id: noteOperationId(),
        expected_hash: note.hash, before: oldText, after });
    }
    const text = from.standard?.text;
    if (text) {
      if (merged.standard && merged.standard !== text || standardRefusal(text)) return stop('standard_collision', child);
      merged.standard = text;
    }
    for (const role of from.roles) {
      const known = merged.roles.find(other => other.person_id === role.person_id);
      if (known && known.role !== role.role) return stop('role_collision', child);
      if (!known) merged.roles.push(role);
    }
  }
  for (const { owner, actions, roles } of parents.values()) {
    const { baseline } = owner.registry;
    const { note } = owner;
    if (note && (note.sectionMissing && !baseline.missing || !matchesBaseline(owner, note.section)))
      return stop('todo_changed', owner.area);
    const todo = note ? { ...baseline, text: note.section, newline: note.sectionNewline } : baseline;
    try {
      if (renderTodo(todo, actions).length > 16000) return stop('todo_projection', owner.area);
    } catch { return stop('todo_projection', owner.area); }
    if (roleDestinations.has(owner.area.id)) {
      const wanted = renderRelationships(owner.table?.baseline ?? '', peopleFolder, roles.map(role => ({ ...role, path: role.path! })));
      if (wanted.length > 16000 || !parseRelationships(wanted, peopleFolder)) return stop('relationships_changed', owner.area);
    }
  }

  // Only now can the first external write be dispatched. A reserved operation survives a lost reply or restart.
  db.exec(`CREATE TABLE IF NOT EXISTS gtd_area_flattening_writes (
    area_id TEXT PRIMARY KEY, path TEXT NOT NULL, expected_hash TEXT NOT NULL, before TEXT NOT NULL,
    after TEXT NOT NULL, operation_id TEXT NOT NULL
  ) STRICT;`);
  const verifiedHashes = new Map([...owners].map(([id, owner]) => [id, owner.note?.hash]));
  for (const saved of cleanups) {
    const child = byId.get(saved.area_id)!;
    const { path, expected_hash: expectedHash, operation_id: operationId, after: text } = saved;
    const input = { vaultId: source, path, expectedHash, operationId, text, heading: 'TODO' };
    try {
      const receipt = async () => receiptEvidence.nullable().parse(await rpc('noteSaveReceipt', { vaultId: source, path, operationId }));
      const note = await snapshot(child, path);
      const planned = owners.get(child.id)!.note;
      if (!note || note.hash !== planned?.hash) return stop('note_changed', child);
      let proof = await receipt();
      if (!proof) {
        if (note.hash !== expectedHash) return stop('child_cleanup_unconfirmed', child);
        const retry = attempts.has(child.id);
        if (!retry) db.prepare('INSERT INTO gtd_area_flattening_writes VALUES (?, ?, ?, ?, ?, ?)')
          .run(child.id, path, expectedHash, saved.before, text, operationId);
        const reply = sectionSaveResult.parse(await (retry ? rpc('replayLocalMutation', { ...input, type: 'section' }) : rpc('writeNoteSection', input)));
        if (reply.operationId !== operationId) return stop('child_cleanup_unconfirmed', child);
        proof = await receipt();
        if (reply.outcome === 'not_saved' && !proof) {
          db.prepare('DELETE FROM gtd_area_flattening_writes WHERE area_id = ?').run(child.id);
          return stop('child_cleanup_unconfirmed', child);
        }
      }
      const result = checkedSaveOutcome(expectedHash, { receipt: proof?.outcome ?? null, receiptHash: proof?.hash, receiptPreviousHash: proof?.previousHash });
      const readback = await snapshot(child, path);
      if (result.state !== 'saved' || !readback || readback.sectionMissing ||
          readback.section !== normalizedTodo(text, readback.sectionNewline) ||
          JSON.stringify(readback.properties) !== JSON.stringify(note.properties))
        return stop('child_cleanup_unconfirmed', child);
      verifiedHashes.set(child.id, readback.hash);
    } catch (error) {
      if (error instanceof AreaFlatteningHold) throw error;
      return stop('child_cleanup_unconfirmed', child);
    }
  }
  if (!await selectedScope()) return stop('source_changed');
  for (const { area } of owners.values()) {
    if ((await snapshot(area, landing(area)))?.hash !== verifiedHashes.get(area.id)) return stop('note_changed', area);
  }
  // Keep the original Area, section versions and relationship rows as migration evidence. Action and Project
  // journals still name their original owners and are linked by the retired Area's ID and generation.
  db.transaction(() => {
    signal.throwIfAborted();
    const catalog = sqliteProjectStore(db, undefined, clock);
    const areas = sqliteAreaStore(db);
    db.exec(`CREATE TABLE IF NOT EXISTS gtd_retired_areas (
      id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, record TEXT NOT NULL, retired_at INTEGER NOT NULL
    ) STRICT;`);
    const projectMap = new Map<string, string>();
    for (const child of children) {
      const parent = parentOf.get(child.id)!;
      const owner = owners.get(child.id)!;
      const refs = new Set([child.id, child.path, ...aliases.filter(alias => alias.area_id === child.id).map(alias => alias.path)]);
      for (const ref of refs) {
        db.prepare('INSERT INTO gtd_retired_area_refs VALUES (?, ?)').run(ref, parent.id);
        projectMap.set(ref, parent.id);
      }
      db.prepare('INSERT INTO gtd_retired_areas VALUES (?, ?, ?, ?)').run(child.id, parent.id,
        JSON.stringify({ area: child, actionIds: owner.actions.map(action => action.id),
          standard: owner.standard, roles: owner.roles, table: owner.table }), clock());
      db.prepare('DELETE FROM gtd_area_aliases WHERE area_id = ?').run(child.id);
      db.prepare('DELETE FROM gtd_area_standards WHERE area_id = ?').run(child.id);
      db.prepare('DELETE FROM gtd_roles WHERE owner_id = ?').run(child.id);
      db.prepare('DELETE FROM gtd_role_tables WHERE owner_id = ?').run(child.id);
      for (const action of owner.actions) {
        if (owner.order.includes(action.id)) continue;
        db.prepare("INSERT INTO gtd_production_action_rows VALUES (?, 'area', ?, ?, ?, ?, 1, 1)")
          .run(action.id, child.generation, action.title, action.status, JSON.stringify(action.contexts));
      }
      db.prepare("UPDATE gtd_production_action_rows SET owner_id = ? WHERE owner_kind = 'area' AND owner_id = ?")
        .run(parent.generation, child.generation);
      db.prepare("UPDATE gtd_production_action_owners SET action_order = '[]' WHERE kind = 'area' AND id = ?").run(child.generation);
      db.prepare('UPDATE gtd_production_owners SET active = 0, checkpoint = ? WHERE generation = ?')
        .run(JSON.stringify({ ...owner.registry, active: false }), child.generation);
      db.prepare('DELETE FROM gtd_areas WHERE id = ?').run(child.id);
    }
    for (const { owner, actions, standard, roles } of parents.values()) {
      db.prepare("UPDATE gtd_production_action_owners SET action_order = ? WHERE kind = 'area' AND id = ?")
        .run(JSON.stringify(actions.map(action => action.id)), owner.area.generation);
      if (standard !== (owner.standard?.text ?? '')) {
        areas.store.putStandard(owner.area.id, { text: standard, revision: (owner.standard?.revision ?? 0) + 1,
          baseline: owner.standard?.baseline ?? '', version: owner.standard?.version ?? null, pending: true, failure: null });
      }
      const rows = roles.slice(owner.roles.length);
      if (rows.length) {
        let position = Math.max(0, ...owner.roles.map(role => role.position));
        for (const role of rows) db.prepare('INSERT INTO gtd_roles VALUES (?, ?, ?, ?, ?, ?)')
          .run(owner.area.id, role.person_id, role.role, ++position, role.cell, role.line);
        db.prepare(`INSERT INTO gtd_role_tables VALUES (?, '', 1, 1, NULL) ON CONFLICT(owner_id) DO UPDATE SET
          revision = revision + 1, pending = 1`).run(owner.area.id);
      }
    }
    for (const project of catalog.store.list()) {
      if (!project.areaIds.some(id => projectMap.has(id))) continue;
      const areaIds = [...new Set(project.areaIds.map(id => projectMap.get(id) ?? id))];
      const after = { ...project, areaIds };
      catalog.store.save(after);
      catalog.store.journal({ requestId: 'area-flattening:' + project.id, projectId: project.id, command: 'assign', before: project, after });
    }
  }).immediate();
  return { areas: children.length, notes: cleanups.length };
}
