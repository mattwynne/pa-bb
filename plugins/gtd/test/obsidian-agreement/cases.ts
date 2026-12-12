import { noteOperationId } from '../../core/operation-id.ts';
import { errorView, sha, snapshot, vaultId, type Files, type Outcome, type Side } from './harness.ts';

/**
 * The cases GTD's behaviour depends on, for every call GTD makes to the Obsidian plugin (Plan 070 lists the callers).
 * Each case is a synthetic vault and the calls GTD makes on it, with any change made behind Obsidian's back between
 * them, as iCloud sync makes one. All content is synthetic.
 */

type Context = { hash(path: string): Promise<string>; op(name: string): string };
type Input = Record<string, unknown> | null;
export type Step =
  | { call: string; input: Input | ((context: Context) => Input | Promise<Input>) }
  /** Files written straight into the vault folder, behind Obsidian's back. */
  | { write: Files }
  | { remove: string[] };
export type Case = { id: string; files?: Files; folders?: string[]; steps: Step[] };

/** Calls the real plugin answers through Obsidian Desktop: compared only in the Desktop run (`npm run test:obsidian-desktop`). */
export function desktopRouted(step: Step) {
  if (!('call' in step)) return false;
  if (['vaultInventory', 'inventoryRevision', 'movePath'].includes(step.call)) return true;
  if (step.call !== 'writeProperties' || typeof step.input === 'function' || !step.input) return false;
  return Object.keys(step.input.set ?? {}).length + ((step.input.remove as unknown[] | undefined)?.length ?? 0) === 1;
}
/** A case's Desktop-routed steps decide at run time, from the built input, for property writes. */
const oneProperty = (input: Input) => !!input && Object.keys((input.set as object | undefined) ?? {}).length +
  ((input.remove as unknown[] | undefined)?.length ?? 0) === 1;

// ---- Synthetic notes ----
const id = 'project-0b6a3c1e-5d2f-4a8b-9c7d-1e2f3a4b5c6d';
const areaId = 'area-1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const project = (body = '## TODO\n\n- [ ] Call the plumber\n- [ ] Book a room\n', front = `id: ${id}\n`) =>
  `---\n${front}---\n\n${body}`;
const crlf = (text: string) => text.replace(/\n/g, '\r\n');
const P = 'Projects/Plan: Q3.md';
const A = 'Areas/Ops: Home.md';
const person = 'People/Alex Example.md';
const folders = ['Projects', 'Projects/Deferred', 'Projects/Someday', 'Projects/Done', 'Areas', 'People'];
// A 1×1 PNG.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const evidence = (path: string, extra: Record<string, unknown> = {}) => ({ call: 'noteEvidence', input: { vaultId, path, reportMissing: true, ...extra } });
const checked = (path: string) => evidence(path, { requireUnconflicted: true });
/** The TODO snapshot GTD's owner sync reads (owner-notes.ts). */
const todo = (path: string) => evidence(path, { requireUnconflicted: true, requiredSection: 'TODO', allowMissingSection: true });
/** The checked section read the projection makes for other sections (project-obsidian.ts). */
const sectionRead = (path: string, heading: string) => evidence(path, { requireUnconflicted: true, requiredSection: heading, allowMissingSection: true });
const todoWrite = (path: string, text: string, op = 'save', stale = false) => ({ call: 'writeNoteSection', input: async (c: Context) =>
  ({ vaultId, path, heading: 'TODO', text, operationId: c.op(op), expectedHash: stale ? sha('stale') : await c.hash(path) }) });
const sectionWrite = (path: string, heading: string, text: string) => ({ call: 'writeNoteSection', input: async (c: Context) =>
  ({ vaultId, path, heading, text, operationId: c.op('section'), expectedHash: await c.hash(path), preserveTodo: true }) });
