import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { StandardUnreadable, type AreaState, type StandardSource } from '../application/areas.ts';
import { ConversationsUnreadable, LIMIT, sections, type Conversation, type ConversationSource, type ConversationState } from '../application/correspondence.ts';
import { correspondenceSections, renderSection, sectionEntries } from '../core/correspondence.ts';
import { shownInNote } from '../domain/conversation-note.ts';
import type { ProjectState } from '../application/projects.ts';
import { noteKey, noteName, type NoteField, type Place, type ProjectionEdits } from '../application/note-edits.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { relationshipTable, relationshipsHeading, renderRelationships, sameRelationships } from '../core/relationships.ts';
import { pathKey } from '../core/path-key.ts';
import { standardText } from '../core/standard-section.ts';
import type { SqliteAreas } from './area-sqlite.ts';
import type { SqliteProjects } from './project-sqlite.ts';
import { noteSection } from '../contract.ts';
import { areaLookup, areaNames, noteConflict, noteEvidence, projectFromNote, projectPlace, readVaultInventory, unknownMethod, vaultRpc } from './obsidian.ts';

/** The vault operations the projection needs. Paths are vault-relative. */
export interface ProjectVault {
  /** All notes and folders below the given folders, with the requested frontmatter fields. Throws unless complete. */
  inventory(folders: string[], signal: AbortSignal): Promise<{ notes: { path: string; properties: Record<string, unknown>; malformed?: boolean }[]; folders: string[] }>;
  note(path: string, signal: AbortSignal): Promise<{ hash: string; properties: Record<string, unknown> } | null>;
  /** Throws unless the move was made. */
  move(path: string, destination: string, kind: 'note' | 'folder', expectedHash: string | undefined, signal: AbortSignal): Promise<void>;
  create(path: string, text: string, signal: AbortSignal): Promise<void>;
  /** One empty folder in an existing folder. Throws unless the folder was made or is already there. */
  createFolder(path: string, signal: AbortSignal): Promise<'created' | 'exists'>;
  setProperties(path: string, expectedHash: string, set: Record<string, unknown>, remove: string[], signal: AbortSignal): Promise<void>;
  /** A section's text and the note's version, or `null` when the note is missing. */
  section(path: string, heading: string, signal: AbortSignal): Promise<{ hash: string; text: string } | null>;
  /**
   * A level-two section read as the section writer sees it, with the note's version, or `null` when the note is missing.
   * Throws `ProjectionHold('section_unreadable')` when the note's sections cannot be read exactly.
   */
  checkedSection(path: string, heading: string, signal: AbortSignal): Promise<{ hash: string; text: string } | null>;
  /** Throws unless the section was saved. A missing section is added. A section the writer refuses holds as `section_refused`. */
  writeSection(path: string, heading: string, text: string, expectedHash: string, signal: AbortSignal): Promise<void>;
}
/** The Plan 033 Action owner of each Project, whose TODO section must follow the note. */
export interface ProjectOwners {
  hold<T>(generation: string, run: () => Promise<T>): Promise<T>;
  rebind(generation: string, path: string, signal: AbortSignal): Promise<void>;
  /** Re-point a child Area's owner after its parent's folder moved. */
  follow(generation: string, path: string, signal: AbortSignal): Promise<void>;
  /** Bind an owner GTD alone holds to the note GTD made for its Area, then deliver its TODO section. Otherwise nothing. */
  attach(generation: string, path: string, signal: AbortSignal): Promise<void>;
}
export type Layout = { root: string; projectsFolder: string; areasFolder: string };
/** `found` is where the projector last found a held Project's note, when the owner had moved it from `path`. */
export type ProjectionItem = { project: ProjectState; generation: string; path: string | null; body?: string | null; areasRead?: boolean;
  found?: string | null };
export type AreaProjectionItem = { area: AreaState; generation: string; path: string };
/** A held Project's `found` is where the projector found its note when that is not where GTD last knew it. */
export type ProjectionResult = { id: string; path: string; changed: number } | { id: string; failure: string; found?: string };
/** An Area whose companion folder GTD has still to make, beside its note. */
export type FolderProjectionItem = { id: string; path: string };
/** A Project or Area whose roles changed: the table GTD last wrote or imported, and its rows now. */
export type RoleProjectionItem = { ownerId: string; generation: string; path: string | null; baseline: string; revision: number;
  rows: { path: string; role: string; cell: string | null; line: string | null }[] };

/** An Area whose Standard the note does not show yet: GTD's Standard and the section as GTD last wrote or read it. */
export type StandardProjectionItem = { areaId: string; generation: string; path: string; text: string; baseline: string; revision: number };
/** A Project whose conversations the note does not show yet: GTD's list and the list as GTD last wrote or read it. */
export type ConversationProjectionItem = { projectId: string; generation: string; path: string; conversations: Conversation[];
  baseline: Conversation[]; revision: number };
/** A Person whose People note does not yet declare their ID. */
export type PersonProjectionItem = { personId: string; path: string };

type Scan = Awaited<ReturnType<ProjectVault['inventory']>>;
type Scanned = Scan & { mark?: number };
const conversationStates = Object.keys(correspondenceSections) as ConversationState[];
/**
 * The three conversation sections of a Project note, read exactly, with the note's version and the conversations they
 * hold (`null` when a section holds anything else). `null` when there is no note.
 */
