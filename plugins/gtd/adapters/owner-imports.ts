import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { AreaState } from '../application/areas.ts';
import type { ProjectState } from '../application/projects.ts';
import type { ActionTarget } from '../core/actions.ts';
import { deferDate, projectAreaIds, type AreaSnapshot, type ProjectSnapshot } from '../core/model.ts';
import { pathKey } from '../core/path-key.ts';
import type { ActionValues } from '../domain/action.ts';
import type { ImportedArea, SqliteAreas } from './area-sqlite.ts';
import type { OwnerActions } from './owner-actions.ts';
import type { OwnerBinding } from './owner-binding.ts';
import { Hold, reason } from './owner-holds.ts';
import { isDeclaredAreaId, stableProjectId, type Inventory, type OwnerInventory, type Review } from './owner-inventory.ts';
import type { NoteSnapshot, OwnerNotes } from './owner-notes.ts';
import { ownerKind, projectIdKey, type Binding, type productionActionRegistry, type Registry } from './project-action-registry.ts';
import type { CatalogScope, ImportedProject, MoveHistory, SqliteProjects } from './project-sqlite.ts';
import { observeTodo } from './todo-section.ts';
import { scopeOf, type VaultAccess } from './vault-access.ts';

/**
 * GTD's one-time imports of the Project catalog and of the Areas, including adopting each Area's note as its owner's.
 * Each imports everything in one transaction or reports why it must wait. Reads the vault; writes nothing to it.
 */

type Registered = ReturnType<typeof productionActionRegistry>;