const task = (path: string) => ({ call: 'readSectionTask', input: { vaultId, path, heading: 'TODO' } });
const read = (path: string, heading = 'TODO') => ({ call: 'readNoteSection', input: { vaultId, path, heading } });
const receipt = (path: string, op = 'save') => ({ call: 'noteSaveReceipt', input: (c: Context) => ({ vaultId, path, operationId: c.op(op) }) });
const properties = (path: string, set: Record<string, unknown>, remove: string[] = [], stale = false) => ({ call: 'writeProperties',
  input: async (c: Context) => ({ vaultId, path, operationId: c.op('properties'), expectedHash: stale ? sha('stale') : await c.hash(path),
    ...(Object.keys(set).length && { set }), ...(remove.length && { remove }) }) });
const create = (path: string, text: string) => ({ call: 'createNote', input: (c: Context) => ({ vaultId, path, text, operationId: c.op('create') }) });
const folder = (path: string, op = 'folder') => ({ call: 'createFolder', input: (c: Context) => ({ vaultId, path, operationId: c.op(op) }) });
const move = (path: string, destination: string, kind: 'note' | 'folder' = 'note', stale = false) => ({ call: 'movePath',
  input: async (c: Context) => ({ vaultId, path, destination, kind, operationId: c.op('move'),
    ...(kind === 'note' && { expectedHash: stale ? sha('stale') : await c.hash(path) }) }) });
const personRead = (path = person) => ({ call: 'readPerson', input: { vaultId, root: '', path } });
const inventory = (input: Record<string, unknown>) => ({ call: 'vaultInventory', input: { vaultId, root: '', ...input } });
const counter = { call: 'inventoryRevision', input: { vaultId, folders: ['Projects', 'Areas'] } };

