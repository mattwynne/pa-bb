import { createHash } from 'node:crypto';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { avatarEdit, avatarOf, checkedNoteSection, delivered, firstSectionTask, header, noteSection, personBio, properties as noteProperties,
  Refusal, replaceNoteSection, StandInLimit, syncConflictMessage, writeProperties } from './obsidian-stand-in-notes.ts';

/**
 * The one stand-in for the Obsidian plugin: how it answers each RPC GTD calls, over a synthetic vault. The in-process
 * installation (`installation.ts`) keeps the vault in memory; the rendered review's test plugin
 * (`test/obsidian-stand-in-plugin.ts`) loads it from a folder on disk for each call. Both call `answer` here.
 * `test/obsidian-agreement.test.ts` checks its answers against the real Obsidian plugin's (Plan 070). A form of note it
 * does not model throws `StandInLimit`, which fails the scenario: extend the stand-in, with an agreement case.
 */
export type StandInVault = {
  vaultId: string;
  name: string;
  /** Note text by vault path, in listing order. */
  notes: Map<string, string>;
  folders: string[];
  /** Attachment bytes by vault path. */
  attachments: Map<string, Uint8Array>;
  /** Section save receipts by operation ID, as Obsidian keeps them. */
  receipts: Map<string, { outcome: 'saved_locally_pending_sync'; hash: string; previousHash: string }>;
  /** The method of each change made. */
  writes: string[];
  /** The notes whose properties were written. */
  propertyWrites: string[];
  /** What GTD asked of each person save: the method, hashes of the photo and its source page, the version it held. */
  personWrites: PersonWrite[];
  incomplete: boolean;
  /** Obsidian refuses the next folder move once. */
  refuseFolderMove: boolean;
  /** Obsidian's section writer refuses every section save, as it does a section it cannot store exactly. */
  refuseSections: boolean;
  /** Obsidian refuses to create any note. */
  refuseNotes?: boolean;
  /** Obsidian refuses every property write, as it does one whose note changed. */
  refuseProperties?: boolean;
  /** Obsidian refuses to move or rename any note. */
  refuseMoves?: boolean;
  /**
   * Paths with an unresolved sync conflict, in either shape iCloud leaves, as the Obsidian plugin tells them apart by the
   * files there. With the note gone from `notes`, moved aside into numbered copies: Obsidian lists no note there,
   * refuses every read (a checked read as a conflict, others with its sync-conflict message), every write, and a note
   * created there. With the note still in `notes` and a conflict copy beside it: Obsidian lists the note and answers an
   * unchecked read, but refuses a checked read as a conflict and a write as changed.
   */
  conflictedNotes?: Set<string>;
  /** Each checked read Obsidian refused for a sync conflict, by path. */
  conflictReads?: string[];
  /** An Obsidian plugin from before folders could be made: it has no folder create. */
  lacksFolderCreate?: boolean;
  /** Each folder GTD asked Obsidian to make, in order. */
  folderAttempts?: string[];
  /** Each path GTD asked Obsidian to create a note at, in order. */
  createAttempts?: string[];
  /** Runs before each note evidence read, to stop GTD part-way through an import. */
  gate?: () => Promise<void> | void;
  /**
   * How Obsidian answers its counter of changes under folders: by default it moves whenever a note or folder under them
   * changes, at any depth. `unanswered` answers null, as Obsidian does in its file-scan mode or while it indexes; `refused`
   * fails the call; `frozen` never moves, as a watch that missed an event.
   */
  folderCounter?: 'unanswered' | 'refused' | 'frozen';
  /** Obsidian refuses every note evidence read that asks for no section, such as a check of a note's version. */
  versionsRefused?: boolean;
  /** Notes whose version Obsidian declines to show, answering with a refusal. */
  declinedNotes?: Set<string>;
};
export type PersonWrite = { method: 'savePersonAvatar' | 'savePersonBio'; path: string; expectedHash: string;
  outcome: 'saved_locally_pending_sync' | 'not_saved'; photoSha?: string; sourceSha?: string | null; bioSha?: string };

