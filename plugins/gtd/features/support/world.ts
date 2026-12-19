import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import Database from 'better-sqlite3';
import { After, setWorldConstructor, World, type IWorldOptions } from '@cucumber/cucumber';
import { standInLimitsMet } from './installation.ts';
import { actionApplication } from '../../application/actions.ts';
import { projectCommands, type ProjectActions, type ProjectCommands, type ProjectOutcome, type ProjectState,
  type ProjectStore } from '../../application/projects.ts';
import { areaCommands, areaStandards, type AreaCommands, type AreaStandards, type AreaState, type AreaStore, type StandardSource } from '../../application/areas.ts';
import { standardRules } from '../../core/standard-section.ts';
import { memoryActionStore } from '../../adapters/action-memory.ts';
import { memoryAreaStore } from '../../adapters/area-memory.ts';
import { sqliteAreaStore, type SqliteAreas } from '../../adapters/area-sqlite.ts';
import { sqliteProductionActionStore } from '../../adapters/action-sqlite.ts';
import { memoryProjectStore } from '../../adapters/project-memory.ts';
import { areaStandardSource, conversationSource, obsidianProjection, projectionPass, ProjectionHold, type ProjectVault } from '../../adapters/project-obsidian.ts';
import { sqliteProjectStore, type SqliteProjects } from '../../adapters/project-sqlite.ts';
import { projectRules } from '../../core/project-rules.ts';
import { peopleCommands, peopleProfiles, type PeopleCommands, type PeopleProfiles, type PeopleStore } from '../../application/people.ts';
import { FakePeopleSource } from './people-source.ts';
import { memoryPeopleStore } from '../../adapters/people-memory.ts';
import { sqlitePeopleStore, type SqlitePeople } from '../../adapters/people-sqlite.ts';
import { isPersonNotePath } from '../../core/relationships.ts';
import { personEntry } from '../../adapters/obsidian.ts';
import { pathKey } from '../../core/path-key.ts';
import { projectConversations, type ProjectConversations } from '../../application/correspondence.ts';
import { memoryConversationStore } from '../../adapters/conversation-memory.ts';
import { sqliteConversationStore, type SqliteConversations } from '../../adapters/conversation-sqlite.ts';
import { correspondenceOperations } from '../../application/correspondence-operations.ts';
import { conversationId } from '../../core/correspondence-tools.ts';
import type { MailStatus } from '../../core/correspondence.ts';

// Each scenario's databases are thrown away with it, so they are kept in memory where the system has room for them there.
// On a disk, each waits for it a dozen times from opening to closing, and when the disk is busy the waits can outlast a
// step's time limit. The SDK's fake host keeps its database in the temporary directory.
const memory = '/dev/shm';
if (existsSync(memory)) {
  const directory = process.env.TMPDIR = mkdtempSync(join(memory, 'gtd-specs-'));
  process.on('exit', () => rmSync(directory, { recursive: true, force: true }));
}

export const layout = { source: 'vault', root: '', projectsFolder: 'Projects', areasFolder: 'Areas' };
export const areaId = (title: string) => `Areas/${title}.md`;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