export async function readConversations(vault: Pick<ProjectVault, 'checkedSection'>, path: string, signal: AbortSignal) {
  const read = await Promise.all(conversationStates.map(state => vault.checkedSection(path, correspondenceSections[state], signal)));
  if (read.some(section => !section)) return null;
  // The sections must come from one version of the note.
  if (read.some(section => section!.hash !== read[0]!.hash)) throw new ProjectionHold('unavailable');
  const entries = read.map((section, i) => sectionEntries(section!.text, conversationStates[i] === 'snoozed'));
  const conversations = entries.every(Boolean) ? entries.flatMap((rows, i) =>
    rows!.map(({ line: _line, ...row }): Conversation => ({ ...row, state: conversationStates[i]! }))) : null;
  // Each URL once, and Active with room for the snoozed ones, which return to it.
  const valid = conversations && new Set(conversations.map(row => row.url)).size === conversations.length &&
    conversations.filter(row => row.state !== 'archived').length <= LIMIT;
  return { hash: read[0]!.hash, texts: read.map(section => section!.text), conversations: valid ? conversations : null };
}
/** The Project notes' conversation sections as the source GTD imports and takes in conversations from. */
export const conversationSource = (vault: Pick<ProjectVault, 'checkedSection'>, listNotes: ConversationSource['listNotes']): ConversationSource => ({
  async read(path, signal, legacy) {
    try {
      const [read, old] = await Promise.all([readConversations(vault, path, signal),
        legacy ? vault.checkedSection(path, 'Correspondence', signal) : undefined]);
      if (!read) return null;
      // The import waits for a note that still has the old Correspondence section.
      if (old?.text.trim()) throw new ConversationsUnreadable('legacy_section');
      if (!read.conversations) throw new ConversationsUnreadable('conversations_invalid');
      return { conversations: read.conversations, version: read.hash };
    } catch (error) {
      throw error instanceof ProjectionHold && (error.reason === 'section_unreadable' || error.reason === 'conflict')
        ? new ConversationsUnreadable(error.reason) : error;
    }
  },
  listNotes,
});
/**
 * The Area notes' Standard sections as the source GTD imports and takes in Standards from. A section GTD cannot read
 * exactly, and a note with an unresolved sync conflict, are each held for that reason.
 */
export const areaStandardSource = (vault: Pick<ProjectVault, 'note' | 'checkedSection'>, listNotes: StandardSource['listNotes']): StandardSource => {
  const unreadable = (error: unknown) => error instanceof ProjectionHold &&
    (error.reason === 'section_unreadable' || error.reason === 'conflict') ? new StandardUnreadable(error.reason) : error;
  return {
    async noteVersion(path, signal) {
      try { return (await vault.note(path, signal))?.hash ?? null; } catch (error) { throw unreadable(error); }
    },
    async readStandard(path, signal) {
      try {
        const section = await vault.checkedSection(path, 'Standard', signal);
        return section && { text: section.text, version: section.hash };
      } catch (error) { throw unreadable(error); }
    },
    listNotes,
  };
};
export class ProjectionHold extends Error { constructor(readonly reason: string) { super(reason); } }
const statusNames: Record<ProjectState['status'], string[]> = {
  active: ['active'], deferred: ['deferred'], someday: ['someday'], done: ['done', 'completed'],
};
const stem = (path: string) => path.slice(0, -3);
const areaValue = (paths: string[]) => paths.length === 1 ? paths[0] : paths;
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(id => b.includes(id));

/**
 * Make the vault match GTD's Projects and Areas. Writes only what differs, so a second pass changes nothing.
 * `areaPath` gives the note path a Project's Area reference is written as.
 */