export const cases: Case[] = [
  // ---- noteEvidence: a note's version and properties ----
  { id: 'evidence-exists', files: { [P]: project() }, steps: [evidence(P)] },
  { id: 'evidence-missing', steps: [evidence(P)] },
  { id: 'evidence-checked', files: { [P]: project() }, steps: [checked(P)] },
  { id: 'evidence-no-properties', files: { [P]: '## TODO\n\n- [ ] One\n' }, steps: [evidence(P)] },
  { id: 'evidence-empty-note', files: { [P]: '' }, steps: [evidence(P), todo(P)] },
  { id: 'evidence-yaml-properties', files: { [P]: project(undefined,
    `id: "${id}"\narea:\n  - "[[Areas/Ops: Home]]"\n  - '[[Areas/Garden]]'\ndefer-until: 2026-12-01\npriority: 2\nnote: plain words # a comment\n`) },
  steps: [evidence(P)] },
  { id: 'evidence-malformed-properties', files: { [P]: project(undefined, `id: ${id}\nbroken: [one\n`) }, steps: [evidence(P), todo(P)] },
  { id: 'evidence-colon-area-folder', files: { 'Areas/Ops: Home/Ops: Home.md': project() }, steps: [todo('Areas/Ops: Home/Ops: Home.md')] },
  { id: 'evidence-decomposed-name', files: { ['Projects/Café.md'.normalize('NFD')]: project() }, steps: [evidence('Projects/Café.md'), todo('Projects/Café.md')] },

  // ---- Sync conflicts, in both shapes iCloud leaves ----
  { id: 'conflict-copy-beside-note', files: { [P]: project(), [`${P}.icloud-conflict1`]: project('## TODO\n\n- [ ] Elsewhere\n') },
    steps: [evidence(P), checked(P), todo(P), read(P), task(P)] },
  { id: 'conflict-note-moved-aside', files: { [`${P}.icloud-conflict1`]: project(), [`${P}.icloud-conflict2`]: project('## TODO\n') },
    steps: [evidence(P), checked(P), todo(P), read(P)] },
  { id: 'conflict-create-at-moved-aside-name', files: { [`${A}.icloud-conflict1`]: '## TODO\n' }, steps: [create(A, '## TODO\n')] },
  { id: 'conflict-write-beside-copy', files: { [P]: project(), [`${P}.icloud-conflict1`]: project('## TODO\n') },
    steps: [todoWrite(P, '- [ ] Written')] },

  // ---- The TODO section GTD reads (owner-notes.ts) ----
  { id: 'todo-plain', files: { [P]: project() }, steps: [todo(P)] },
  { id: 'todo-windows-line-endings', files: { [P]: crlf(project()) }, steps: [todo(P), read(P)] },
  { id: 'todo-missing-heading', files: { [P]: project('## Notes\n\nSome words.\n') }, steps: [todo(P), read(P)] },
  { id: 'todo-heading-at-end', files: { [P]: project('## Notes\n\nWords.\n\n## TODO') }, steps: [todo(P)] },
  { id: 'todo-no-final-newline', files: { [P]: project('## TODO\n\n- [ ] Last') }, steps: [todo(P)] },
  { id: 'todo-blank-section', files: { [P]: project('## TODO\n\n\n## Notes\n') }, steps: [todo(P)] },
  { id: 'todo-duplicate-heading', files: { [P]: project('## TODO\n\n- [ ] One\n\n## TODO\n\n- [ ] Two\n') }, steps: [todo(P), read(P)] },
  { id: 'todo-level-three', files: { [P]: project('## Notes\n\n### TODO\n\n- [ ] Deep\n') }, steps: [todo(P), read(P)] },
  { id: 'todo-level-one', files: { [P]: project('# TODO\n\n- [ ] Top\n') }, steps: [todo(P)] },
  { id: 'todo-heading-in-code-fence', files: { [P]: project('## Notes\n\n```\n## TODO\n- [ ] Code\n```\n') }, steps: [todo(P), read(P)] },
  { id: 'todo-heading-case-and-space', files: { [P]: project('## todo \n\n- [ ] Lower\n') }, steps: [todo(P), read(P)] },
  { id: 'todo-ends-at-next-heading', files: { [P]: project('## TODO\n\n- [ ] One\n\n### Sub\n\n- [ ] Two\n\n## Notes\n\nAfter.\n') },
    steps: [todo(P), read(P)] },
  { id: 'todo-ends-at-level-one', files: { [P]: project('## TODO\n\n- [ ] One\n\n# Next\n\nAfter.\n') }, steps: [todo(P)] },
  { id: 'todo-fence-inside-section', files: { [P]: project('## TODO\n\n- [ ] One\n\n```\n## Not a heading\n```\n\n- [ ] Two\n') },
    steps: [todo(P), read(P)] },

  // ---- Other sections the projection reads (project-obsidian.ts) ----
  { id: 'section-read-relationships', files: { [A]: '---\nid: ' + areaId + '\n---\n\n## Relationships\n\n- [[People/Alex Example]]\n\n## TODO\n' },
    steps: [sectionRead(A, 'Relationships'), read(A, 'Relationships')] },
  { id: 'section-read-missing', files: { [A]: '## TODO\n' }, steps: [sectionRead(A, 'Standard'), read(A, 'Standard')] },
  { id: 'section-read-missing-note', steps: [read(A, 'Standard')] },

  // ---- The first open task (readSectionTask) ----
  { id: 'task-first-open', files: { [P]: project('## TODO\n\n- [x] Done\n- [/] Going\n- [ ] Next\n') }, steps: [task(P)] },
  { id: 'task-markers', files: { [P]: project('## TODO\n\n- [-] Cancelled\n- [>] Forwarded\n* [ ] Star\n') }, steps: [task(P)] },
  { id: 'task-numbered', files: { [P]: project('## TODO\n\n1. [ ] Numbered\n') }, steps: [task(P)] },
  { id: 'task-nested', files: { [P]: project('## TODO\n\n- Notes\n  - [ ] Nested\n- [ ] Top\n') }, steps: [task(P)] },
  { id: 'task-empty-text', files: { [P]: project('## TODO\n\n- [ ] \n- [ ] Real\n') }, steps: [task(P)] },
  { id: 'task-in-code-fence', files: { [P]: project('## TODO\n\n```\n- [ ] Code\n```\n- [ ] Real\n') }, steps: [task(P)] },
  { id: 'task-no-section', files: { [P]: project('## Notes\n') }, steps: [task(P)] },
  { id: 'task-missing-note', steps: [task(P)] },
  { id: 'task-windows-line-endings', files: { [P]: crlf(project()) }, steps: [task(P)] },

  // ---- GTD's TODO save and its receipt (todo-delivery.ts) ----
  { id: 'write-todo', files: { [P]: project() }, steps: [todoWrite(P, '- [ ] Call the plumber\n- [x] Book a room'), receipt(P), todo(P)] },
  { id: 'write-todo-windows-line-endings', files: { [P]: crlf(project()) }, steps: [todoWrite(P, '- [ ] Changed\n- [ ] Added'), todo(P)] },
  { id: 'write-todo-no-heading', files: { [P]: project('## Notes\n\nWords.\n') }, steps: [todoWrite(P, '- [ ] First'), todo(P)] },
  { id: 'write-todo-heading-at-end', files: { [P]: project('## Notes\n\nWords.\n\n## TODO') }, steps: [todoWrite(P, '- [ ] First'), todo(P)] },
  { id: 'write-todo-no-final-newline', files: { [P]: project('## TODO\n\n- [ ] Last') }, steps: [todoWrite(P, '- [ ] Last\n- [ ] More'), todo(P)] },
  { id: 'write-todo-no-heading-no-final-newline', files: { [P]: project('Words.') }, steps: [todoWrite(P, '- [ ] First'), todo(P)] },
  { id: 'write-todo-empty', files: { [P]: project() }, steps: [todoWrite(P, ''), todo(P)] },
  { id: 'write-todo-stale', files: { [P]: project() }, steps: [todoWrite(P, '- [ ] Never', 'save', true), receipt(P)] },
  { id: 'write-todo-missing-note', steps: [{ call: 'writeNoteSection', input: (c: Context) =>
    ({ vaultId, path: P, heading: 'TODO', text: '- [ ] Lost', operationId: c.op('save'), expectedHash: sha(project()) }) }] },
  { id: 'write-todo-draft-with-heading', files: { [P]: project() }, steps: [todoWrite(P, '- [ ] One\n\n## Escapes'), todo(P)] },
  { id: 'write-todo-after-edit-behind-obsidian', files: { [P]: project() },
    steps: [{ write: { [P]: project('## TODO\n\n- [ ] Edited on the phone\n') } }, todo(P), todoWrite(P, '- [ ] GTD'), todo(P)] },
  { id: 'receipt-unknown-operation', files: { [P]: project() }, steps: [receipt(P, 'never')] },

  // ---- A replayed TODO save (todo-delivery.ts) ----
  { id: 'replay-after-save', files: { [P]: project() }, steps: [todoWrite(P, '- [ ] Saved'),
    { call: 'replayLocalMutation', input: async (c: Context) => ({ type: 'section', vaultId, path: P, heading: 'TODO', text: '- [ ] Saved',
      operationId: c.op('save'), expectedHash: sha(project()) }) }, receipt(P)] },
  { id: 'replay-never-applied', files: { [P]: project() }, steps: [
    { call: 'replayLocalMutation', input: async (c: Context) => ({ type: 'section', vaultId, path: P, heading: 'TODO', text: '- [ ] Replayed',
      operationId: c.op('lost'), expectedHash: await c.hash(P) }) }, receipt(P, 'lost'), todo(P)] },
  { id: 'replay-stale', files: { [P]: project() }, steps: [
    { call: 'replayLocalMutation', input: (c: Context) => ({ type: 'section', vaultId, path: P, heading: 'TODO', text: '- [ ] Replayed',
      operationId: c.op('lost'), expectedHash: sha('stale') }) }, receipt(P, 'lost')] },

  // ---- Other sections GTD writes, keeping TODO (project-obsidian.ts) ----
  { id: 'write-section-before-todo', files: { [A]: '## Relationships\n\n- Old\n\n## TODO\n\n- [ ] Keep\n' },
    steps: [sectionWrite(A, 'Relationships', '- [[People/Alex Example]]'), sectionRead(A, 'Relationships'), todo(A)] },
  { id: 'write-section-append-after-todo-at-end', files: { [A]: '## TODO\n\n- [ ] Keep' },
    steps: [sectionWrite(A, 'Standard', 'Kept tidy.'), sectionRead(A, 'Standard'), todo(A)] },
  { id: 'write-section-windows-line-endings', files: { [A]: crlf('## TODO\n\n- [ ] Keep\n\n## Standard\n\nOld.\n') },
    steps: [sectionWrite(A, 'Standard', 'New.\nSecond line.'), sectionRead(A, 'Standard')] },
  { id: 'write-section-draft-with-todo', files: { [A]: '## Standard\n\nOld.\n\n## TODO\n\n- [ ] Keep\n' },
    steps: [sectionWrite(A, 'Standard', 'New.\n\n## TODO\n\n- [ ] Smuggled')] },

  // ---- Notes and folders GTD creates (project-obsidian.ts) ----
  { id: 'create-note', folders, steps: [create(A, `---\nid: ${areaId}\n---\n\n## TODO\n`), evidence(A)] },
  { id: 'create-note-exists', files: { [A]: '## TODO\n' }, steps: [create(A, '## Other\n')] },
  { id: 'create-note-missing-folder', steps: [create('Areas/New: Place/New: Place.md', '## TODO\n')] },
  { id: 'create-folder', folders, steps: [folder('Areas/Ops: Home')] },
  { id: 'create-folder-twice', folders, steps: [folder('Areas/Garden', 'first'), folder('Areas/Garden', 'second')] },
  { id: 'create-folder-missing-parent', steps: [folder('Areas/Garden/Beds')] },
  { id: 'create-folder-other-case', folders: [...folders, 'Areas/garden'], steps: [folder('Areas/Garden')] },
  { id: 'create-folder-over-note', files: { 'Areas/Garden': 'not a folder' }, steps: [folder('Areas/Garden')] },

  // ---- Properties GTD writes (project-obsidian.ts); one-property writes go through Desktop ----
  { id: 'properties-two', files: { [P]: project() }, steps: [properties(P, { area: `[[${A.slice(0, -3)}]]`, 'defer-until': '2026-12-01' }), evidence(P)] },
  { id: 'properties-none-before', files: { [P]: '## TODO\n\n- [ ] One\n' }, steps: [properties(P, { id, area: '[[Areas/Garden]]' }), evidence(P), todo(P)] },
  { id: 'properties-set-and-remove', files: { [P]: project(undefined, `id: ${id}\narea: "[[Areas/Garden]]"\n`) },
    steps: [properties(P, { 'defer-until': '2027-01-04' }, ['area']), evidence(P)] },
  { id: 'properties-malformed', files: { [P]: project(undefined, `id: ${id}\nbroken: [one\n`) }, steps: [properties(P, { id, area: '[[A]]' })] },
  { id: 'properties-stale', files: { [P]: project() }, steps: [properties(P, { id, area: '[[A]]' }, [], true)] },
  { id: 'properties-windows-line-endings', files: { [P]: crlf(project()) }, steps: [properties(P, { area: '[[Areas/Garden]]', 'defer-until': '2026-12-01' }), todo(P)] },
  { id: 'properties-one', files: { [P]: project() }, steps: [properties(P, { area: '[[Areas/Garden]]' }), evidence(P)] },

  // ---- Moves (project-obsidian.ts), through Desktop ----
  { id: 'move-note', files: { [P]: project() }, folders, steps: [move(P, 'Projects/Done/Plan: Q3.md'), evidence('Projects/Done/Plan: Q3.md')] },
  { id: 'move-note-destination-exists', files: { [P]: project(), 'Projects/Done/Plan: Q3.md': '## TODO\n' }, folders, steps: [move(P, 'Projects/Done/Plan: Q3.md')] },
  { id: 'move-note-stale', files: { [P]: project() }, folders, steps: [move(P, 'Projects/Done/Plan: Q3.md', 'note', true)] },
  { id: 'move-folder', files: { 'Areas/Ops: Home/Ops: Home.md': '## TODO\n' }, folders, steps: [move('Areas/Ops: Home', 'Areas/Home', 'folder')] },
  { id: 'move-folder-destination-exists', files: { 'Areas/Ops: Home/Ops: Home.md': '## TODO\n' }, folders: [...folders, 'Areas/Home'],
    steps: [move('Areas/Ops: Home', 'Areas/Home', 'folder')] },

  // ---- Listings (obsidian.ts, owner-inventory.ts, project-obsidian.ts), through Desktop ----
  { id: 'inventory-nested', folders, files: { [P]: project(), 'Projects/Plan: Q3/Supporting.md': '---\nid: x\n---\n',
    'Projects/Own folder/Deep/Deeper.md': '---\nid: deep\n---\n', [A]: `---\nid: ${areaId}\n---\n`, 'Areas/Garden/Beds.md': '---\narea: x\n---\n',
    'Projects/notes.txt': 'not a note', 'Projects/.hidden/Hidden.md': '---\nid: hidden\n---\n',
    [`${person}`]: '---\nid: person-1\ncontact_id: 42\n---\n', 'Projects/Broken.md': '---\nid: [x\n---\n' },
  steps: [inventory({ metadataFolders: ['Projects', 'Areas'], metadataDepth: 2, fields: ['area'] }),
    inventory({ folders: ['Projects'], metadataFolders: ['Projects'], metadataDepth: 2, fields: ['id', 'area', 'defer-until'] }),
    inventory({ folders: ['Areas'], metadataFolders: ['Areas'], metadataDepth: 16, fields: ['id'] }),
    inventory({ folders: ['People'], metadataFolders: ['People'], metadataDepth: 1, fields: ['id', 'contact_id'] }),
    inventory({ folders: [], fields: [] })] },
  { id: 'inventory-conflicts', folders, files: { [P]: project(), [`${P}.icloud-conflict1`]: project(), [`${A}.icloud-conflict1`]: '## TODO\n' },
    steps: [inventory({ folders: ['Projects', 'Areas'], metadataFolders: ['Projects', 'Areas'], metadataDepth: 2, fields: ['id'] })] },

  // ---- The folder counter (todo-minute.ts), through Desktop ----
  { id: 'counter-edit-behind-obsidian', folders, files: { [P]: project(), 'Elsewhere/Other.md': 'x' },
    steps: [counter, counter, { write: { [P]: project('## TODO\n\n- [ ] Edited on the phone\n') } }, counter, counter,
      { write: { 'Elsewhere/Other.md': 'changed' } }, counter, { write: { 'Areas/New.md': '## TODO\n' } }, counter,
      { remove: ['Areas/New.md'] }, counter] },

  // ---- Ownership (vault-access.ts, owner-inventory.ts) ----
  { id: 'ownership-scope', steps: [{ call: 'gtdOwnershipScope', input: { vaultId, root: '' } }] },
  { id: 'ownership-scope-root-without-vault', folders: ['Life: Notes'], steps: [{ call: 'gtdOwnershipScope', input: { vaultId, root: 'Life: Notes' } }] },
  { id: 'ownership-scope-nested-vault', folders: ['Life: Notes/.obsidian'], steps: [{ call: 'gtdOwnershipScope', input: { vaultId, root: 'Life: Notes' } }] },
  { id: 'ownership-evidence', files: { [P]: project() }, steps: [{ call: 'gtdOwnershipEvidence', input: { vaultId, root: '', path: P } },
    { call: 'gtdOwnershipEvidence', input: { vaultId, root: '', path: A, requireAreaIdentityExclusions: true } }] },
  { id: 'vault-locations', folders: ['Life: Notes/.obsidian'], steps: [{ call: 'vaultLocations', input: null }] },

  // ---- People notes (obsidian.ts, person-notes.ts) ----
  { id: 'person-read', files: { [person]: '---\nname: Alex Example\norganization: Example Works\nemail: alex@example.com\ncontact_id: 7\n---\n\n## Bio\n\nGrows tomatoes.\n' },
    steps: [personRead()] },
  { id: 'person-read-missing', steps: [personRead()] },
  { id: 'person-read-outside-people', files: { [P]: project() }, steps: [personRead(P)] },
  { id: 'person-save-bio', files: { [person]: '---\nname: Alex Example\n---\n' }, steps: [{ call: 'savePersonBio', input: async (c: Context) =>
    ({ vaultId, root: '', path: person, expectedHash: await c.hash(person), operationId: c.op('bio'), bio: 'Keeps bees.' }) }, personRead()] },
  { id: 'person-save-bio-stale', files: { [person]: '---\nname: Alex Example\n---\n' }, steps: [{ call: 'savePersonBio', input: (c: Context) =>
    ({ vaultId, root: '', path: person, expectedHash: sha('stale'), operationId: c.op('bio'), bio: 'Keeps bees.' }) }] },
  { id: 'person-save-avatar', files: { [person]: '---\nname: Alex Example\n---\n\n## Bio\n\nGrows tomatoes.\n' }, steps: [
    { call: 'savePersonAvatar', input: async (c: Context) => ({ vaultId, root: '', path: person, expectedHash: await c.hash(person),
      operationId: c.op('avatar'), attachmentOperationId: c.op('attachment'), base64: png.toString('base64'), source: 'https://example.com/alex' }) },
    personRead()] },
  { id: 'person-save-avatar-not-an-image', files: { [person]: '---\nname: Alex Example\n---\n' }, steps: [
    { call: 'savePersonAvatar', input: async (c: Context) => ({ vaultId, root: '', path: person, expectedHash: await c.hash(person),
      operationId: c.op('avatar'), attachmentOperationId: c.op('attachment'), base64: Buffer.from('not an image at all').toString('base64') }) }] },
];