export const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
/** A step's quick reading of a note's properties, one per line, to find and check notes; not how the stand-in answers. */
export const props = (text: string): Record<string, unknown> => {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  return Object.fromEntries(front.split('\n').filter(Boolean).map(line => {
    const [key, ...rest] = line.split(': ');
    const value = rest.join(': ');
    try { return [key, JSON.parse(value)]; } catch { return [key, value]; }
  }));
};
/** The image types the Obsidian plugin saves as a person's photo, by their bytes. */
function imageType(bytes: Buffer) {
  if (!bytes.length || bytes.length > 1024 * 1024) return undefined;
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.subarray(-8, -4).toString('ascii') === 'IEND') return { mime: 'image/png', ext: 'png' };
  if (bytes.length >= 12 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) && bytes.readUInt16BE(bytes.length - 2) === 0xffd9)
    return { mime: 'image/jpeg', ext: 'jpg' };
  if (bytes.length >= 14 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)) && bytes.at(-1) === 0x3b) return { mime: 'image/gif', ext: 'gif' };
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
      bytes.readUInt32LE(4) === bytes.length - 8) return { mime: 'image/webp', ext: 'webp' };
  return undefined;
}
/** The note at a path, as the Obsidian plugin finds it: by its composed name, whichever form the file name is stored in. */
function noteAt(vault: StandInVault, path: string): [string, string] | undefined {
  const text = vault.notes.get(path);
  if (text !== undefined) return [path, text];
  const composed = path.normalize('NFC');
  return [...vault.notes].find(([key]) => key.normalize('NFC') === composed);
}
/** Whether a folder exists: listed, or holding a note or file. */
const folderExists = (vault: StandInVault, folder: string) => !folder || vault.folders.includes(folder) ||
  [...vault.notes.keys(), ...vault.attachments.keys()].some(path => path.startsWith(folder + '/'));