export function obsidianProjection(vault: ProjectVault, layout: Layout, owners: ProjectOwners,
  aliasOwner: (path: string) => string | undefined,
  areas?: Pick<SqliteAreas, 'pathOf' | 'aliasOwner' | 'claim' | 'landed' | 'areaAt' | 'formerPaths' | 'isArea'>, edits?: ProjectionEdits) {
  const projectRoot = posix.join(layout.root, layout.projectsFolder);
  const areaRoot = posix.join(layout.root, layout.areasFolder);
  // Where the Project being projected has its note, when the owner moved it from where GTD last knew it.
  let found: string | undefined;
  return Object.assign(async function project(items: ProjectionItem[], signal: AbortSignal): Promise<ProjectionResult[]> {
    const results: ProjectionResult[] = [];
    // One scan serves every Project that needs no change. Any write refreshes it.
    let scan: Scanned | undefined;
    found = undefined;
    // The latest GTD change when the scan was read: a name the scan shows was on the note after GTD's changes up to it.
    const scanned = async (): Promise<Scanned> => {
      const mark = edits?.mark();
      return Object.assign(await vault.inventory([projectRoot, areaRoot], signal), { mark });
    };
    for (const item of items) {
      if (signal.aborted) break;
      found = undefined;
      try {
        const result = await owners.hold(item.generation, async () => projectOne(item, scan ??= await scanned(), signal));
        if (result.changed) scan = undefined;
        results.push({ id: item.project.id, ...result });
      } catch (error) {
        scan = undefined;
        results.push({ id: item.project.id, failure: error instanceof ProjectionHold ? error.reason : 'unavailable', ...(found ? { found } : {}) });
      }
    }
    edits?.flush();
    return results;
  }, { check, areas: projectAreas, folders: projectFolders, roles: projectRoles, people: projectPeople, standards: projectStandards,
    conversations: projectConversations });

  /**
   * Write each pending Standard to its Area note's Standard section, and nothing else in the note. A section that is
   * neither what GTD last wrote or read nor what it would write now was edited in Obsidian: it waits, and is left alone.
   */
  function projectStandards(items: StandardProjectionItem[], signal: AbortSignal) {
    return eachHeld(items, item => item.areaId, signal, async item => {
      const current = await vault.checkedSection(item.path, 'Standard', signal);
      if (!current) throw new ProjectionHold('note_missing');
      const section = standardText(current.text);
      if (section === item.text) return { written: section, version: current.hash, changed: 0 };
      if (section !== item.baseline) throw new ProjectionHold('standard_edited');
      await vault.writeSection(item.path, 'Standard', item.text, current.hash, signal);
      return { written: item.text, version: null, changed: 1 };
    });
  }
  /** Write each item's sections under its owner's hold. A hold says why the note waits. */
  async function eachHeld<T extends { generation: string; revision: number }, W>(items: T[], id: (item: T) => string, signal: AbortSignal,
    write: (item: T) => Promise<{ written: W; version: string | null; changed: number }>) {
    const out: SectionResult<W>[] = [];
    for (const item of items) {
      if (signal.aborted) break;
      try { out.push({ id: id(item), revision: item.revision, ...await owners.hold(item.generation, () => write(item)) }); }
      catch (error) { out.push({ id: id(item), failure: error instanceof ProjectionHold ? error.reason : 'unavailable' }); }
    }
    return out;
  }

  /**
   * Write each pending list to the Project note's conversation sections, and nothing else in the note. A section is
   * written only while it shows what GTD last wrote or read; otherwise the sections wait and are left alone. Archived
   * shows only the newest conversations that fit; what the note shows is recorded as written.
   */
  function projectConversations(items: ConversationProjectionItem[], signal: AbortSignal) {
    return eachHeld(items, item => item.projectId, signal, async item => {
      const note = await readConversations(vault, item.path, signal);
      if (!note) throw new ProjectionHold('note_missing');
      if (!note.conversations) throw new ProjectionHold('conversations_invalid');
      const shown = shownInNote(item.conversations);
      const [found, wanted, base] = [note.conversations, shown, item.baseline].map(list => sections(list).map(rows => JSON.stringify(rows)));
      if (found.some((section, i) => section !== wanted[i] && section !== base[i])) throw new ProjectionHold('conversations_edited');
      // A section that gains a conversation the note lists elsewhere is written last, so an interrupted move never lists
      // one twice. An archived one coming into view from GTD alone is not listed anywhere yet.
      const gains = (state: ConversationState) => shown.some(row => row.state === state &&
        note.conversations!.some(old => old.url === row.url && old.state !== state));
      const writes = conversationStates.filter((_, i) => found[i] !== wanted[i]).sort((a, b) => +gains(a) - +gains(b));
      const moved = conversationStates.flatMap((state, i) => sectionEntries(note.texts[i]!, state === 'snoozed') ?? []);
      for (const [n, state] of writes.entries()) {
        const i = conversationStates.indexOf(state), heading = correspondenceSections[state];
        // After the first write the note has a new version: the section must still be as read.
        const current = n === 0 ? { hash: note.hash, text: note.texts[i]! } : await vault.checkedSection(item.path, heading, signal);
        if (!current || current.text !== note.texts[i]) throw new ProjectionHold('unavailable');
        await vault.writeSection(item.path, heading, renderSection(current.text,
          shown.filter(row => row.state === state), state === 'snoozed', moved), current.hash, signal);
      }
      return { written: shown, version: writes.length ? null : note.hash, changed: writes.length };
    });
  }

  /**
   * Make each People note declare its Person ID, writing that one property and nothing else. A note that declares
   * another ID keeps it and waits. GTD never creates a People note.
   */
  async function projectPeople(items: PersonProjectionItem[], signal: AbortSignal) {
    const out: ({ id: string; path: string; changed: number } | { id: string; failure: string })[] = [];
    for (const { personId, path } of items) {
      if (signal.aborted) break;
      try {
        const note = await vault.note(path, signal);
        if (!note) throw new ProjectionHold('note_missing');
        const declared = note.properties.id;
        if (declared === personId) { out.push({ id: personId, path, changed: 0 }); continue; }
        if (declared !== undefined) throw new ProjectionHold('different_id');
        await vault.setProperties(path, note.hash, { id: personId }, [], signal);
        out.push({ id: personId, path, changed: 1 });
      } catch (error) {
        out.push({ id: personId, failure: error instanceof ProjectionHold ? error.reason : 'unavailable' });
      }
    }
    return out;
  }

  /**
   * Write each changed Relationships table to GTD's end state. A table that is neither what GTD last wrote or imported
   * nor what it would write now was edited in Obsidian: that note waits and its rows are left alone.
   */
  async function projectRoles(items: RoleProjectionItem[], signal: AbortSignal, person?: (path: string) => string | undefined) {
    const people = posix.join(layout.root, 'People');
    const out: ({ id: string; baseline: string; changed: number } | { id: string; failure: string })[] = [];
    for (const item of items) {
      if (signal.aborted) break;
      try {
        out.push({ id: item.ownerId, ...await owners.hold(item.generation, async () => {
          const current = item.path && await vault.section(item.path, relationshipsHeading, signal);
          if (!current) throw new ProjectionHold('note_missing');
          const wanted = renderRelationships(item.baseline, people, item.rows);
          // A table already as GTD would write it settles; one that only links a renamed note's old path is rewritten.
          if (sameRelationships(current.text, wanted, people)) return { baseline: current.text, changed: 0 };
          if (!sameRelationships(current.text, item.baseline, people, person)) throw new ProjectionHold('relationships_edited');
          await vault.writeSection(item.path!, relationshipsHeading, wanted, current.hash, signal);
          return { baseline: wanted, changed: 1 };
        }) });
      } catch (error) {
        out.push({ id: item.ownerId, failure: error instanceof ProjectionHold ? error.reason : 'unavailable' });
      }
    }
    return out;
  }

  /**
   * Move each renamed Area's note and companion folder. A top-level Area that is only a folder gets its landing note,
   * once; GTD never makes any other Area note.
   */
  async function projectAreas(items: AreaProjectionItem[], signal: AbortSignal): Promise<ProjectionResult[]> {
    const results: ProjectionResult[] = [];
    for (const item of items) {
      if (signal.aborted) break;
      try {
        results.push({ id: item.area.id, ...item.area.parentId ? await followParent(item, signal)
          : await owners.hold(item.generation, () => item.area.folder ? land(item, signal) : projectArea(item, signal)) });
      } catch (error) {
        results.push({ id: item.area.id, failure: error instanceof ProjectionHold ? error.reason : 'unavailable' });
      }
    }
    return results;
  }
  /**
   * Make each Area's companion folder beside its note, once. A folder already there under the name, in any letter case,
   * is the Area's. Nothing is made over anything else, or at a name another Area has held, or for a note that has gone.
   */
  async function projectFolders(items: FolderProjectionItem[], signal: AbortSignal) {
    const results: Array<{ id: string; changed: number } | { id: string; failure: string }> = [];
    let scan: Scan | undefined;
    for (const { id, path } of items) {
      if (signal.aborted) break;
      try {
        scan ??= await vault.inventory([areaRoot], signal);
        const folder = stem(path);
        if (scan.folders.some(listed => pathKey(listed) === pathKey(folder))) { results.push({ id, changed: 0 }); continue; }
        if (!scan.notes.some(note => note.path === path)) throw new ProjectionHold('note_missing');
        if ([folder, folder + '/'].some(name => (areas?.aliasOwner(name) ?? id) !== id)) throw new ProjectionHold('folder_occupied');
        const made = await vault.createFolder(folder, signal);
        scan.folders.push(folder);
        results.push({ id, changed: made === 'created' ? 1 : 0 });
      } catch (error) {
        const reason = error instanceof ProjectionHold ? error.reason : 'unavailable';
        results.push({ id, failure: ['note_missing', 'folder_occupied', 'folder_unsupported', 'folder_uncertain'].includes(reason)
          ? reason : 'folder_refused' });
      }
    }
    return results;
  }
  /** A child Area's note moves with its parent's folder. Its TODO section follows the note. */
  async function followParent({ generation, path }: AreaProjectionItem, signal: AbortSignal) {
    if (!await vault.note(path, signal)) throw new ProjectionHold('note_missing');
    await owners.follow(generation, path, signal);
    return { path, changed: 0 };
  }
  /**
   * Make the landing note of a top-level Area that is only a folder, beside the folder and named as it is. The note
   * declares the Area's id; its Actions reach its TODO section through the Action owner. Nothing is made over another note
   * or folder, or a path another Area has held. A note with this Area's id already at that name, in any letter case, is
   * taken as its note: one Obsidian saved without confirming, or one the owner kept.
   */
  async function land({ area, generation, path: lastPath }: AreaProjectionItem, signal: AbortSignal) {
    const folder = lastPath.replace(/\/$/, ''), reserved = folder + '.md';
    const scan = await vault.inventory([areaRoot], signal);
    // An Area whose folder has gone has nothing to land beside.
    if (posix.dirname(folder) !== areaRoot || !scan.folders.some(path => pathKey(path) === pathKey(folder)))
      throw new ProjectionHold('folder_missing');
    // A name another Area has held stays that Area's, even for a note declaring this Area's id.
    if ((areas?.aliasOwner(reserved) ?? area.id) !== area.id) throw new ProjectionHold('destination_occupied');
    const made = scan.notes.find(note => pathKey(note.path) === pathKey(reserved) && note.properties.id === area.id);
    const destination = made?.path ?? reserved;
    // Another note declaring this Area's id would make two.
    if (scan.notes.some(note => note.properties.id === area.id && note !== made)) throw new ProjectionHold('duplicate_id');
    const taken = [...scan.folders, ...scan.notes.map(note => note.path)].some(path => pathKey(path) === pathKey(reserved));
    if (!made && (taken || areas && !areas.claim(reserved, area.id)))
      throw new ProjectionHold('destination_occupied');
    // Obsidian reports an unresolved sync conflict on the reserved path when it is read, before any create is tried.
    if (!made && await vault.note(reserved, signal)) throw new ProjectionHold('destination_occupied');
    if (!made) await vault.create(reserved, `---\nid: ${area.id}\n---\n`, signal);
    areas?.landed(area.id, destination);
    await owners.attach(generation, destination, signal);
    return { path: destination, changed: made ? 0 : 1 };
  }
  async function projectArea({ area, generation, path: lastPath }: AreaProjectionItem, signal: AbortSignal) {
    const scan = await vault.inventory([areaRoot], signal);
    const notes = new Map(scan.notes.map(note => [note.path, note]));
    const keys = new Set([...scan.folders, ...scan.notes.map(note => note.path)].map(pathKey));
    const recorded = notes.get(lastPath);
    const moved = scan.notes.filter(note => note.properties.id === area.id && posix.dirname(note.path) === areaRoot);
    if (moved.length > 1) throw new ProjectionHold('duplicate_id');
    const named = `${areaRoot}/${area.title}.md`;
    // A rename interrupted after its note moved is found at the destination GTD claimed for it, with or without an id.
    const resumed = notes.get(named);
    const current = recorded && (recorded.properties.id ?? area.id) === area.id ? lastPath : moved[0]?.path ??
      (resumed && (resumed.properties.id ?? area.id) === area.id && areas?.aliasOwner(named) === area.id ? named : undefined);
    if (!current) throw new ProjectionHold('note_missing');
    // As for a Project, a name that differs only in letter case is the note's own.
    const destination = pathKey(current) === pathKey(named) ? current : named;
    const own = new Set([current, lastPath].flatMap(path => [pathKey(path), pathKey(stem(path))]));
    const occupied = (path: string) => keys.has(pathKey(path)) && !own.has(pathKey(path)) ||
      (areas?.aliasOwner(path) ?? area.id) !== area.id;
    let changed = 0;
    if (current !== destination) {
      if (occupied(destination) || occupied(stem(destination))) throw new ProjectionHold('destination_occupied');
      const note = await vault.note(current, signal);
      if (!note || note.properties.id !== notes.get(current)!.properties.id) throw new ProjectionHold('changed');
      if (areas && !areas.claim(destination, area.id)) throw new ProjectionHold('destination_occupied');
      await vault.move(current, destination, 'note', note.hash, signal);
      // The name the owner gave the note in Obsidian, which Obsidian may have written into links, still names this Area.
      if (areas && current === moved[0]?.path) areas.claim(current, area.id);
      changed++;
    }
    const folders = new Set(scan.folders);
    const companion = [current, lastPath].find(path => folders.has(stem(path)));
    if (companion && stem(companion) !== stem(destination)) {
      if (occupied(stem(destination)) && pathKey(stem(companion)) !== pathKey(stem(destination))) throw new ProjectionHold('destination_occupied');
      await vault.move(stem(companion), stem(destination), 'folder', undefined, signal);
      changed++;
    }
    if (changed) await owners.rebind(generation, destination, signal);
    // A landing note whose Actions were not yet delivered when GTD made it gets them now.
    else await owners.attach(generation, destination, signal);
    return { path: destination, changed };
  }

  async function projectOne({ project: item, generation, path: lastPath, body, areasRead = true, found: heldAt }: ProjectionItem, scan: Scanned,
    signal: AbortSignal) {
    let changed = 0, project = item;
    const notes = new Map(scan.notes.map(note => [note.path, note]));
    const entries = new Set([...scan.folders, ...scan.notes.map(note => note.path)]);
    const keys = new Set([...entries].map(pathKey));
    // Once GTD takes in moved notes (Plan 060), a note in a folder of the owner's own directly in Projects is followed too.
    const placeOf = (path: string) => projectPlace(projectRoot, path, keys);
    const projectNotes = scan.notes.filter(note => {
      if (edits) return placeOf(note.path) !== null;
      const parsed = projectFromNote(projectRoot, note.path);
      return parsed && parsed !== 'invalid';
    });
    const matches = projectNotes.filter(note => note.properties.id === project.id);
    if (matches.length > 1) {
      edits?.forgetDoneLook(project.id);
      throw new ProjectionHold('duplicate_id');
    }
    let current = lastPath && notes.get(lastPath)?.properties.id === project.id ? lastPath : matches[0]?.path;
    // A projected note that cannot be found is held, never recreated beside a moved original.
    if (!current && lastPath) throw new ProjectionHold('note_missing');
    if (current && lastPath && current !== lastPath) found = current;
    // A path is taken by another note, its companion folder, or an earlier link to another Project.
    // Changing only letter case keeps the note's own path.
    const own = new Set([current, lastPath].filter(path => !!path).flatMap(path => [pathKey(path!), pathKey(stem(path!))]));
    const occupied = (path: string) => keys.has(pathKey(path)) && !own.has(pathKey(path)) ||
      (aliasOwner(path) ?? project.id) !== project.id;
    const mark = edits?.mark();
    // The note's folder is the Project's status (Plan 060): a status folder the owner moved it to is taken in, and a
    // folder of the owner's own, a held move, or a first look in Done keeps the note where it is.
    let keepFolder: string | undefined, replacedStatus: Place | undefined, settled = true;
    const place = current && edits ? placeOf(current) : null;
    if (current && edits && place) {
      // The folder GTD last saw the note in: where a held pass found it, or else where GTD last projected it.
      const known = heldAt ?? lastPath, folder = known && posix.dirname(known);
      const folderKept = !folder || folder === projectRoot || scan.folders.some(path => pathKey(path) === pathKey(folder));
      const decision = edits.status(project, place, folderKept);
      if (decision.kind === 'take_in') {
        const note = await vault.note(current, signal);
        if (note?.properties.id !== project.id) throw new ProjectionHold('changed');
        const taken = await edits.takeStatus(project, decision.status, current, note.properties, signal);
        if (taken === 'changed') throw new ProjectionHold('changed');
        if (taken === 'waiting') settled = false;
        else project = taken;
      } else if (decision.kind === 'hold') {
        edits.holdStatus(project, place, decision.reason);
        settled = false;
      } else if (decision.kind === 'own' || decision.kind === 'standing') settled = false;
      else if (decision.kind === 'same') edits.sawStatus(project, scan.mark);
      else if (decision.kind === 'gtd' && decision.listed) replacedStatus = place;
      if (!settled) keepFolder = posix.dirname(current);
    }
    const placed = project;
    // The note's name is the Project's (Plan 059): a name the owner gave it is taken in, or kept as it is while held.
    let keep: string | undefined, replaced: string | undefined;
    if (current && edits) {
      const name = noteName(current), decision = edits.name(project, name);
      if (decision.kind === 'take_in') {
        const note = await vault.note(current, signal);
        if (note?.properties.id !== project.id) throw new ProjectionHold('changed');
        const folder = posix.dirname(target(project, current, scan.folders, undefined, keepFolder));
        const taken = edits.takeName(project, name, title => !occupied(`${folder}/${title}.md`) && !occupied(`${folder}/${title}`));
        // GTD renamed the Project while the note was read: the next pass decides again, and the later change wins.
        if (taken === 'changed') throw new ProjectionHold('changed');
        project = taken ?? project;
        if (project === placed) keep = current;
      } else if (decision.kind === 'hold') {
        edits.holdName(project, name, decision.reason);
        keep = current;
      } else if (decision.kind === 'standing') keep = current;
      // The note still shows the name GTD wrote: GTD's renames up to the scan are seen, even if a move below is refused.
      else if (decision.kind === 'same') edits.saw(project, scan.mark);
      else if (decision.kind === 'gtd' && decision.listed) replaced = name;
    }
    const destination = target(project, current, scan.folders, keep, keepFolder);
    if (current !== destination && (occupied(destination) || occupied(stem(destination))))
      throw new ProjectionHold('destination_occupied');
    if (!current) {
      await vault.create(destination, noteText(project, body), signal);
      if (edits && areas) edits.written(project, { area: areaField(project), defer: project.deferUntil ?? undefined }, mark!);
      edits?.named(project, project.title, mark!);
      edits?.placed(project, placeOf(destination), mark!);
      await owners.rebind(generation, destination, signal);
      return { path: destination, changed: 1 };
    }
    if (current !== destination) {
      const note = await vault.note(current, signal);
      if (note?.properties.id !== project.id) throw new ProjectionHold('changed');
      await vault.move(current, destination, 'note', note.hash, signal);
      changed++;
    }
    // The note's folder is recorded once the note is there, even if its folder of supplementary notes cannot follow.
    if (settled) edits?.placed(project, placeOf(destination), mark!, replacedStatus);
    // A companion folder follows its note, including after an interrupted earlier pass. One beside the note named only
    // in another letter case is its folder too, and moves only when the note's name changes. A folder renamed to
    // anything else is no longer the Project's.
    // The folder beside the path GTD last knew is the Project's; one beside the note's new name is only when no other
    // Project has, or had, that name there.
    const ownFolder = (path: string | null | undefined): path is string => !!path && (path === lastPath || (aliasOwner(path) ?? project.id) === project.id);
    // The folder beside where GTD last knew the note comes first: a folder already beside the note where the owner moved
    // it is someone else's, and stays as it is.
    const exact = [lastPath, current].find(path => ownFolder(path) && entries.has(stem(path)));
    const companion = exact ? stem(exact) : scan.folders.find(folder => [lastPath, current].some(path => ownFolder(path) &&
      pathKey(folder) === pathKey(stem(path))));
    if (companion && (exact ? companion !== stem(destination) : pathKey(companion) !== pathKey(stem(destination)))) {
      if ((occupied(stem(destination)) || keys.has(pathKey(stem(destination)))) && pathKey(companion) !== pathKey(stem(destination)))
        throw new ProjectionHold('destination_occupied');
      await vault.move(companion, stem(destination), 'folder', undefined, signal);
      changed++;
    }
    if (!keep) edits?.named(project, posix.basename(destination, '.md'), mark!, replaced);
    changed += await fields(project, destination, notes.get(current)!.properties, scan, areasRead, signal);
    await owners.rebind(generation, destination, signal);
    return { path: destination, changed };
  }

  /**
   * Where a Project's note belongs: its status folder, or `keepFolder`, under its title, or under the note's own name
   * when `keep` names it.
   */
  function target(project: ProjectState, current: string | undefined, folders: string[], keep?: string, keepFolder?: string) {
    const parsed = current ? projectFromNote(projectRoot, current) : null;
    const name = keep ? posix.basename(keep, '.md') : project.title;
    if (keepFolder !== undefined && current) {
      const same = keep ? keep === current : parsed && parsed !== 'invalid' ? parsed.title === project.title
        : posix.basename(current, '.md') === project.title;
      return same ? current : `${keepFolder}/${name}.md`;
    }
    if (parsed && parsed !== 'invalid' && parsed.status === project.status && (keep ? keep === current : parsed.title === project.title)) return current!;
    const folder = parsed && parsed !== 'invalid' && parsed.status === project.status ? posix.dirname(current!) : statusFolder(project.status, folders);
    return `${folder}/${name}.md`;
  }
  function statusFolder(status: ProjectState['status'], folders: string[]) {
    const matches = folders.filter(path => posix.dirname(path) === projectRoot && statusNames[status].includes(posix.basename(path).toLowerCase()));
    if (matches.length > 1) throw new ProjectionHold('status_folder_ambiguous');
    if (matches.length === 1) return matches[0];
    // Notes directly in the Projects folder are Active.
    if (status === 'active') return projectRoot;
    throw new ProjectionHold('status_folder_missing');
  }
  /** The `area` value GTD writes for a Project, or undefined for none. */
  function areaField(project: ProjectState) {
    const paths = project.areaIds.map(id => areas ? areas.pathOf(id) : id);
    if (paths.some(path => path === undefined)) throw new ProjectionHold('area_unresolved');
    return paths.length ? areaValue(paths as string[]) : undefined;
  }
  function noteText(project: ProjectState, body?: string | null) {
    const value = areaField(project);
    const area = value !== undefined ? `area: ${JSON.stringify(value)}\n` : '';
    const defer = project.deferUntil ? `defer-until: ${project.deferUntil}\n` : '';
    // Supplied Markdown keeps its content. GTD owns the frontmatter fields it writes.
    const content = body?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    return `---\nid: ${project.id}\n${area}${defer}---\n\n${content || `## ${relationshipsHeading}\n\n${relationshipTable}`}\n`;
  }
  // A field GTD did not read is never written: Areas it could not read stay as they are until assigned in GTD.
  function differences(project: ProjectState, path: string, properties: Record<string, unknown>,
    resolve: (ref: unknown, from: string) => string | undefined, areasRead = true) {
    const written = [properties.area ?? []].flat().map(ref => resolve(ref, path));
    // Before Areas are imported, a Project's Area references are their paths.
    const wanted = project.areaIds.map(id => areas ? areas.pathOf(id) : id);
    if (areasRead && wanted.some(target => target === undefined)) throw new ProjectionHold('area_unresolved');
    const set: Record<string, unknown> = {};
    const remove: string[] = [];
    if (areasRead && (written.some(id => id === undefined) || !sameSet(written as string[], wanted as string[]))) {
      if (wanted.length) set.area = areaValue(wanted as string[]);
      else remove.push('area');
    }
    const deferred = properties['defer-until'];
    if (project.deferUntil !== null && String(deferred) !== project.deferUntil) set['defer-until'] = project.deferUntil;
    if (project.deferUntil === null && deferred !== undefined) remove.push('defer-until');
    return Object.keys(set).length || remove.length ? { set, remove } : undefined;
  }
  function areaResolver(scan: Scan) {
    return areaLookup(layout.root, areaRoot, new Set(scan.notes.map(row => row.path)), new Set(scan.folders));
  }
  /** How the scan's Area references name GTD's Areas, the IDs Area notes declare included. */
  function scanNames(scan: Scan, areas: NonNullable<Parameters<typeof obsidianProjection>[4]>) {
    const ids = new Map(scan.notes.map(note => [note.path, note.properties.id]));
    return areaNames(layout.root, areaRoot, new Set(scan.notes.map(row => row.path)), new Set(scan.folders), areas,
      async path => { const id = ids.get(path); return typeof id === 'string' ? id : undefined; });
  }
  /** The note fields a change writes. */
  function touched(change: { set: Record<string, unknown>; remove: string[] }) {
    return (['area', 'defer'] as NoteField[]).filter(field => noteKey[field] in change.set || change.remove.includes(noteKey[field]));
  }
  async function fields(project: ProjectState, path: string, scanned: Record<string, unknown>, scan: Scan, areasRead: boolean,
    signal: AbortSignal) {
    const resolve = areaResolver(scan);
    const listed = differences(project, path, scanned, resolve, areasRead);
    if (edits && areas) edits.inStep(project, scanned, (['area', 'defer'] as NoteField[])
      .filter(field => (field !== 'area' || areasRead) && !(listed && touched(listed).includes(field))));
    if (!listed) return 0;
    const mark = edits?.mark();
    const note = await vault.note(path, signal);
    if (note?.properties.id !== project.id) throw new ProjectionHold('changed');
    const change = differences(project, path, note.properties, resolve, areasRead);
    if (!change) return 0;
    // An Area or defer date the owner typed that GTD has not taken in is left as it is, unless GTD changed it since.
    let dropped: NoteField[] = [];
    if (edits && areas) {
      const fields = await edits.allowed(project, path, note.properties, touched(change), scanNames(scan, areas));
      const allowed = fields.allowed;
      dropped = fields.dropped;
      if (!allowed.includes('area')) { delete change.set.area; change.remove = change.remove.filter(key => key !== 'area'); }
      if (!allowed.includes('defer')) { delete change.set['defer-until']; change.remove = change.remove.filter(key => key !== 'defer-until'); }
      if (!Object.keys(change.set).length && !change.remove.length) return 0;
    }
    await vault.setProperties(path, note.hash, change.set, change.remove, signal);
    if (edits && areas) edits.written(project, Object.fromEntries(touched(change).map(field =>
      [field, change.set[noteKey[field]]])), mark!, note.properties, dropped);
    return 1;
  }
  /** Why projecting each just-read Project would change its note. Import refuses rather than coercing a GTD-owned field. */
  async function check(projects: { project: ProjectState; path: string; areasRead?: boolean }[], signal: AbortSignal) {
    const scan = await vault.inventory([projectRoot, areaRoot], signal);
    const notes = new Map(scan.notes.map(note => [note.path, note]));
    const resolve = areaResolver(scan);
    const titles = new Map<string, number>();
    for (const note of scan.notes) {
      const parsed = projectFromNote(projectRoot, note.path);
      if (parsed && parsed !== 'invalid') titles.set(pathKey(parsed.title), (titles.get(pathKey(parsed.title)) ?? 0) + 1);
    }
    // Folders where a Project note or its companion folder can sit.
    const levels = new Set([projectRoot, ...scan.folders.filter(folder => posix.dirname(folder) === projectRoot &&
      Object.values(statusNames).flat().includes(posix.basename(folder).toLowerCase()))]);
    const companions = new Set(scan.folders.filter(folder => levels.has(posix.dirname(folder))).map(folder => pathKey(posix.basename(folder))));
    const folders = new Set(scan.folders);
    const problems: { id: string; reason: string }[] = [];
    // Once GTD takes in note edits, a note's Area or defer date that differs from GTD's is an edit: taken in on the next
    // look, or held for a reason the out-of-step view shows. It is reported only by that reason.
    const held = edits && areas ? edits.holds() : undefined;
    const keys = new Set([...scan.folders, ...scan.notes.map(note => note.path)].map(pathKey));
    for (const { project, path, areasRead } of projects) {
      const note = notes.get(path);
      const add = (reason: string) => problems.push({ id: project.id, reason });
      if (!note) { add('note_missing'); continue; }
      const unique = (titles.get(pathKey(project.title)) ?? 0) <= 1;
      if (!unique) add('duplicate_title');
      // A companion folder away from its note means an earlier move stopped part-way. One beside the note in another
      // letter case is the note's own, and a note whose name GTD holds keeps that name.
      const besideNote = scan.folders.some(folder => pathKey(folder) === pathKey(stem(path)));
      // A note in another folder than its status's is a move: taken in on the next look, or held for its reason.
      const place = held ? projectPlace(projectRoot, path, keys) : null;
      const keepFolder = place !== null && place !== project.status ? posix.dirname(path) : undefined;
      if (target(project, path, scan.folders, held?.get(project.id)?.name ? path : undefined, keepFolder) !== path ||
          unique && !besideNote && companions.has(pathKey(project.title)))
        add('note_layout');
      const raw = note.properties['defer-until'];
      if (project.status === 'deferred' && !project.deferUntil) add(raw === undefined ? 'defer_date_missing' : 'defer_date_invalid');
      const change = differences(project, path, note.properties, resolve);
      // Areas GTD never read are still reported as information, as before.
      if (held && areasRead !== false) {
        for (const reason of Object.values(held.get(project.id) ?? {})) add(reason);
        continue;
      }
      if (change?.remove.includes('defer-until') && project.status !== 'deferred') add('defer_date_outside_deferred');
      if (change && ('area' in change.set || change.remove.includes('area')))
        add([note.properties.area ?? []].flat().some(ref => resolve(ref, path) === undefined) ? 'area_unresolved' : 'area_mismatch');
    }
    return problems;
  }
}