// ---- Running a case, and GTD's view of each answer ----

/** The parts of an answer GTD reads, by method; a refusal as GTD tells refusals apart. */
function view(method: string, input: any, outcome: Outcome, last: { counter?: string | null }) {
  if ('error' in outcome) return errorView(outcome.error);
  const value = outcome.value as any;
  if (value === null || typeof value !== 'object') {
    if (method === 'inventoryRevision') return counterView(value, last);
    return value;
  }
  const pick = (keys: string[]) => Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
  const echoed = { operationIdEchoed: value.operationId === input?.operationId };
  switch (method) {
    case 'noteEvidence': return pick(['hash', 'properties', 'receipt', 'section', 'sectionMissing', 'sectionNewline']);
    case 'readNoteSection': return pick(['hash', 'text']);
    case 'readSectionTask': return pick(['text']);
    case 'noteSaveReceipt': return pick(['outcome', 'hash', 'previousHash']);
    case 'savePersonAvatar': return { ...echoed, attachmentOperationIdEchoed: value.attachmentOperationId === input.attachmentOperationId,
      ...pick(['outcome', 'reason']) };
    case 'writeNoteSection': case 'replayLocalMutation': case 'createNote': case 'createFolder': case 'movePath': case 'writeProperties':
    case 'savePersonBio': return { ...echoed, ...pick(['outcome', 'reason']) };
    case 'gtdOwnershipScope': return { state: value.state, fingerprint: /^[0-9a-f]{64}$/.test(value.fingerprint ?? '') };
    case 'gtdOwnershipEvidence': return { ...pick(['pending', 'areaIdentityExclusions']), fingerprint: /^[0-9a-f]{64}$/.test(value.fingerprint ?? '') };
    case 'vaultLocations': return { vaults: value.vaults.map((v: any) => ({ id: v.id, root: v.root, name: v.name })), incomplete: value.incomplete };
    case 'vaultInventory': return { source: value.source, incomplete: value.incomplete, folders: [...value.folders].sort(),
      notes: [...value.notes].sort((a: any, b: any) => a.path < b.path ? -1 : 1).map((n: any) => ({ path: n.path, properties: n.properties, malformed: n.malformed })) };
    case 'readPerson': return { ...pick(['hash', 'properties', 'references', 'avatarUnavailable']),
      avatar: value.avatar && { mime: value.avatar.mime, bytes: sha(Buffer.from(value.avatar.base64, 'base64')), source: value.avatar.source ?? null,
        besideNote: value.avatar.path?.startsWith(input.path.replace(/[^/]*$/, '')) } };
    default: return value;
  }
}
/** GTD compares counters only with the one before: whether one answered, and whether it moved. */
function counterView(value: string | null, last: { counter?: string | null }) {
  const previous = last.counter;
  last.counter = value;
  if (value === null) return { counter: 'none' };
  if (!/^[a-f0-9-]{36}:\d{1,16}$/.test(value)) return { counter: 'malformed' };
  return { counter: previous === undefined || previous === null ? 'answered' : previous === value ? 'unchanged' : 'moved' };
}

