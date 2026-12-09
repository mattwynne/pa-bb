import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { ProjectState } from '../application/projects.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { relationshipTable, relationshipsHeading } from '../core/relationships.ts';
import { pathKey } from '../core/path-key.ts';
import type { SqliteProjects } from './project-sqlite.ts';
import { areaLookup, noteEvidence, projectFromNote, readVaultInventory, vaultRpc } from './obsidian.ts';

/** The vault operations the projection needs. Paths are vault-relative. */
export interface ProjectVault {
  /** All notes and folders below the given folders, with the requested frontmatter fields. Throws unless complete. */
  inventory(folders: string[], signal: AbortSignal): Promise<{ notes: { path: string; properties: Record<string, unknown> }[]; folders: string[] }>;
  note(path: string, signal: AbortSignal): Promise<{ hash: string; properties: Record<string, unknown> } | null>;
  /** Throws unless the move was made. */
  move(path: string, destination: string, kind: 'note' | 'folder', expectedHash: string | undefined, signal: AbortSignal): Promise<void>;
  create(path: string, text: string, signal: AbortSignal): Promise<void>;
  setProperties(path: string, expectedHash: string, set: Record<string, unknown>, remove: string[], signal: AbortSignal): Promise<void>;
}
/** The Plan 033 Action owner of each Project, whose TODO section must follow the note. */
export interface ProjectOwners {
  hold<T>(generation: string, run: () => Promise<T>): Promise<T>;
  rebind(generation: string, path: string, signal: AbortSignal): Promise<void>;
}
export type Layout = { root: string; projectsFolder: string; areasFolder: string };
export type ProjectionItem = { project: ProjectState; generation: string; path: string | null; body?: string | null };
export type ProjectionResult = { id: string; path: string; changed: number } | { id: string; failure: string };

type Scan = Awaited<ReturnType<ProjectVault['inventory']>>;
export class ProjectionHold extends Error { constructor(readonly reason: string) { super(reason); } }
const statusNames: Record<ProjectState['status'], string[]> = {
  active: ['active'], deferred: ['deferred'], someday: ['someday'], done: ['done', 'completed'],
};
const stem = (path: string) => path.slice(0, -3);
const areaValue = (paths: string[]) => paths.length === 1 ? paths[0] : paths;
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(id => b.includes(id));

/** Make the vault match GTD's Projects. Writes only what differs, so a second pass changes nothing. */
export function obsidianProjection(vault: ProjectVault, layout: Layout, owners: ProjectOwners) {
  const projectRoot = posix.join(layout.root, layout.projectsFolder);
  const areaRoot = posix.join(layout.root, layout.areasFolder);
  return async function project(items: ProjectionItem[], signal: AbortSignal): Promise<ProjectionResult[]> {
    const results: ProjectionResult[] = [];
    // One scan serves every Project that needs no change. Any write refreshes it.
    let scan: Scan | undefined;
    for (const item of items) {
      if (signal.aborted) break;
      try {
        const result = await owners.hold(item.generation, async () =>
          projectOne(item, scan ??= await vault.inventory([projectRoot, areaRoot], signal), signal));
        if (result.changed) scan = undefined;
        results.push({ id: item.project.id, ...result });
      } catch (error) {
        scan = undefined;
        results.push({ id: item.project.id, failure: error instanceof ProjectionHold ? error.reason : 'unavailable' });
      }
    }
    return results;
  };

  async function projectOne({ project, generation, path: lastPath, body }: ProjectionItem, scan: Scan, signal: AbortSignal) {
    let changed = 0;
    const notes = new Map(scan.notes.map(note => [note.path, note]));
    const entries = new Set([...scan.folders, ...scan.notes.map(note => note.path)]);
    const occupied = (path: string) => [...entries].some(entry => pathKey(entry) === pathKey(path));
    const projectNotes = scan.notes.filter(note => {
      const parsed = projectFromNote(projectRoot, note.path);
      return parsed && parsed !== 'invalid';
    });
    const matches = projectNotes.filter(note => note.properties.id === project.id);
    if (matches.length > 1) throw new ProjectionHold('duplicate_id');
    let current = lastPath && notes.get(lastPath)?.properties.id === project.id ? lastPath : matches[0]?.path;
    const destination = target(project, current, scan.folders);
    if (current !== destination && occupied(destination)) throw new ProjectionHold('destination_occupied');
    if (!current) {
      await vault.create(destination, noteText(project, body), signal);
      await owners.rebind(generation, destination, signal);
      return { path: destination, changed: 1 };
    }
    if (current !== destination) {
      const note = await vault.note(current, signal);
      if (note?.properties.id !== project.id) throw new ProjectionHold('changed');
      await vault.move(current, destination, 'note', note.hash, signal);
      changed++;
    }
    // A companion folder follows its note, including after an interrupted earlier pass.
    const companion = [current, lastPath].find(path => path && entries.has(stem(path)) &&
      (path === current || !notes.has(path)));
    if (companion && stem(companion) !== stem(destination)) {
      if (occupied(stem(destination))) throw new ProjectionHold('destination_occupied');
      await vault.move(stem(companion), stem(destination), 'folder', undefined, signal);
      changed++;
    }
    changed += await fields(project, destination, notes.get(current)!.properties, scan, signal);
    await owners.rebind(generation, destination, signal);
    return { path: destination, changed };
  }

  function target(project: ProjectState, current: string | undefined, folders: string[]) {
    const parsed = current ? projectFromNote(projectRoot, current) : null;
    if (parsed && parsed !== 'invalid' && parsed.status === project.status && parsed.title === project.title) return current!;
    const folder = parsed && parsed !== 'invalid' && parsed.status === project.status ? posix.dirname(current!) : statusFolder(project.status, folders);
    return `${folder}/${project.title}.md`;
  }
  function statusFolder(status: ProjectState['status'], folders: string[]) {
    const matches = folders.filter(path => posix.dirname(path) === projectRoot && statusNames[status].includes(posix.basename(path).toLowerCase()));
    if (matches.length > 1) throw new ProjectionHold('status_folder_ambiguous');
    if (matches.length === 1) return matches[0];
    // Notes directly in the Projects folder are Active.
    if (status === 'active') return projectRoot;
    throw new ProjectionHold('status_folder_missing');
  }
  function noteText(project: ProjectState, body?: string | null) {
    const area = project.areaIds.length ? `area: ${JSON.stringify(areaValue(project.areaIds))}\n` : '';
    const defer = project.deferUntil ? `defer-until: ${project.deferUntil}\n` : '';
    // Supplied Markdown keeps its content. GTD owns the frontmatter fields it writes.
    const content = body?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    return `---\nid: ${project.id}\n${area}${defer}---\n\n${content || `## ${relationshipsHeading}\n\n${relationshipTable}`}\n`;
  }
  async function fields(project: ProjectState, path: string, scanned: Record<string, unknown>, scan: Scan, signal: AbortSignal) {
    const resolve = areaLookup(layout.root, areaRoot, new Set(scan.notes.map(row => row.path)), new Set(scan.folders));
    const differences = (properties: Record<string, unknown>) => {
      const listed = properties.area === undefined ? [] : [properties.area].flat();
      const areas = listed.map(ref => resolve(ref, path));
      const set: Record<string, unknown> = {};
      const remove: string[] = [];
      if (areas.some(id => id === undefined) || !sameSet(areas as string[], project.areaIds)) {
        if (project.areaIds.length) set.area = areaValue(project.areaIds);
        else remove.push('area');
      }
      const deferred = properties['defer-until'];
      if (project.deferUntil !== null && String(deferred) !== project.deferUntil) set['defer-until'] = project.deferUntil;
      if (project.deferUntil === null && deferred !== undefined) remove.push('defer-until');
      return Object.keys(set).length || remove.length ? { set, remove } : undefined;
    };
    if (!differences(scanned)) return 0;
    const note = await vault.note(path, signal);
    if (note?.properties.id !== project.id) throw new ProjectionHold('changed');
    const change = differences(note.properties);
    if (!change) return 0;
    await vault.setProperties(path, note.hash, change.set, change.remove, signal);
    return 1;
  }
}