export function ownerImports({ catalog, areas, registry, access, snapshot, listing, legacyEvidence, activate, initializeLocalActions }: {
  catalog?: SqliteProjects; areas?: SqliteAreas; registry: Pick<Registered, 'activePath' | 'activeBindings' | 'put'>;
  access: Pick<VaultAccess, 'selection' | 'refreshAccess'>; snapshot: OwnerNotes['snapshot'];
  listing: Pick<OwnerInventory, 'inventory' | 'identity' | 'inspect'>;
  legacyEvidence: (binding: Binding) => { held: boolean };
  activate: OwnerBinding['activate']; initializeLocalActions: OwnerActions['initializeLocalActions'] }) {
  const { put } = registry;
  const { selection, refreshAccess } = access;
  const { inventory, identity, inspect } = listing;
  const activePath = ({ source, id }: Pick<ActionTarget, 'source' | 'id'>) => registry.activePath(source, pathKey(id));
  const activeTarget = (target: ActionTarget) => {
    const row = activePath(target);
    return row?.path === target.id && target.kind === ownerKind(row) && !row.move ? row : undefined;
  };
  function importProblem(evidence: Inventory, path: string, error: unknown) {
    const id = evidence.paths.get(pathKey(path))?.[0]?.properties.id;
    if (!stableProjectId.safeParse(id).success) return 'missing_id';
    if (evidence.identities.get(projectIdKey(id as string))!.length > 1) return 'duplicate_id';
    const category = reason(error);
    return category === 'binding' ? 'note_layout' : category === 'legacy_pending' ? 'pending_change' : category;
  }
  /**
   * Import every Area once, in one transaction, or report why it must wait. Reads the vault; writes nothing to it.
   * An Area whose Actions GTD holds keeps them. Any other Area's TODO section is read exactly, or the import waits.
   */
  async function importAreas(readAreas: (signal: AbortSignal) => Promise<AreaSnapshot>, signal: AbortSignal) {
    if (!catalog?.scope() || !areas) return { state: 'waiting' as const, reason: 'projects' };
    if (areas.imported()) return { state: 'imported' as const };
    try {
      const selected = await selection();
      const listed = await readAreas(signal);
      if (!listed.complete || listed.source.id !== selected.source) return { state: 'waiting' as const, reason: 'vault_incomplete' };
      const evidence = await inventory(selected, signal, 'area');
      const stem = (path: string) => path.replace(/\/$|\.md$/u, '');
      const problems: { title: string; reason: string }[] = [];
      const candidates: { area: AreaState; path: string; aliases: string[]; owner?: Registry; undeclared: boolean;
        note?: NoteSnapshot; values: ActionValues[] }[] = [];
      const add = async (title: string, path: string, parentId: string | null, owner: Registry | undefined, aliases: string[]) => {
        try {
          const entries = evidence.paths.get(pathKey(path));
          if (entries && entries.length > 1) throw new Hold('binding');
          const declared = entries?.[0].properties.id;
          if (declared !== undefined && !isDeclaredAreaId(declared)) return problems.push({ title, reason: 'id_not_an_area_id' });
          if (declared !== undefined && evidence.identities.get(projectIdKey(declared))!.length > 1)
            return problems.push({ title, reason: 'duplicate_id' });
          if (owner?.kind === 'area' && declared !== undefined && owner.areaId !== declared) return problems.push({ title, reason: 'owner_mismatch' });
          const id = declared ?? (owner?.kind === 'area' ? owner.areaId : 'area-' + randomUUID());
          const note = !owner && entries ? await snapshot({ source: selected.source, path }, signal) : undefined;
          const values = note ? observeTodo(note.section, note.sectionNewline).map(row => row.value) : [];
          candidates.push({ area: { id, title, parentId, folder: path.endsWith('/') }, path, aliases, owner, undeclared: declared === undefined,
            note, values });
        } catch (error) {
          signal.throwIfAborted();
          const category = reason(error);
          problems.push({ title, reason: category === 'section' ? 'todo_unreadable' : category === 'binding' ? 'note_layout' : category });
        }
      };
      const found = new Set<string>();
      for (const area of listed.areas) {
        // An Area that is only a folder keeps what GTD holds for its note's old path, which becomes an alias.
        const landing = area.id.endsWith('/') ? stem(area.id) + '.md' : area.id;
        const aliases = landing !== area.id && !evidence.paths.has(pathKey(landing)) ? [landing] : [];
        const owner = [area.id, ...aliases].map(path => registry.activePath(selected.source, pathKey(path))).find(row => row?.kind === 'area');
        if (owner) found.add(pathKey(owner.path));
        await add(area.title, area.id, null, owner, aliases);
      }
      // A nested note a Project is filed in becomes a child Area of the Area it is in.
      // A listed Area with a problem, or a note within one, already has its problem listed.
      const within = (ref: string) => listed.areas.find(area => ref === area.id || ref === stem(area.id) + '.md' || ref.startsWith(stem(area.id) + '/'));
      for (const ref of new Set(catalog.store.list().flatMap(project => project.areaIds))) {
        if (candidates.some(({ path, aliases }) => path === ref || aliases.includes(ref))) continue;
        const parent = candidates.find(({ area, path }) => area.parentId === null && ref.startsWith(stem(path) + '/'));
        if (parent) await add(posix.basename(ref.replace(/\/$/u, ''), '.md'), ref, parent.area.id, undefined, []);
        else if (!within(ref)) problems.push({ title: posix.basename(ref, '.md'), reason: 'area_outside_areas' });
      }
      // A request accepted before the import that touches an Area must settle first.
      for (const { area, path } of candidates)
        if (legacyEvidence({ ...scopeOf(selected), path, kind: 'area', areaId: area.id, fingerprint: '' }).held)
          problems.push({ title: area.title, reason: 'pending_change' });
      // Every Area whose Actions GTD holds must be found, so none of them is left behind.
      for (const row of registry.activeBindings(selected.source))
        if (row.kind === 'area' && !found.has(pathKey(row.path)))
          problems.push({ title: posix.basename(row.path, '.md'), reason: 'owner_unmatched' });
      if (problems.length) return { state: 'waiting' as const, reason: 'areas', problems };
      const access = await refreshAccess(selected, true);
      signal.throwIfAborted();
      if (!access) throw new Hold(access === null ? 'scope' : 'unavailable');
      const imported = areas.importAreas(() => candidates.map(({ area, path, aliases, owner, undeclared, note, values }): ImportedArea => {
        if (owner) {
          // A held owner whose note has gone keeps its Actions in GTD only.
          if (path !== owner.path) put({ ...owner, path, localOnly: true, hold: undefined, identityHeld: undefined });
          return { area, path, aliases, generation: owner.generation };
        }
        const generation = randomUUID();
        if (!note) initializeLocalActions(selected, area.id, generation, 'area', path);
        else activate({ binding: { ...scopeOf(selected), path, kind: 'area', areaId: area.id, ...(undeclared ? { undeclared: true as const } : {}),
          fingerprint: access }, note, values, legacyRevision: '', identityRevision: '' }, generation);
        return { area, path, aliases, generation };
      }), toId => catalog.rewriteAreas(toId));
      return { state: 'imported' as const, ...imported };
    } catch (error) {
      if (signal.aborted) return { state: 'waiting' as const, reason: 'cancelled' };
      return { state: 'waiting' as const, reason: reason(error) };
    }
  }
  /** Import the complete Project catalog in one transaction, or report why it must wait. A dry run only reports. */
  async function importCatalog(readCatalog: (signal: AbortSignal) => Promise<{ projects: ProjectSnapshot; areas: AreaSnapshot }>,
    check: (scope: CatalogScope, records: { project: ProjectState; path: string }[], signal: AbortSignal) => Promise<{ id: string; reason: string }[]>,
    history: (source: string) => MoveHistory, signal: AbortSignal, dryRun = false) {
    if (!catalog) return { state: 'waiting' as const, reason: 'unavailable' };
    if (catalog.scope()) return { state: 'imported' as const };
    try {
      const selected = await selection();
      const { projects, areas } = await readCatalog(signal);
      const incomplete = { state: 'waiting' as const, reason: 'vault_incomplete' };
      if (!projects.complete || projects.source.id !== selected.source) return incomplete;
      const evidence = await inventory(selected, signal, 'project', ['id', 'defer-until']);
      if (projects.projects.length !== evidence.paths.size) return incomplete;
      const problems: { title: string; reason: string }[] = [];
      const candidates: { project: ProjectState; path: string; row?: Registry; checked?: Review }[] = [];
      for (const project of projects.projects) {
        signal.throwIfAborted();
        try {
          const { id } = identity(evidence, project.id);
          const row = activeTarget({ kind: 'project', source: selected.source, id: project.id });
          const deferUntil = deferDate.safeParse(evidence.paths.get(pathKey(project.id))![0].properties['defer-until']).data;
          const state: ProjectState = { id, title: project.title, status: project.status, areaIds: [...projectAreaIds(project)],
            deferUntil: project.status === 'deferred' && deferUntil || null };
          candidates.push({ project: state, path: project.id, row, checked: row ? undefined : await inspect(selected, evidence, project.id, signal) });
        } catch (error) {
          signal.throwIfAborted();
          problems.push({ title: project.title, reason: importProblem(evidence, project.id, error) });
        }
      }
      const scope = { ...selected, ...(areas.complete && areas.source.id === selected.source && { areas: areas.areas }),
        ...(projects.source.obsidian && { obsidian: projects.source.obsidian }) };
      // Projecting a just-imported Project must change nothing in its note. Areas it cannot read are left unread, not cleared.
      const titles = new Map(candidates.map(({ project }) => [project.id, project.title]));
      const information: typeof problems = [], unread = new Set<string>();
      for (const { id, reason } of await check(scope, candidates, signal)) {
        if (reason.startsWith('area_')) { unread.add(id); information.push({ title: titles.get(id)!, reason }); }
        else problems.push({ title: titles.get(id)!, reason });
      }
      if (dryRun) return { state: 'checked' as const, projects: candidates.length, problems, information };
      if (problems.length) return { state: 'waiting' as const, reason: 'projects', problems };
      // Activation checks each new owner against a fresh grant for the selected folder.
      const access = await refreshAccess(selected, true);
      signal.throwIfAborted();
      if (!access) throw new Hold(access === null ? 'scope' : 'unavailable');
      const imported = catalog.importCatalog(scope, () => candidates.map(({ project, path, row, checked }): ImportedProject =>
        ({ project, generation: row?.generation ?? activate(checked!).generation, path, ...(unread.has(project.id) && { areasRead: false }) })),
      history(selected.source));
      return { state: 'imported' as const, projects: candidates.length, areasNotRead: unread.size, ...imported };
    } catch (error) {
      if (signal.aborted) return { state: 'waiting' as const, reason: 'cancelled' };
      return { state: 'waiting' as const, reason: reason(error) };
    }
  }
  return { importAreas, importCatalog };
}