export type Result = { steps: unknown[]; disk: Awaited<ReturnType<typeof snapshot>> };
export async function runCase(side: Side, c: Case, ops: Map<string, string>, settle = 0): Promise<Result> {
  await side.reset(c.files ?? {}, c.folders ?? []);
  const context: Context = {
    hash: async path => sha(await import('node:fs/promises').then(fs => fs.readFile(`${side.directory}/${path}`))),
    op: name => { if (!ops.has(name)) ops.set(name, noteOperationId()); return ops.get(name)!; },
  };
  const last: { counter?: string | null } = {};
  const steps: unknown[] = [];
  for (const step of c.steps) {
    if ('write' in step) {
      const fs = await import('node:fs/promises');
      for (const [path, content] of Object.entries(step.write)) {
        await fs.mkdir(`${side.directory}/${path}`.replace(/\/[^/]*$/, ''), { recursive: true });
        await fs.writeFile(`${side.directory}/${path}`, content);
      }
      // A change behind Obsidian's back is one Desktop's watcher sees a moment later, not at once.
      await new Promise(resolve => setTimeout(resolve, settle));
      continue;
    }
    if ('remove' in step) {
      const fs = await import('node:fs/promises');
      for (const path of step.remove) await fs.rm(`${side.directory}/${path}`, { recursive: true, force: true });
      await new Promise(resolve => setTimeout(resolve, settle));
      continue;
    }
    const input = typeof step.input === 'function' ? await step.input(context) : step.input;
    steps.push({ [step.call]: view(step.call, input, await side.call(step.call, input), last) });
  }
  return { steps, disk: await snapshot(side.directory) };
}
/** Whether a case needs Desktop on the real side: any Desktop-routed call, judged from its built input. */
export async function needsDesktop(c: Case) {
  for (const step of c.steps) {
    if (!('call' in step)) continue;
    if (desktopRouted(step)) return true;
    if (step.call === 'writeProperties' && typeof step.input === 'function') {
      const input = await step.input({ hash: async () => sha(''), op: () => noteOperationId() });
      if (oneProperty(input)) return true;
    }
  }
  return false;
}