/** Project one page of marked Projects and record each result. A failure keeps the mark. */
export async function projectionPass(marks: Pick<SqliteProjects, 'pending' | 'projected' | 'failed'>, project: ReturnType<typeof obsidianProjection>, signal: AbortSignal, limit = 32) {
  const items = marks.pending(limit);
  const results = items.length ? await project(items, signal) : [];
  const reasons = new Set<string>();
  let changed = 0, failed = 0;
  for (const result of results) {
    if ('path' in result) {
      marks.projected(result.id, items.find(row => row.project.id === result.id)!.revision, result.path);
      changed += result.changed;
    } else {
      marks.failed(result.id, result.failure);
      reasons.add(result.failure);
      failed++;
    }
  }
  return { projects: results.length, changed, failed, reasons: [...reasons].sort(), more: items.length === limit && failed === 0 };
}

const moveReply = z.object({ outcome: z.string() });
/** The projection's vault boundary over the Obsidian plugin. */
export function obsidianVault(sdk: BbPluginApi['sdk'], source: string, root: string): ProjectVault {
  const rpc = (method: string, input: Parameters<typeof vaultRpc>[2], signal: AbortSignal) => vaultRpc(sdk, method, input, signal);
  return {
    async inventory(folders, signal) {
      const result = await readVaultInventory(sdk, { vaultId: source, root, folders, metadataFolders: folders, metadataDepth: 2,
        fields: ['id', 'area', 'defer-until'] }, signal);
      if (result.incomplete || folders.some(folder => !result.folders.includes(folder))) throw new ProjectionHold('inventory');
      return result;
    },
    async note(path, signal) {
      const evidence = await rpc('noteEvidence', { vaultId: source, path, requireUnconflicted: true, reportMissing: true }, signal);
      return evidence === null ? null : noteEvidence.parse(evidence);
    },
    async move(path, destination, kind, expectedHash, signal) {
      const reply = moveReply.parse(await rpc('movePath', { vaultId: source, path, destination, kind, operationId: noteOperationId(),
        ...(expectedHash && { expectedHash }) }, signal));
      if (reply.outcome !== 'moved_locally_pending_sync') throw new ProjectionHold(reply.outcome === 'not_moved' ? 'move_refused' : 'uncertain');
    },
    async create(path, text, signal) {
      const reply = moveReply.parse(await rpc('createNote', { vaultId: source, path, text, operationId: noteOperationId() }, signal));
      if (reply.outcome !== 'saved_locally_pending_sync') throw new ProjectionHold(reply.outcome === 'not_saved' ? 'create_refused' : 'uncertain');
    },
    async setProperties(path, expectedHash, set, remove, signal) {
      const reply = moveReply.parse(await rpc('writeProperties', { vaultId: source, path, expectedHash, operationId: noteOperationId(),
        ...(Object.keys(set).length && { set: set as Record<string, string | string[]> }), ...(remove.length && { remove }) }, signal));
      if (reply.outcome !== 'saved_locally_pending_sync') throw new ProjectionHold(reply.outcome === 'not_saved' ? 'save_refused' : 'uncertain');
    },
  };
}
