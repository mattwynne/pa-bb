import { createHash } from 'node:crypto';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';

/**
 * The one stand-in for the Obsidian plugin: how it answers each RPC GTD calls, over a synthetic vault. The in-process
 * installation (`installation.ts`) keeps the vault in memory; the rendered review's test plugin
 * (`test/obsidian-stand-in-plugin.ts`) loads it from a folder on disk for each call. Both call `answer` here.
 * It answers as GTD expects the Obsidian plugin to; nothing checks it against the real plugin.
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
  /** Paths with an unresolved sync conflict: Obsidian lists no note there, refuses a checked read and refuses to create one. */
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
export const props = (text: string): Record<string, unknown> => {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  return Object.fromEntries(front.split('\n').filter(Boolean).map(line => {
    const [key, ...rest] = line.split(': ');
    const value = rest.join(': ');
    try { return [key, JSON.parse(value)]; } catch { return [key, value]; }
  }));
};
/** The note's single `## <heading>` section, as the Obsidian plugin exposes it. */
const section = (note: string, name = 'TODO') => {
  const heading = new RegExp(`^## ${name}\\r?$`, 'mi').exec(note);
  const start = heading ? heading.index + heading[0].length + 1 : note.length;
  const end = /^#{1,2} /m.exec(note.slice(start))?.index ?? note.length - start;
  const trim = (text: string) => text.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');
  return {
    section: heading ? trim(note.slice(start, start + end)) : '', valid: !!heading,
    put: (draft: string) => heading ? note.slice(0, start) + '\n' + (trim(draft) ? trim(draft) + '\n\n' : '') + note.slice(start + end)
      : note + `\n## ${name}\n\n` + trim(draft) + '\n',
  };
};
// The stand-in's own photo line in a People note; the real plugin's format is its own tests' business.
const photoLine = /^!\[Avatar\]\(<\.\/([^>]+)>\)(?: (https:\/\/\S+))?$/m;
const imageMime = (bytes: Uint8Array) => bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 ? 'image/gif'
  : bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png' : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : undefined;