type Entry = { properties: Record<string, unknown>; body: string } | { file: string };
/** A note body's `## <heading>` section, as the Obsidian plugin reads and writes it. */
export function bodySection(body: string, heading: string) {
  const match = new RegExp(`^## ${heading}[ \\t]*$`, 'mi').exec(body);
  const start = match ? match.index + match[0].length + 1 : body.length;
  const end = match ? start + (/^#{1,2} /m.exec(body.slice(start))?.index ?? body.length - start) : body.length;
  const trim = (text: string) => text.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');
  return {
    text: match ? trim(body.slice(start, end)) : '',
    put: (draft: string) => match ? body.slice(0, start) + '\n' + (trim(draft) ? trim(draft) + '\n\n' : '') + body.slice(end)
      : body + (body && !body.endsWith('\n') ? '\n' : '') + `\n## ${heading}\n\n` + trim(draft) + '\n',
  };
}

/** A synthetic vault behind the projection's boundary. Notes are Markdown files with frontmatter properties. */
export class FakeVault implements ProjectVault {
  entries = new Map<string, Entry>();
  folders = new Set(['Projects', 'Projects/Active', 'Projects/Deferred', 'Projects/Someday', 'Projects/Done', 'Areas']);
  connected = true;
  refuseMoves = false;
  /** Notes Obsidian refuses to read, or to create, because they have an unresolved sync conflict. */
  conflicted = new Set<string>();
  /** The section writer refuses every section save, as Obsidian does a section it cannot store exactly. */
  refuseSections = false;
  /** The section writer saves this many more sections, then fails once, as when Obsidian goes away mid-pass. */
  failAfter?: number;
  /** `false` when the vault cannot be listed completely. */
  listed = true;
  writes = 0;
  /** Each note created, by path. */
  created: string[] = [];
  /** Obsidian saves this many more new notes without confirming them, as when its reply is lost. */
  unconfirmedCreates = 0;

  async note(path: string) {
    this.reachable();
    if (this.conflicted.has(path)) throw new ProjectionHold('conflict');
    const entry = this.entries.get(path);
    return entry && 'properties' in entry ? { hash: digest(entry), properties: structuredClone(entry.properties) } : null;
  }
  async inventory(folders: string[]) {
    this.reachable();
    const under = (path: string) => folders.some(folder => path === folder || path.startsWith(folder + '/'));
    return {
      notes: [...this.entries].filter(([path, entry]) => 'properties' in entry && under(path))
        .map(([path, entry]) => ({ path, properties: structuredClone((entry as { properties: Record<string, unknown> }).properties) })),
      folders: [...this.folders].filter(under),
    };
  }
  async move(path: string, destination: string, kind: 'note' | 'folder', expectedHash: string | undefined) {
    this.reachable();
    if (this.refuseMoves) throw new ProjectionHold('move_refused');
    this.writes++;
    if (kind === 'note') {
      const entry = this.entries.get(path);
      if (!entry || digest(entry) !== expectedHash || this.entries.has(destination)) throw new ProjectionHold('move_refused');
      this.entries.delete(path);
      this.entries.set(destination, entry);
      return;
    }
    this.moveFolder(path, destination);
  }
  async create(path: string, text: string) {
    this.reachable();
    if (this.conflicted.has(path)) throw new ProjectionHold('conflict');
    if (this.entries.has(path) || !this.folders.has(posix.dirname(path))) throw new ProjectionHold('create_refused');
    this.writes++;
    const [, front = '', body = ''] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
    const properties = Object.fromEntries(front.split('\n').filter(Boolean).map(line => {
      const [key, ...rest] = line.split(': ');
      const value = rest.join(': ');
      try { return [key, JSON.parse(value)]; } catch { return [key, value]; }
    }));
    this.entries.set(path, { properties, body });
    this.created.push(path);
    if (this.unconfirmedCreates > 0 && this.unconfirmedCreates--) throw new ProjectionHold('uncertain');
  }
  /** Each folder made, by path. */
  madeFolders: string[] = [];
  /** Obsidian answers as a build from before folders could be made. */
  lacksFolderCreate = false;
  async createFolder(path: string) {
    this.reachable();
    if (this.lacksFolderCreate) throw new ProjectionHold('folder_unsupported');
    const key = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
    if (!this.folders.has(posix.dirname(path))) throw new ProjectionHold('folder_refused');
    const same = [...this.folders, ...this.entries.keys()].find(entry => key(entry) === key(path));
    if (same) {
      if (same === path && this.folders.has(same)) return 'exists' as const;
      throw new ProjectionHold('folder_occupied');
    }
    this.writes++;
    this.folders.add(path);
    this.madeFolders.push(path);
    return 'created' as const;
  }
  async setProperties(path: string, expectedHash: string, set: Record<string, unknown>, remove: string[]) {
    this.reachable();
    const entry = this.entries.get(path);
    if (!entry || !('properties' in entry) || digest(entry) !== expectedHash) throw new ProjectionHold('save_refused');
    this.writes++;
    const properties = { ...entry.properties, ...structuredClone(set) };
    for (const key of remove) delete properties[key];
    this.entries.set(path, { ...entry, properties });
  }
  async section(path: string, heading: string) {
    this.reachable();
    const entry = this.entries.get(path);
    if (!entry || !('properties' in entry)) return null;
    return { hash: digest(entry), text: bodySection(entry.body, heading).text };
  }
  async checkedSection(path: string, heading: string) {
    this.reachable();
    if (this.conflicted.has(path)) throw new ProjectionHold('conflict');
    const entry = this.entries.get(path);
    if (!entry || !('properties' in entry)) return null;
    // Obsidian refuses to read a section exactly when the note has two headings with its name.
    if ((entry.body.match(new RegExp(`^#+ ${heading}[ \\t]*$`, 'gmi')) ?? []).length > 1) throw new ProjectionHold('section_unreadable');
    // Nor one over 16,000 characters.
    const { text } = bodySection(entry.body, heading);
    if (text.length > 16000) throw new ProjectionHold('section_unreadable');
    return { hash: digest(entry), text };
  }
  async writeSection(path: string, heading: string, text: string, expectedHash: string) {
    this.reachable();
    if (this.refuseSections || text.length > 16000) throw new ProjectionHold('section_refused');
    if (this.failAfter !== undefined && this.failAfter-- === 0) { this.failAfter = undefined; throw new ProjectionHold('unavailable'); }
    const entry = this.entries.get(path);
    if (!entry || !('properties' in entry) || digest(entry) !== expectedHash) throw new ProjectionHold('save_refused');
    this.writes++;
    this.entries.set(path, { ...entry, body: bodySection(entry.body, heading).put(text) });
  }
  /** A folder move by someone else, or by the projection. */
  moveFolder(path: string, destination: string) {
    if (!this.folders.delete(path)) throw new ProjectionHold('move_refused');
    this.folders.add(destination);
    for (const [entry, value] of [...this.entries]) if (entry.startsWith(path + '/')) {
      this.entries.delete(entry);
      this.entries.set(destination + entry.slice(path.length), value);
    }
  }
  snapshot() { return JSON.stringify([[...this.entries].sort(), [...this.folders].sort()]); }
  private reachable() { if (!this.connected) throw new Error('Obsidian is not connected'); }
}

export class GtdWorld extends World {
  directory = mkdtempSync(join(tmpdir(), 'gtd-spec-'));
  storeKind: 'memory' | 'sqlite';
  db?: Database.Database;
  catalog?: SqliteProjects;
  memory?: ReturnType<typeof memoryProjectStore>;
  store!: ProjectStore;
  actions!: ReturnType<typeof actionApplication>;
  projects!: ProjectCommands;
  memoryActions = memoryActionStore();
  areaCatalog?: SqliteAreas;
  memoryAreas?: ReturnType<typeof memoryAreaStore>;
  areaStore!: AreaStore;
  areas!: AreaCommands;
  threads = new Map<string, string>();
  ids = new Map<string, string>();
  outcome?: ProjectOutcome;
  firstOutcome?: ProjectOutcome;
  vault?: FakeVault;
  vaultBefore?: string;
  peopleCatalog?: SqlitePeople;
  memoryPeople?: ReturnType<typeof memoryPeopleStore>;
  peopleStore!: PeopleStore;
  people!: PeopleCommands;
  /** Notes directly in the vault's People folder. */
  peopleNotes = new Set<string>();
  profiles!: PeopleProfiles;
  standards!: AreaStandards;
  private memoryStandardsImported = false;
  /** The People source the profile copies come from. */
  peopleSource = new FakePeopleSource();
  private memoryFilled = false;
  conversationCatalog?: SqliteConversations;
  memoryConversations?: ReturnType<typeof memoryConversationStore>;
  conversations!: ProjectConversations;
  /** The saved conversations as the panel and the agent change them, with mail looked up in `mailbox`. */
  mail!: ReturnType<typeof correspondenceOperations>;
  /** The mail status the mail plugins report for each conversation URL; the rest have no unread mail. */
  mailbox = new Map<string, MailStatus>();
  /** GTD's clock: noon in Vancouver on 9 December 2026. */
  now = Date.UTC(2026, 11, 9, 19);

  constructor(options: IWorldOptions) {
    super(options);
    this.storeKind = options.parameters?.store === 'memory' ? 'memory' : 'sqlite';
  }

  get file() { return join(this.directory, 'gtd.db'); }
  /** Open GTD over its stores, as a start or restart does. */
  open(kind = this.storeKind) {
    this.db?.close();
    this.db = undefined;
    this.catalog = undefined;
    if (kind === 'memory') {
      this.memory ??= memoryProjectStore();
      this.store = this.memory.store;
      this.actions = actionApplication(this.memoryActions, randomUUID);
    } else {
      this.db = new Database(this.file);
      this.catalog = sqliteProjectStore(this.db as never);
      this.store = this.catalog.store;
      this.actions = actionApplication(sqliteProductionActionStore(this.db), randomUUID);
    }
    const owner = (id: string) => ({ kind: 'project' as const, id });
    const port: ProjectActions = {
      create: id => { this.actions.commands.execute({ kind: 'reconcile', requestId: `seed:${id}`, owner: owner(id), actions: [] }); },
      take: (projectId, actionId, requestId) => {
        const action = this.actions.queries.list(owner(projectId)).find(row => row.id === actionId && row.status !== 'done');
        if (!action) return;
        const result = this.actions.commands.execute({ kind: 'delete', owner: owner(projectId), actionId, requestId: 'take:' + requestId });
        return result.status === 'committed' ? action.title : undefined;
      },
    };
    this.projects = projectCommands(this.store, port, projectRules, () => 'project-' + randomUUID());
    if (kind === 'memory') {
      this.memoryAreas ??= memoryAreaStore();
      this.areaStore = this.memoryAreas.store;
    } else {
      this.areaCatalog = sqliteAreaStore(this.db as never);
      this.areaStore = this.areaCatalog.store;
    }
    this.areas = areaCommands(this.areaStore, this.projects, projectRules);
    this.standards = areaStandards(this.areaStore, standardRules);
    if (kind === 'memory') this.peopleStore = (this.memoryPeople ??= memoryPeopleStore()).store;
    else this.peopleStore = (this.peopleCatalog = sqlitePeopleStore(this.db as never)).store;
    const paths = { isPerson: (path: string) => isPersonNotePath(path, 'People'), key: pathKey };
    this.people = peopleCommands(this.peopleStore, paths, () => 'person-' + randomUUID());
    this.profiles = peopleProfiles(this.peopleStore, this.people);
    const conversations = kind === 'memory'
      ? (this.memoryConversations ??= memoryConversationStore(id => !!this.store.get(id))).store
      : (this.conversationCatalog = sqliteConversationStore(this.db as never)).store;
    this.conversations = projectConversations(conversations, value => createHash('sha256').update(value).digest('hex'));
    this.mail = correspondenceOperations({ conversations: this.conversations, project: ref => ref.id,
      mail: async url => this.mailbox.get(url) ?? { status: 'ok', unread: 0, sender: null, latestAt: null },
      waiting: () => ({ stage: 'correspondence', reason: 'not_started', categories: [] }), areas: () => { throw new Error('The memory world has no Areas.'); },
      archive: { search: async () => ({ status: 'unconfigured' }), resolve: async () => ({ status: 'unavailable' }) }, warn: () => {},
      conversationId, clock: () => this.now });
  }
  /** The vault as the conversations' source: each Project note's three conversation sections. */
  get conversationSource() {
    const vault = this.vault!;
    return conversationSource(vault, async () => vault.listed === false ? null
      : new Set((await vault.inventory(['Projects'])).notes.map(note => note.path)));
  }
  /** The first import of every Project's conversations, as a start runs it. */
  importConversations(projects: { id: string; title: string; path: string | null }[]) {
    return this.conversations.importAll(projects, this.conversationSource, AbortSignal.timeout(5000), write => {
      if (this.conversationCatalog) this.conversationCatalog.importAll(write);
      else this.store.transaction(() => { write(); this.memoryConversations!.markImported(); });
    });
  }
  conversationJournal() {
    return (this.catalog ? this.catalog.journal(100) as unknown as { command: string; requestId: string }[] : this.memoryConversations!.journal())
      .filter(entry => /^(add|archive|snooze|unsnooze|conversations_observed)$/.test(entry.command));
  }
  /** Whether GTD has made its first copy of the People profiles. */
  get filled() { return this.peopleCatalog ? this.peopleCatalog.filled() : this.memoryFilled; }
  /** GTD's first copy of the People profiles, as a start runs it until it is done. */
  async fill() {
    if (this.filled) return { state: 'filled' as const, profiles: 0 };
    return this.profiles.fill(this.peopleSource, AbortSignal.timeout(5000), write => {
      if (this.peopleCatalog) this.peopleCatalog.fill(write);
      else this.peopleStore.transaction(() => { write(); this.memoryFilled = true; });
    });
  }
  peopleJournal() {
    return this.peopleCatalog ? this.peopleCatalog.journal(100) : this.memoryPeople!.journal();
  }
  /** GTD's Areas, as the one-time import leaves them: top-level Areas with notes, each with an ID. */
  importAreas(titles: string[]) {
    const areas = titles.map(title => ({ area: { id: 'area-' + randomUUID(), title, folder: false }, path: areaId(title) }));
    if (this.areaCatalog) this.areaCatalog.importAreas(() => areas.map(row => ({ ...row, generation: randomUUID(), aliases: [] })),
      toId => this.catalog!.rewriteAreas(toId));
    else areas.forEach(({ area, path }) => this.memoryAreas!.seed(area, path));
    for (const { area } of areas) this.actions.commands.execute({ kind: 'reconcile', requestId: `seed:${area.id}`,
      owner: { kind: 'area', id: area.id }, actions: [] });
  }
  seedArea(area: import('../../application/areas.ts').AreaState, path: string) {
    if (this.memoryAreas) this.memoryAreas.seed(area, path);
    else this.db!.prepare('INSERT INTO gtd_areas (id, generation, title, folder, path, revision, pending) VALUES (?, ?, ?, ?, ?, 1, 1)')
      .run(area.id, randomUUID(), area.title, Number(area.folder), path);
  }
  /** The vault as the Standards' source: each Area note's Standard section and version. */
  get standardSource(): StandardSource {
    const vault = this.vault!;
    return areaStandardSource(vault, async () => vault.listed === false ? null
      : new Set((await vault.inventory(['Areas'])).notes.map(note => note.path)));
  }
  /** Whether the first start has imported the Standards. */
  get standardsImported() { return this.areaCatalog ? this.areaCatalog.standardsImported() : this.memoryStandardsImported; }
  /** The first import of every Area's Standard, as a start runs it. */
  importStandards(notes: { id: string; title: string; path: string }[]) {
    if (this.standardsImported) return Promise.resolve({ state: 'imported' as const, standards: 0 });
    return this.standards.importAll(notes, this.standardSource, AbortSignal.timeout(5000), write => {
      if (this.areaCatalog) this.areaCatalog.importStandards(write);
      else this.areaStore.transaction(() => { write(); this.memoryStandardsImported = true; });
    });
  }
  area(title: string): AreaState {
    const found = this.areaStore.transaction(() => this.areaStore.list()).filter(area => area.title === title);
    if (found.length !== 1) throw new Error(`Expected one Area called ${title}, found ${found.length}`);
    return found[0];
  }
  areaJournal() {
    return this.areaCatalog ? this.areaCatalog.journal(100) : this.memoryAreas!.journal();
  }
  journal() {
    return this.catalog ? this.catalog.journal(100) : this.memory!.journal();
  }

  byTitle(title: string): ProjectState {
    const found = this.store.transaction(() => this.store.list()).filter(project => project.title === title);
    if (found.length !== 1) throw new Error(`Expected one Project called ${title}, found ${found.length}`);
    return found[0];
  }
  create(title: string, areas: string[] = []) {
    const outcome = this.projects.create({ requestId: randomUUID(), title, areaIds: areas.map(areaId) });
    if (outcome.state !== 'applied') throw new Error('Project not created: ' + outcome.state);
    return outcome.project;
  }
  owner(title: string) { return { kind: 'project' as const, id: this.byTitle(title).id }; }
  addAction(project: string, title: string, owner: { kind: 'project' | 'area'; id: string } = this.owner(project)) {
    const outcome = this.actions.commands.execute({ kind: 'add', requestId: randomUUID(), owner, title });
    if (outcome.status !== 'committed') throw new Error('Action not added: ' + outcome.status);
    this.ids.set(title, outcome.actionId!);
    return outcome;
  }
  action(project: string, title: string) {
    return this.actions.queries.list(this.owner(project)).find(action => action.title === title);
  }
  nextActions(project: string) {
    const state = this.byTitle(project);
    return state.status === 'active' ? this.actions.queries.next(this.owner(project)).map(action => action.title) : [];
  }

  // The vault side. Projection features always use the SQLite catalog, which keeps the projection marks.
  async project() {
    const vault = this.vault!;
    const areas = this.areaCatalog?.imported() ? this.areaCatalog : undefined;
    const run = obsidianProjection(vault, layout, { hold: (_generation, run) => run(), rebind: async () => {}, attach: async () => {} }, this.catalog!.aliasOwner, areas);
    // Roles are projected to each owner's current note.
    const people = this.peopleCatalog!;
    const roles = { projected: people.projected, failed: people.failed, pending: (limit: number) => people.pending(limit).map(item => {
      const owner = this.catalog!.resolve({ source: layout.source, id: item.ownerId }) ?? this.areaCatalog?.resolve(item.ownerId);
      return { ...item, generation: owner?.generation ?? '', path: owner?.path ?? null };
    }), person: (path: string) => people.store.byPath(path)?.id, pendingPeople: people.pendingPeople,
      personProjected: people.personProjected, personFailed: people.personFailed };
    // As GTD does, follow the People folder by the IDs its notes declare before projecting.
    if (people.imported() && vault.connected) this.people.reconcile((await vault.inventory(['People'])).notes
      .filter(note => isPersonNotePath(note.path, 'People')).map(note => ({ path: note.path, ...personEntry(note) })));
    const standards = this.areaCatalog?.standardsImported() ? { pending: this.areaCatalog.pendingStandards,
      delivered: this.standards.delivered, held: this.standards.held } : undefined;
    const conversations = this.conversationCatalog?.imported() ? { pending: this.conversationCatalog.pending,
      delivered: this.conversations.delivered, held: this.conversations.held } : undefined;
    return projectionPass(this.catalog!, run, AbortSignal.timeout(5_000), 32, areas, roles, standards, conversations);
  }
  /** Run passes until nothing is marked or a pass fails. */
  async settle() {
    for (let pass = 0; pass < 5; pass++) {
      const result = await this.project();
      if (!result.projects && !result.areas && !result.folders && !result.roles && !result.people && !result.standards && !result.conversations || result.failed) return result;
    }
    throw new Error('Projection did not settle');
  }
  /** After a command, Obsidian catches up when it is connected. */
  async catchUp() {
    if (this.vault?.connected) await this.settle();
    else if (this.vault) await this.project();
  }
  pathOf(title: string) {
    const project = this.byTitle(title);
    return [...this.vault!.entries].find(([, entry]) => 'properties' in entry && entry.properties.id === project.id)?.[0];
  }
}

setWorldConstructor(GtdWorld);
After(function (this: GtdWorld) {
  this.db?.close();
  rmSync(this.directory, { recursive: true, force: true });
  // A form of note the stand-in does not model fails the scenario, whatever GTD made of it, in any installation (Plan 070).
  const limits = standInLimitsMet.splice(0);
  if (limits.length) throw new Error(limits.join('\n'));
});