type AreaMarks = Pick<SqliteAreas, 'pending' | 'projected' | 'failed'> &
  Partial<Pick<SqliteAreas, 'companions' | 'companionMade' | 'companionHeld'>>;
type SectionResult<W> = { id: string; revision: number; written: W; version: string | null; changed: number } | { id: string; failure: string };
/** A group of sections GTD writes: what is pending, and marks for what the note shows now or why it waits. */
type SectionMarks<W, I> = { pending(limit: number): I[]; delivered(id: string, revision: number, written: W, version: string | null): void;
  held(id: string, reason: string): void };
export type ConversationMarks = SectionMarks<Conversation[], ConversationProjectionItem>;
export type StandardMarks = SectionMarks<string, StandardProjectionItem>;
export type RoleMarks = { pending(limit: number): RoleProjectionItem[]; projected(ownerId: string, revision: number, baseline: string): void;
  failed(ownerId: string, reason: string): void;
  /** The Person a People note path names, so a link to a renamed note still counts as theirs. */
  person(path: string): string | undefined;
  pendingPeople(limit: number): PersonProjectionItem[]; personProjected(id: string, path: string): void;
  personFailed(id: string, reason: string): void;
  /** Whether the latest complete People listing marks this note as one whose properties Obsidian cannot read. */
  unreadable?(path: string): boolean };