const counterEpoch = '00000000-0000-4000-8000-000000000000';
const counters = new WeakMap<StandInVault, Map<string, { digest: string; count: number }>>();
export async function answer(vault: StandInVault, method: string, input: any): Promise<unknown> {
  const fingerprint = sha('synthetic vault');
  switch (method) {
    case 'vaultLocations': return { vaults: [{ id: vault.vaultId, root: '', name: vault.name }], incomplete: false };
    case 'vaultDirectoryEvidence': return { fingerprint, legacyPending: false };
    case 'gtdOwnershipScope': return { state: 'granted', fingerprint };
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
        notes: [...vault.notes].filter(([path]) => keep(path)).map(([path, text]) => ({ path, malformed: false,
          properties: Object.fromEntries(Object.entries(props(text)).filter(([key]) => fields.has(key))) })),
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
    if (parent && !vault.folders.includes(parent)) return { operationId: input.operationId, outcome: 'not_created' };
    const same = [...vault.folders, ...vault.notes.keys()].find(path => key(path) === key(input.path));
    if (same) return { operationId: input.operationId, outcome: same === input.path && vault.folders.includes(same) ? 'exists' : 'occupied' };
    vault.writes.push(method);
    vault.folders.push(input.path);
    return { operationId: input.operationId, outcome: 'created' };
  }
  if (method === 'createNote') {
    vault.createAttempts?.push(input.path);
    if (vault.notes.has(input.path) || vault.conflictedNotes?.has(input.path))
      return { operationId: input.operationId, outcome: 'not_saved', reason: 'conflict' };
    if (vault.refuseNotes) return { operationId: input.operationId, outcome: 'not_saved' };
    vault.writes.push(method);
    vault.notes.set(input.path, input.text);
    return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
  }
  if (method === 'noteEvidence') await vault.gate?.();
  if (method === 'noteEvidence' && vault.declinedNotes?.has(input.path) && !input.requiredSection)
    throw new experimental_PluginRpcCallError({ code: 'invalid', message: 'Synthetic version declined' });
  if (method === 'noteEvidence' && vault.versionsRefused && !input.requiredSection)
    throw new experimental_PluginRpcCallError({ code: 'transport_error', message: 'Synthetic version refused' });
  // Obsidian answers a checked read of a path with an unresolved sync conflict with a refusal, not as missing.
  if (method === 'noteEvidence' && input.requireUnconflicted && vault.conflictedNotes?.has(input.path)) {
    vault.conflictReads?.push(input.path);
    throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'Inspect and resolve the note conflict before retrying.' });
  }
  const note = vault.notes.get(input.path);
  if (method === 'noteSaveReceipt') return vault.receipts.get(input.operationId) ?? null;
  if (note === undefined) {
    if (method === 'noteEvidence' && input.reportMissing) return null;
    throw new Error(`Synthetic vault has no note for ${method}`);
  }
  switch (method) {
    case 'noteEvidence': {
      const proof = { hash: sha(note), properties: props(note), receipt: null };
      if (!input.requiredSection) return proof;
      // Obsidian cannot read a section exactly when the note has two headings with its name.
      if ((note.match(new RegExp(`^#+ ${input.requiredSection}[ \\t]*$`, 'gmi')) ?? []).length > 1)
        throw new Error(`Synthetic note has two ${input.requiredSection} sections`);
      const { section: text, valid } = section(note, input.requiredSection);
      if (!valid && !input.allowMissingSection) throw new Error(`Synthetic note has no ${input.requiredSection} section`);
      return { ...proof, section: text, ...(input.allowMissingSection && { sectionNewline: '\n', ...(!valid && { sectionMissing: true }) }) };
    }
    case 'readNoteSection': return { hash: sha(note), text: section(note, input.heading).section };
    // A People note's profile, as the Obsidian plugin reads it, with the photo the stand-in saved.
    case 'readPerson': {
      const properties = Object.fromEntries(Object.entries(props(note)).filter(([key]) =>
        ['name', 'organization', 'organisation', 'email'].includes(key) && typeof props(note)[key] === 'string'));
      const bio = section(note, 'Bio').section;
      const [, file, source] = photoLine.exec(note) ?? [];
      const path = file && input.path.replace(/[^/]*$/, file);
      const bytes = path ? vault.attachments.get(path) : undefined;
      const mime = bytes && imageMime(bytes);
      return { hash: sha(note), properties: { ...properties, ...(bio && { bio }) },
        avatar: mime ? { path, mime, base64: Buffer.from(bytes!).toString('base64'), ...(source && { source }) } : null };
    }
    // The section's first open task, as Obsidian reads it.
    case 'readSectionTask': return { text: /^(?:[-*+]|\d+[.)]) \[[ /]\] (.+)$/m.exec(section(note, input.heading).section)?.[1] ?? null };
    case 'savePersonAvatar': {
      const bytes = Buffer.from(input.base64, 'base64');
      const mime = imageMime(bytes);
      const changed = sha(note) !== input.expectedHash;
      const ids = { operationId: input.operationId, attachmentOperationId: input.attachmentOperationId };
      vault.personWrites.push({ method, path: input.path, expectedHash: input.expectedHash, photoSha: sha(bytes), sourceSha: input.source ? sha(input.source) : null,
        outcome: changed || !mime ? 'not_saved' : 'saved_locally_pending_sync' });
      if (!mime) return { ...ids, outcome: 'not_saved', reason: 'invalid_image' };
      if (changed) return { ...ids, outcome: 'not_saved', reason: 'changed' };
      const file = `avatar-${sha(bytes)}.${mime.slice(6)}`;
      const attachmentPath = input.path.replace(/[^/]*$/, file);
      vault.writes.push(method);
      vault.attachments.set(attachmentPath, bytes);
      const line = `![Avatar](<./${file}>)${input.source ? ' ' + input.source : ''}`;
      vault.notes.set(input.path, photoLine.test(note) ? note.replace(photoLine, line) : note.replace(/\n*$/, '\n\n' + line + '\n'));
      return { ...ids, attachmentPath, outcome: 'saved_locally_pending_sync' };
    }
    case 'savePersonBio': {
      const changed = sha(note) !== input.expectedHash;
      vault.personWrites.push({ method, path: input.path, expectedHash: input.expectedHash, bioSha: sha(input.bio),
        outcome: changed ? 'not_saved' : 'saved_locally_pending_sync' });
      if (changed) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
      vault.writes.push(method);
      vault.notes.set(input.path, section(note, 'Bio').put(input.bio));
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }
    // A save whose reply was lost is replayed with the same operation and expected version, as Obsidian does.
    case 'replayLocalMutation':
      if (input.type !== 'section') throw new Error(`Synthetic vault does not replay ${input.type}`);
    // falls through
    case 'writeNoteSection': {
      if (vault.refuseSections) return { operationId: input.operationId, outcome: 'not_saved', reason: 'invalid_section' };
      if (sha(note) !== input.expectedHash) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
      vault.writes.push(method);
      vault.notes.set(input.path, section(note, input.heading).put(input.text));
      vault.receipts.set(input.operationId, { outcome: 'saved_locally_pending_sync', hash: sha(vault.notes.get(input.path)!), previousHash: sha(note) });
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }
    case 'movePath': {
      if (sha(note) !== input.expectedHash || vault.notes.has(input.destination) || vault.refuseMoves)
        return { operationId: input.operationId, outcome: 'not_moved' };
      vault.writes.push(method);
      vault.notes.delete(input.path);
      vault.notes.set(input.destination, note);
      return { operationId: input.operationId, outcome: 'moved_locally_pending_sync' };
    }
    case 'writeProperties': {
      if (sha(note) !== input.expectedHash || vault.refuseProperties) return { operationId: input.operationId, outcome: 'not_saved' };
      vault.writes.push(method);
      vault.propertyWrites.push(input.path);
      // As the Obsidian plugin does: change only the named properties' lines, adding new ones last.
      const line = (key: string, value: unknown) => `${key}: ${JSON.stringify(value)}`;
      const [, front = null, rest = note] = /^---\n([\s\S]*?\n)?---\n([\s\S]*)$/.exec(note) ?? [];
      const lines = (front ?? '').split('\n').slice(0, -1).filter(row => !(input.remove ?? []).includes(row.split(':')[0]));
      for (const [key, value] of Object.entries(input.set ?? {})) {
        const at = lines.findIndex(row => row.split(':')[0] === key);
        if (at < 0) lines.push(line(key, value)); else lines[at] = line(key, value);
      }
      vault.notes.set(input.path, `---\n${lines.map(row => row + '\n').join('')}---\n${rest}`);
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }
    default: throw new Error(`Synthetic vault does not support ${method}`);
  }
}
