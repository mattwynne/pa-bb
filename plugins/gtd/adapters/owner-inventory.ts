import { posix } from 'node:path';
import { z } from 'zod';
import { digest } from '../core/digest.ts';
import { pathKey } from '../core/path-key.ts';
import type { ActionValues } from '../domain/action.ts';
import { areaFromNote, noteEvidence, projectFromNote, projectPlace, type readVaultInventory } from './obsidian.ts';
import { Hold } from './owner-holds.ts';
import type { NoteSnapshot, OwnerNotes } from './owner-notes.ts';
import { projectIdKey, type Binding, type OwnerKind } from './project-action-registry.ts';
import { observeTodo } from './todo-section.ts';
import type { ObsidianCall, Selected } from './vault-access.ts';

/**
 * The listing of the Projects or Areas folder that GTD checks owners against: which notes carry which IDs, the folder
 * beside each note, and whether a note may be taken as an owner's (its identity rules, Plans 059 and 060). The latest
 * complete listing of each kind is kept for up to five minutes, and each complete listing is GTD's copy of that folder.
 */

const declaredAreaId = /^area[-_][a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const isDeclaredAreaId = (value: unknown): value is string => typeof value === 'string' && declaredAreaId.test(value);
export const stableProjectId = z.string().refine(id => id.startsWith('project-') && z.uuid().safeParse(id.slice(8)).success);
const inventoryLimit = 2000;
const inventoryMaxAge = 5 * 60_000;
export const guardEvidence = z.object({ fingerprint: noteEvidence.shape.hash, pending: z.boolean() });
export const areaGuardEvidence = guardEvidence.extend({ areaIdentityExclusions: z.literal(true) });
/** A note found fit to become an owner's: its binding, its TODO section and the Actions in it. */
export type Review = { binding: Binding; note: NoteSnapshot; values: ActionValues[];
  identityRevision: string };

export function ownerInventory({ readInventory, rpc, snapshot, listed, notesTakenIn }: {
  /** Obsidian's listing of vault folders. */
  readInventory: (input: Parameters<typeof readVaultInventory>[1], signal: AbortSignal) => ReturnType<typeof readVaultInventory>;
  rpc: ObsidianCall; snapshot: OwnerNotes['snapshot'];
  /** Each complete listing, and the notes in it Obsidian cannot read the properties of. */
  listed?: (kind: OwnerKind, copy: { source: string; folder: string; items: string[] }, unreadable: string[]) => void;
  /** Whether GTD takes in what is typed into Project notes (Plan 058), and so follows notes moved to folders of their own (Plan 060). */
  notesTakenIn: boolean }) {
  async function inventory(selected: Selected, signal: AbortSignal, kind: OwnerKind = 'project', fields = ['id']) {
    const projectRoot = posix.join(selected.root, selected.projectsFolder);
    const folder = kind === 'area' ? posix.join(selected.root, selected.areasFolder) : projectRoot;
    const value = await readInventory({ vaultId: selected.source, root: selected.root,
      folders: [folder], metadataFolders: [folder], metadataDepth: kind === 'area' ? 16 : 2, fields }, signal);
    if (value.incomplete || value.notes.length > inventoryLimit || value.folders.length > inventoryLimit ||
        !value.folders.includes(folder)) throw new Hold('inventory');
    const paths = new Map<string, typeof value.notes>();
    const identities = new Map<string, typeof value.notes>();
    // Where a Project note sits: a status folder, or a folder of the owner's own once GTD takes in moved notes (Plan 060).
    const keys = new Set(value.notes.map(note => pathKey(note.path)));
    const place = (path: string) => notesTakenIn ? projectPlace(folder, path, keys) : null;
    for (const entry of value.notes) {
      if (kind === 'project' && projectFromNote(folder, entry.path) === null &&
        (place(entry.path) !== 'own' || !stableProjectId.safeParse(entry.properties.id).success)) continue;
      const key = pathKey(entry.path);
      paths.set(key, [...paths.get(key) ?? [], entry]);
      const id = entry.properties.id;
      if (typeof id !== 'string') continue;
      const identity = projectIdKey(id);
      identities.set(identity, [...identities.get(identity) ?? [], entry]);
    }
    const folders = new Map<string, string[]>();
    for (const path of value.folders) {
      const key = pathKey(path);
      folders.set(key, [...folders.get(key) ?? [], path]);
    }
    return { kind, paths, identities, folders, folder, projectRoot, notes: value.notes, place };
  }
  type Inventory = Awaited<ReturnType<typeof inventory>>;
  function identity(evidence: Inventory, path: string, expectedId?: string, undeclared = false) {
    const rows = evidence.paths.get(pathKey(path));
    const note = rows?.[0];
    const id = note?.properties.id;
    const valid = evidence.kind === 'area' ? isDeclaredAreaId(id) : stableProjectId.safeParse(id).success;
    if (rows?.length !== 1 || note?.path !== path || note.malformed) throw new Hold('binding');
    if (undeclared ? id !== undefined : typeof id !== 'string' || !valid || expectedId !== undefined && id !== expectedId ||
        evidence.identities.get(projectIdKey(id))?.length !== 1) throw new Hold('binding');
    const companion = path.slice(0, -3);
    // One folder beside the note is its folder, in any letter case: the owner may rename it so (Plan 059).
    const companions = evidence.folders.get(pathKey(companion));
    if (companions && companions.length !== 1 || evidence.folders.has(pathKey(path))) throw new Hold('binding');
    // An undeclared Area note has no id; its binding supplies the Area ID.
    return { id: id as string, revision: digest([path, id, companions ?? []]) };
  }
  const guard = async ({ source, root, path }: Pick<Binding, 'source' | 'root' | 'path'>, signal: AbortSignal, kind: OwnerKind = 'project') => {
    const input = { vaultId: source, root, path };
    return kind === 'area'
      ? areaGuardEvidence.parse(await rpc('gtdOwnershipEvidence', { ...input, requireAreaIdentityExclusions: true }, signal))
      : guardEvidence.parse(await rpc('gtdOwnershipEvidence', input, signal));
  };
  async function inspect(selected: Selected, evidence: Inventory, path: string, signal: AbortSignal): Promise<Review> {
    const project = projectFromNote(evidence.projectRoot, path);
    const projectLanding = !!project && project !== 'invalid';
    const area = evidence.kind === 'area' && areaFromNote(evidence.folder, path);
    const eligible = evidence.kind === 'area' ? !!area && area !== 'invalid' && !projectLanding
      : projectLanding || evidence.place(path) === 'own';
    if (!eligible || path !== path.normalize('NFC')) throw new Hold('binding');
    const { id, revision: identityRevision } = identity(evidence, path);
    const target = { ...selected, path };
    const first = await guard(target, signal, evidence.kind);
    if (first.pending) throw new Hold('legacy_pending');
    const binding: Binding = evidence.kind === 'area'
      ? { ...target, kind: 'area', areaId: id, fingerprint: first.fingerprint }
      : { ...target, projectId: id, fingerprint: first.fingerprint };
    const note = await snapshot(binding, signal);
    if (note.properties.id !== id) throw new Hold('binding');
    const values = observeTodo(note.section, note.sectionNewline).map(row => row.value);
    return { binding, note, values, identityRevision };
  }
  /** The latest complete listing of each kind, with when it began and for which folder and grant. */
  const lastInventory = new Map<OwnerKind, { key: string; checkedAt: number; evidence: Inventory }>();
  async function audit(selected: Selected, fingerprint: string, signal: AbortSignal, fresh: boolean, kind: OwnerKind, maxAge = inventoryMaxAge) {
    const key = digest([selected, fingerprint]);
    const startedAt = performance.now();
    const previous = lastInventory.get(kind);
    if (!fresh && previous?.key === key && startedAt - previous.checkedAt < maxAge) return previous;
    lastInventory.delete(kind);
    try {
      // Leave time for checked delivery even when the catalog stalls.
      const auditSignal = AbortSignal.any([signal, AbortSignal.timeout(fresh ? 60_000 : 12_000)]);
      // A Project note's Area and defer date come with the listing, so an edit is looked at within the minute.
      const evidence = await inventory(selected, auditSignal, kind, kind === 'project' && notesTakenIn ? ['id', 'area', 'defer-until'] : ['id']);
      auditSignal.throwIfAborted();
      const audited = { key, checkedAt: startedAt, evidence };
      lastInventory.set(kind, audited);
      // Each complete listing of the owner notes is GTD's copy of that folder. The notes Obsidian cannot read come from the
      // whole listing: a note in a folder of its own without a readable ID is not among the owner notes (Plan 071).
      const notes = [...evidence.paths.values()].flat();
      listed?.(kind, { source: selected.source, folder: evidence.folder, items: notes.map(note => note.path) },
        evidence.notes.filter(note => note.malformed).map(note => note.path));
      return audited;
    } catch {
      return undefined;
    }
  }
  /** A binding changed under GTD: the next audit lists the folder afresh. */
  const forgetListing = (kind: OwnerKind) => { lastInventory.delete(kind); };
  return { inventory, identity, inspect, audit, forgetListing };
}
export type OwnerInventory = ReturnType<typeof ownerInventory>;
export type Inventory = Awaited<ReturnType<OwnerInventory['inventory']>>;