const counterEpoch = '00000000-0000-4000-8000-000000000000';
const counters = new WeakMap<StandInVault, Map<string, { digest: string; count: number }>>();
export async function answer(vault: StandInVault, method: string, input: any): Promise<unknown> {
  try { return await answerOrRefuse(vault, method, input); }
  catch (error) { throw error instanceof Refusal ? delivered(error) : error; }
}
async function answerOrRefuse(vault: StandInVault, method: string, input: any): Promise<unknown> {
  const fingerprint = sha('synthetic vault');
  switch (method) {
    case 'vaultLocations': return { vaults: [{ id: vault.vaultId, root: '', name: vault.name }], incomplete: false };
    // A root other than the vault's own is GTD's only when it is a vault itself, with its own `.obsidian` folder.
    case 'gtdOwnershipScope': return !input.root || vault.folders.includes(`${input.root}/.obsidian`)
      ? { state: 'granted', fingerprint } : { state: 'denied' };
    case 'gtdOwnershipEvidence': return { fingerprint, pending: false, ...(input.requireAreaIdentityExclusions && { areaIdentityExclusions: true }) };
    case 'inventoryRevision': {
      if (vault.folderCounter === 'refused') throw new experimental_PluginRpcCallError({ code: 'transport_error', message: 'Synthetic counter refused' });
      if (vault.folderCounter === 'unanswered') return null;
      if (vault.folderCounter === 'frozen') return `${counterEpoch}:0`;
      // The stand-in counts each change it sees in what the folders hold, as Obsidian counts the changes it is told of.
      const under = (path: string) => input.folders.some((folder: string) => path === folder || path.startsWith(folder + '/'));
      const digest = sha(JSON.stringify([[...vault.notes].filter(([path]) => under(path)), vault.folders.filter(under)]));
      const key = JSON.stringify(input.folders);
      const last = counters.get(vault)?.get(key);
      const count = !last ? 1 : last.digest === digest ? last.count : last.count + 1;
      counters.set(vault, (counters.get(vault) ?? new Map()).set(key, { digest, count }));
      return `${counterEpoch}:${count}`;
    }
    case 'vaultInventory': {
      const keep = (path: string) => !input.folders || input.folders.some((folder: string) => path === folder || path.startsWith(folder + '/'));
      const fields = new Set<string>(input.fields ?? []);
      return {
        source: { vaultId: vault.vaultId, name: vault.name, cloudConnected: false, enabled: true, phase: 'idle', lastSuccess: null, failure: null },
        folders: vault.folders.filter(keep), incomplete: vault.incomplete,
        // A note whose properties Obsidian cannot read is listed as malformed, with none.
        notes: [...vault.notes].filter(([path]) => keep(path)).map(([path, text]) => {
          const { valid, properties } = header(text);
          return { path, malformed: !valid, properties: Object.fromEntries(Object.entries(properties).filter(([key]) => fields.has(key))) };
        }),
      };
    }
  }
  if (method === 'movePath' && input.kind === 'folder') {
    const index = vault.folders.indexOf(input.path);
    if (index < 0 || vault.folders.includes(input.destination) || vault.refuseFolderMove)
      return vault.refuseFolderMove = false, { operationId: input.operationId, outcome: 'not_moved' };
    vault.writes.push('movePath');
    // A folder takes everything in it along.
    const inside = (path: string) => path.startsWith(input.path + '/') ? input.destination + path.slice(input.path.length) : path;
    vault.folders = vault.folders.map(folder => folder === input.path ? input.destination : inside(folder));
    vault.notes = new Map([...vault.notes].map(([path, text]) => [inside(path), text]));
    return { operationId: input.operationId, outcome: 'moved_locally_pending_sync' };
  }
  if (method === 'createFolder') {
    vault.folderAttempts?.push(input.path);
    if (vault.lacksFolderCreate) throw new experimental_PluginRpcCallError({ code: 'unknown_method', message: 'Synthetic older Obsidian plugin' });
    // As the Obsidian plugin does: one folder in a folder that exists, never over anything with the name in any letter case.
    const key = (path: string) => path.normalize('NFC').toLocaleLowerCase('und');
    const parent = input.path.includes('/') ? input.path.slice(0, input.path.lastIndexOf('/')) : '';
    if (parent && !folderExists(vault, parent)) return { operationId: input.operationId, outcome: 'not_created' };
    const same = [...vault.folders, ...vault.notes.keys(), ...vault.attachments.keys()].find(path => key(path) === key(input.path));
    if (same) return { operationId: input.operationId, outcome: same === input.path && vault.folders.includes(same) ? 'exists' : 'occupied' };
    vault.writes.push(method);
    vault.folders.push(input.path);
    return { operationId: input.operationId, outcome: 'created' };
  }
  if (method === 'createNote') {
    vault.createAttempts?.push(input.path);
    if (noteAt(vault, input.path) || vault.conflictedNotes?.has(input.path))
      return { operationId: input.operationId, outcome: 'not_saved', reason: 'conflict' };
    // A note is made only in a folder that exists.
    if (vault.refuseNotes || !folderExists(vault, input.path.slice(0, Math.max(0, input.path.lastIndexOf('/')))))
      return { operationId: input.operationId, outcome: 'not_saved' };
    vault.writes.push(method);
    vault.notes.set(input.path, input.text);
    return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
  }
  if (method === 'noteSaveReceipt') return vault.receipts.get(input.operationId) ?? null;
  if (method === 'noteEvidence') {
    await vault.gate?.();
    if (vault.declinedNotes?.has(input.path) && !input.requiredSection)
      throw new experimental_PluginRpcCallError({ code: 'invalid', message: 'Synthetic version declined' });
    if (vault.versionsRefused && !input.requiredSection)
      throw new experimental_PluginRpcCallError({ code: 'transport_error', message: 'Synthetic version refused' });
    if (input.allowMissingSection && (!input.requireUnconflicted || !input.requiredSection)) throw new Refusal('invalid_section');
  }
  const found = noteAt(vault, input.path);
  const conflicted = !!vault.conflictedNotes?.has(input.path);
  // Obsidian answers a checked read of a path with an unresolved sync conflict with a refusal, in either shape.
  if (method === 'noteEvidence' && input.requireUnconflicted && conflicted) {
    vault.conflictReads?.push(input.path);
    throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'Inspect and resolve the note conflict before retrying.' });
  }
  if (method === 'replayLocalMutation' && input.type !== 'section') throw new StandInLimit(`a replayed ${input.type} change`);
  if (!found) {
    // A section write at a missing note is not saved; a property write reads the note first, so it is refused as the read is.
    if (method === 'writeNoteSection' || method === 'replayLocalMutation' || method === 'savePersonBio')
      return { operationId: input.operationId, outcome: 'not_saved' };
    if (method === 'savePersonAvatar')
      return { operationId: input.operationId, attachmentOperationId: input.attachmentOperationId, outcome: 'not_saved' };
    // A move finds no source file, conflict or not (read from the plugin's code; not compared, Plan 070).
    if (method === 'movePath') return { operationId: input.operationId, outcome: 'not_moved' };
    // A note moved aside by a sync conflict is not missing: Obsidian says so, rather than answering that it is gone.
    if (conflicted) throw new Refusal('sync_conflict', syncConflictMessage);
    if (method === 'noteEvidence' && input.reportMissing) return null;
    if (['noteEvidence', 'readNoteSection', 'readSectionTask', 'readPerson', 'writeProperties'].includes(method)) throw new Refusal('not_found');
    throw new StandInLimit(`the call ${method}`);
  }
  const [path, note] = found;
  switch (method) {
    case 'noteEvidence': {
      const proof = { hash: sha(note), properties: noteProperties(note), receipt: null };
      if (!input.requiredSection) return proof;
      if (input.allowMissingSection) return { ...proof, ...checkedNoteSection(note, input.requiredSection) };
      const section = noteSection(note, input.requiredSection);
      if (!section.range || section.text.length > 16000 || !noteSection(note, input.requiredSection, 2).range) throw new Refusal('invalid_section');
      return { ...proof, section: section.text };
    }
    case 'readNoteSection': return { hash: sha(note), text: noteSection(note, input.heading).text };
    case 'readSectionTask': return { text: firstSectionTask(note, input.heading) };
    // A People note's profile, as the Obsidian plugin reads it, with the photo GTD saved.
    case 'readPerson': {
      if (!path.startsWith((input.root ? input.root + '/' : '') + 'People/')) throw new Refusal('invalid_path');
      const { valid, properties: read } = header(note);
      const props = valid ? read : {};
      if (props.avatar !== undefined || props.photo !== undefined || /!\[(?!Avatar\]\(<\.\/avatar-)|!\[\[/.test(note))
        throw new StandInLimit('a People note photo other than the one GTD saves');
      const properties: Record<string, unknown> = Object.fromEntries(['name', 'organization', 'organisation', 'email'].flatMap(key =>
        typeof props[key] === 'string' && (props[key] as string).length <= 320 ? [[key, props[key]]] : []));
      const bio = personBio(note, props.bio);
      if (bio && bio.length <= 4096) properties.bio = bio;
      const photo = avatarOf(note);
      const file = photo && path.replace(/[^/]*$/, photo.file);
      const bytes = file ? vault.attachments.get(file) : undefined;
      const image = bytes && imageType(Buffer.from(bytes));
      return { hash: sha(note), properties, avatar: image ? { path: file, mime: image.mime, base64: Buffer.from(bytes!).toString('base64'),
        ...(photo!.source && { source: photo!.source }) } : null };
    }
    case 'savePersonAvatar': {
      const bytes = Buffer.from(input.base64, 'base64');
      const image = imageType(bytes);
      const changed = sha(note) !== input.expectedHash || conflicted;
      // As the Obsidian plugin does: a note whose properties it cannot read is refused before anything is written (Plan 073).
      const unreadable = !header(note).valid;
      const ids = { operationId: input.operationId, attachmentOperationId: input.attachmentOperationId };
      vault.personWrites.push({ method, path: input.path, expectedHash: input.expectedHash, photoSha: sha(bytes), sourceSha: input.source ? sha(input.source) : null,
        outcome: changed || !image || unreadable ? 'not_saved' : 'saved_locally_pending_sync' });
      if (!image) return { ...ids, outcome: 'not_saved', reason: 'invalid_image' };
      const file = `avatar-${sha(bytes)}.${image.ext}`;
      const attachmentPath = path.replace(/[^/]*$/, file);
      // The Obsidian plugin checks the properties before the note's version and its sync conflict.
      if (unreadable) return { ...ids, outcome: 'not_saved', reason: 'invalid_section', attachmentPath };
      if (changed) return { ...ids, outcome: 'not_saved', reason: 'changed' };
      vault.writes.push(method);
      vault.attachments.set(attachmentPath, bytes);
      vault.notes.set(path, avatarEdit(note, file, input.source));
      return { ...ids, attachmentPath, outcome: 'saved_locally_pending_sync' };
    }
    case 'savePersonBio': {
      const changed = sha(note) !== input.expectedHash || conflicted;
      const { valid, properties } = header(note);
      vault.personWrites.push({ method, path: input.path, expectedHash: input.expectedHash, bioSha: sha(input.bio),
        outcome: changed || !valid ? 'not_saved' : 'saved_locally_pending_sync' });
      if (changed) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
      if (!valid) return { operationId: input.operationId, outcome: 'not_saved', reason: 'invalid_section' };
      // As the Obsidian plugin does: a legacy bio property goes, and the photo keeps a heading of its own below the bio.
      let text = Object.hasOwn(properties, 'bio') ? writeProperties(note, { set: {}, remove: ['bio'] }) : note;
      const section = noteSection(text, 'Bio', 2), photo = avatarOf(text);
      const at = photo && text.indexOf('<!-- GTD person avatar -->');
      if (section.range && at !== undefined && at >= section.range.start && at < section.range.end)
        text = text.slice(0, at) + '## Photo' + (text.match(/\r?\n/)?.[0] ?? '\n').repeat(2) + text.slice(at);
      vault.writes.push(method);
      vault.notes.set(path, replaceNoteSection(text, 'Bio', input.bio, 2));
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }
    // A save whose reply was lost is replayed with the same operation and expected version, as Obsidian does.
    case 'replayLocalMutation':
    case 'writeNoteSection': {
      if (vault.refuseSections) return { operationId: input.operationId, outcome: 'not_saved', reason: 'invalid_section' };
      if (sha(note) !== input.expectedHash || conflicted) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
      let next: string;
      try { next = replaceNoteSection(note, input.heading, input.text, undefined, input.preserveTodo); }
      catch (error) {
        if (error instanceof Refusal) return { operationId: input.operationId, outcome: 'not_saved', reason: 'invalid_section' };
        throw error;
      }
      vault.writes.push(method);
      vault.notes.set(path, next);
      vault.receipts.set(input.operationId, { outcome: 'saved_locally_pending_sync', hash: sha(next), previousHash: sha(note) });
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }
    case 'movePath': {
      if (sha(note) !== input.expectedHash || noteAt(vault, input.destination) || vault.refuseMoves || conflicted)
        return { operationId: input.operationId, outcome: 'not_moved' };
      vault.writes.push(method);
      vault.notes.delete(path);
      vault.notes.set(input.destination, note);
      return { operationId: input.operationId, outcome: 'moved_locally_pending_sync' };
    }
    case 'writeProperties': {
      if (sha(note) !== input.expectedHash || vault.refuseProperties || conflicted) return { operationId: input.operationId, outcome: 'not_saved' };
      let next: string;
      try { next = writeProperties(note, { set: input.set ?? {}, remove: input.remove ?? [] }); }
      catch (error) {
        if (error instanceof Refusal) return { operationId: input.operationId, outcome: 'not_saved' };
        throw error;
      }
      vault.writes.push(method);
      vault.propertyWrites.push(input.path);
      vault.notes.set(path, next);
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }
    default: throw new StandInLimit(`the call ${method}`);
  }
}