/**
 * Project one page of marked Areas, then of marked Projects, and record each result. A failure keeps the mark.
 * An Area that moved marks the Projects filed in it, so their Area field follows in this pass.
 */
export async function projectionPass(marks: Pick<SqliteProjects, 'pending' | 'projected' | 'failed' | 'markFiled'>,
  project: ReturnType<typeof obsidianProjection>, signal: AbortSignal, limit = 32, areaMarks?: AreaMarks, roleMarks?: RoleMarks,
  standardMarks?: StandardMarks, conversationMarks?: ConversationMarks) {
  const areaItems = areaMarks?.pending(limit) ?? [];
  const areaReasons = new Set<string>(), areaHolds: string[] = [];
  let areasFailed = 0, areasChanged = 0;
  for (const result of areaItems.length ? await project.areas(areaItems, signal) : []) {
    if ('path' in result) {
      areaMarks!.projected(result.id, areaItems.find(row => row.area.id === result.id)!.revision, result.path, marks.markFiled);
      areasChanged += result.changed;
    } else {
      areaMarks!.failed(result.id, result.failure);
      areaReasons.add(result.failure);
      areaHolds.push(`${result.id}:${result.failure}`);
      areasFailed++;
    }
  }
  // Then each Area's companion folder, beside the note the Area now has.
  const folderItems = areaMarks?.companions?.(limit) ?? [];
  for (const result of folderItems.length ? await project.folders(folderItems, signal) : []) {
    if ('changed' in result) {
      areaMarks!.companionMade!(result.id);
      areasChanged += result.changed;
    } else {
      areaMarks!.companionHeld!(result.id, result.failure);
      areaReasons.add(result.failure);
      areaHolds.push(`${result.id}:folder:${result.failure}`);
      areasFailed++;
    }
  }
  const items = marks.pending(limit);
  const results = items.length ? await project(items, signal) : [];
  const reasons = new Set<string>();
  let changed = 0, failed = 0;
  for (const result of results) {
    if ('path' in result) {
      marks.projected(result.id, items.find(row => row.project.id === result.id)!.revision, result.path);
      changed += result.changed;
    } else {
      marks.failed(result.id, result.failure, result.found);
      reasons.add(result.failure);
      failed++;
    }
  }
  for (const reason of areaReasons) reasons.add(reason);
  // Roles follow, so a table is written where its note now is.
  const roleItems = roleMarks?.pending(limit) ?? [];
  for (const result of roleItems.length ? await project.roles(roleItems, signal, roleMarks!.person) : []) {
    if ('baseline' in result) {
      roleMarks!.projected(result.id, roleItems.find(row => row.ownerId === result.id)!.revision, result.baseline);
      changed += result.changed;
    } else {
      roleMarks!.failed(result.id, result.failure);
      reasons.add(result.failure);
      failed++;
    }
  }
  // Then each People note GTD has not yet seen declare its Person ID.
  const peopleItems = roleMarks?.pendingPeople(limit) ?? [];
  // Obsidian refuses the checked read that comes before the write to a note whose properties it cannot read: that note is
  // not asked, and is held as a refused one is (Plan 073).
  const unread = peopleItems.filter(item => roleMarks!.unreadable?.(item.path)), asked = peopleItems.filter(item => !unread.includes(item));
  for (const result of [...asked.length ? await project.people(asked, signal) : [],
    ...unread.map(item => ({ id: item.personId, failure: 'unavailable' }))]) {
    if ('path' in result) {
      roleMarks!.personProjected(result.id, result.path);
      changed += result.changed;
    } else {
      roleMarks!.personFailed(result.id, result.failure);
      reasons.add(result.failure);
      failed++;
    }
  }
  const mark = <W>(marks: SectionMarks<W, unknown>, results: SectionResult<W>[]) => { for (const result of results) {
    if ('written' in result) {
      marks.delivered(result.id, result.revision, result.written, result.version);
      changed += result.changed;
    } else {
      marks.held(result.id, result.failure);
      reasons.add(result.failure);
      failed++;
    }
  } };
  // Each Standard, and each Project's conversations, are written to their sections. A hold holds only those sections.
  const standardItems = standardMarks?.pending(limit) ?? [], conversationItems = conversationMarks?.pending(limit) ?? [];
  if (standardItems.length) mark(standardMarks!, await project.standards(standardItems, signal));
  if (conversationItems.length) mark(conversationMarks!, await project.conversations(conversationItems, signal));
  return { areas: areaItems.length, folders: folderItems.length, projects: results.length, roles: roleItems.length, people: peopleItems.length,
    standards: standardItems.length, conversations: conversationItems.length, changed: changed + areasChanged,
    failed: failed + areasFailed, reasons: [...reasons].sort(), areaHolds: areaHolds.sort(),
    more: [items, areaItems, folderItems, roleItems, peopleItems, standardItems, conversationItems].some(rows => rows.length === limit) &&
      failed + areasFailed === 0 };
}

export const moveReply = z.object({ outcome: z.string() });
/** GTD's checks of Obsidian's answers to `createNote` and a projected section's `writeNoteSection`, `createFolder`, and a checked section read. */
export const replyWithReason = moveReply.extend({ reason: z.string().optional() });
export const folderReply = z.object({ outcome: z.enum(['created', 'exists', 'occupied', 'not_created', 'uncertain']) });
export const checkedSectionEvidence = noteEvidence.extend({ section: z.string().max(16000) });
/** The projection's vault boundary over the Obsidian plugin. */
export function obsidianVault(sdk: BbPluginApi['sdk'], source: string, root: string): ProjectVault {
  // A note with an unresolved sync conflict is held for that reason, not as unavailable.
  const rpc = (method: string, input: Parameters<typeof vaultRpc>[2], signal: AbortSignal) => vaultRpc(sdk, method, input, signal)
    .catch(error => { throw noteConflict(error) ? new ProjectionHold('conflict') : error; });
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
      const reply = replyWithReason.parse(
        await rpc('createNote', { vaultId: source, path, text, operationId: noteOperationId() }, signal));
      // Obsidian refuses a create both where a file is and where the name has an unresolved sync conflict; a read tells
      // them apart, and itself holds a sync conflict as one.
      if (reply.outcome === 'not_saved' && reply.reason === 'conflict' && await this.note(path, signal))
        throw new ProjectionHold('destination_occupied');
      if (reply.outcome === 'not_saved') throw new ProjectionHold(reply.reason === 'conflict' ? 'conflict' : 'create_refused');
      if (reply.outcome !== 'saved_locally_pending_sync') throw new ProjectionHold('uncertain');
    },
    async createFolder(path, signal) {
      let reply;
      try {
        reply = folderReply
          .parse(await vaultRpc(sdk, 'createFolder', { vaultId: source, path, operationId: noteOperationId() }, signal));
      } catch (error) {
        signal.throwIfAborted();
        // An Obsidian plugin from before folders could be made does not have the call.
        throw new ProjectionHold(unknownMethod(error) ? 'folder_unsupported' : 'folder_refused');
      }
      if (reply.outcome === 'created' || reply.outcome === 'exists') return reply.outcome;
      throw new ProjectionHold(reply.outcome === 'occupied' ? 'folder_occupied' : reply.outcome === 'uncertain' ? 'folder_uncertain' : 'folder_refused');
    },
    async setProperties(path, expectedHash, set, remove, signal) {
      const reply = moveReply.parse(await rpc('writeProperties', { vaultId: source, path, expectedHash, operationId: noteOperationId(),
        ...(Object.keys(set).length && { set: set as Record<string, string | string[]> }), ...(remove.length && { remove }) }, signal));
      if (reply.outcome !== 'saved_locally_pending_sync') throw new ProjectionHold(reply.outcome === 'not_saved' ? 'save_refused' : 'uncertain');
    },
    async section(path, heading, signal) {
      if (!await this.note(path, signal)) return null;
      return noteSection.parse(await rpc('readNoteSection', { vaultId: source, path, heading }, signal));
    },
    async checkedSection(path, heading, signal) {
      try {
        const evidence = await rpc('noteEvidence', { vaultId: source, path, requireUnconflicted: true, reportMissing: true,
          requiredSection: heading, allowMissingSection: true }, signal);
        if (evidence === null) return null;
        const note = checkedSectionEvidence.parse(evidence);
        return { hash: note.hash, text: note.section };
      } catch (error) {
        // Obsidian names no category for a refused read. A note it still reads whole has sections it cannot read exactly.
        signal.throwIfAborted();
        if (await this.note(path, signal).then(note => !!note, () => false)) throw new ProjectionHold('section_unreadable');
        throw error;
      }
    },
    async writeSection(path, heading, text, expectedHash, signal) {
      // The TODO section must come through any other section's write unchanged.
      const reply = replyWithReason.parse(await rpc('writeNoteSection', { vaultId: source, path,
        heading, text, expectedHash, operationId: noteOperationId(), preserveTodo: true }, signal));
      if (reply.outcome !== 'saved_locally_pending_sync') throw new ProjectionHold(reply.outcome !== 'not_saved' ? 'uncertain'
        : reply.reason === 'invalid_section' ? 'section_refused' : 'save_refused');
    },
  };
}
