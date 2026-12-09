import { combineCorrespondence, correspondenceLinks, correspondenceSections, snoozedLinks } from '../core/correspondence.ts';
import type { CorrespondenceWrite } from '../core/correspondence-tools.ts';
import type { ActionTarget } from '../core/actions.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import { contextColor, contextName, contextsFolder } from '../core/contexts.ts';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { correspondenceReceipt, noteSection, noteSaveReceipt, sectionSaveResult, type areaStandardInput } from '../contract.ts';
import { areaSnapshotSchema, GtdError, snapshotSchema } from '../core/model.ts';
import type { Area, AreaBackend, Project, ProjectBackend, ProjectStatus, Warning } from '../core/model.ts';
import type { PeopleSource, Profile } from '../application/people.ts';
import { personSummary } from '../core/person-summary.ts';
import { pageUrl, personAvatar } from '../person-contract.ts';

export const relativeFolder = z.string().min(1).max(1024).refine(value =>
  !/[\\\x00-\x1f\x7f]/.test(value) && value.split('/').every(part => !!part && part !== '.' && part !== '..'),
  'Use a relative folder such as Projects or Life/Projects, without a trailing slash.');
export const vaultIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
export const vaultSelectionSchema = z.string().min(1).max(1100).refine(value => {
  const [id, ...parts] = value.split('/');
  return vaultIdSchema.safeParse(id).success && (!parts.length || relativeFolder.safeParse(parts.join('/')).success);
});
const vaultStatus = z.object({
    vaultId: vaultIdSchema, name: z.string().nullable(), cloudConnected: z.boolean(), enabled: z.boolean(),
    phase: z.string().max(64), lastSuccess: z.string().nullable(), failure: z.string().max(128).nullable(),
});
const inventorySchema = z.object({
  source: vaultStatus,
  notes: z.array(z.object({
    path: relativeFolder, properties: z.record(z.string(), z.unknown()), malformed: z.boolean(),
  })).max(100000),
  folders: z.array(relativeFolder).max(100000),
  incomplete: z.boolean(),
});
type VaultInventorySource = z.infer<typeof inventorySchema>['source'];
function inventorySource(vault: VaultInventorySource, root: string, scope: string, observedAt: string) {
  const vaultName = root.split('/').at(-1) || vault.name;
  return {
    backend: 'obsidian' as const, id: vault.vaultId, name: vaultName || 'Obsidian vault',
    ...(vaultName ? { obsidian: { vault: vaultName, root } } : {}),
    scope, observedAt, lastSuccessfulSync: vault.lastSuccess,
    sync: { connected: vault.cloudConnected, enabled: vault.enabled, phase: vault.phase, failure: vault.failure },
  };
}
export const noteEvidence = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  properties: z.record(z.string(), z.unknown()),
  receipt: noteSaveReceipt.shape.outcome.nullable(),
});
type RpcInput = Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'];

export function vaultRpc(sdk: BbPluginApi['sdk'], method: string, input: RpcInput, signal: AbortSignal) {
  return sdk.plugins.callRpc<unknown>({ pluginId: 'obsidian', method, input, outputSchema: z.unknown(), signal });
}
const vaultSelection = (id: string, root: string) => root ? `${id}/${root}` : id;

export async function vaultOptions(sdk: BbPluginApi['sdk'], signal: AbortSignal = AbortSignal.timeout(10000)) {
  const schema = z.object({ vaults: z.array(z.object({ id: vaultIdSchema, root: z.string().max(1024), name: z.string().max(240) })),
    incomplete: z.boolean(), inventoryCorrelation: z.literal(true).optional() });
  const value = schema.parse(await vaultRpc(sdk, 'vaultLocations', null, signal));
  return { ...value, vaults: value.vaults.map(v => ({ ...v, selection: vaultSelection(v.id, v.root) })) };
}
type VaultChoices = Awaited<ReturnType<typeof vaultOptions>>;
const rememberedKey = 'vault-options-v1';
const rememberedSchema = z.array(z.object({ id: vaultIdSchema, root: z.string().max(1024), name: z.string().max(240), selection: z.string().max(1100) }).strict()
  .refine(v => v.selection === vaultSelection(v.id, v.root))).max(200);
// Store the vaults from a complete discovery. After a failed or partial one, add
// the stored vaults it missed. Choices stay incomplete, so the settings page says so.
export async function rememberedVaults(kv: BbPluginApi['storage']['kv'], fresh: VaultChoices, failed: () => void): Promise<VaultChoices> {
  try {
    if (!fresh.incomplete) { await kv.set(rememberedKey, fresh.vaults); return fresh; }
    const stored = rememberedSchema.safeParse(await kv.get(rememberedKey));
    if (!stored.success) return fresh;
    const offered = new Set(fresh.vaults.map(v => v.selection));
    return { ...fresh, vaults: [...fresh.vaults, ...stored.data.filter(v => !offered.has(v.selection))] };
  } catch { failed(); return fresh; }
}
export async function readVaultInventory(sdk: BbPluginApi['sdk'], input: {
  vaultId: string; root: string; folders?: string[]; metadataFolders?: string[]; metadataDepth?: number; fields: string[]; correlationId?: string;
}, signal: AbortSignal) {
  const result = inventorySchema.parse(await vaultRpc(sdk, 'vaultInventory', input, signal));
  const withinRoot = (path: string) => !input.root || path === input.root || path.startsWith(input.root + '/');
  if (result.source.vaultId !== input.vaultId || result.notes.some(note => !withinRoot(note.path) || !note.path.endsWith('.md')) ||
      result.folders.some(path => !withinRoot(path))) throw new GtdError('invalid_source');
  return result;
}

const statusFolders: Record<string, ProjectStatus> = { active: 'active', deferred: 'deferred', someday: 'someday', done: 'done', completed: 'done' };
const within = (path: string, folder: string) => path.startsWith(folder + '/');
const immediate = (path: string, folder: string) => within(path, folder) && !path.slice(folder.length + 1).includes('/');
const basenameKey = (path: string) => posix.basename(path.replace(/\/$/, ''), path.endsWith('/') ? undefined : '.md').toLocaleLowerCase('und');
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 240 && !/[\x00-\x1f\x7f]/.test(value);

function projectStatusFolder(folder: string, path: string) {
  const directory = posix.dirname(path);
  const key = posix.basename(directory).toLowerCase();
  return immediate(directory, folder) && Object.hasOwn(statusFolders, key) ? statusFolders[key] : undefined;
}

export function projectFromNote(folder: string, path: string): Project | 'invalid' | null {
  if (!relativeFolder.safeParse(path).success || !path.endsWith('.md') || !within(path, folder)) return 'invalid';
  const status = immediate(path, folder) ? 'active' : projectStatusFolder(folder, path);
  if (!status) return null;
  const title = posix.basename(path).slice(0, -3);
  return text(title) ? { id: path, status, title: title.trim() } : 'invalid';
}

export function areaFromNote(folder: string, path: string): Area | 'invalid' | null {
  if (!relativeFolder.safeParse(path).success || !path.endsWith('.md') || !within(path, folder)) return 'invalid';
  if (!immediate(path, folder)) return null;
  const title = posix.basename(path).slice(0, -3);
  return text(title) ? { id: path, title } : 'invalid';
}

export function areaLookup(root: string, areaFolder: string, notes: Set<string>, folders: Set<string>) {
  const names = new Map<string, string | null>();
  const add = (path: string) => {
    const key = basenameKey(path);
    names.set(key, names.has(key) ? null : path);
  };
  for (const path of notes) add(path);
  for (const path of folders) if (immediate(path, areaFolder) && !notes.has(path + '.md')) add(path + '/');
  return (ref: unknown, source: string): string | undefined => {
    if (typeof ref !== 'string' || !ref.trim() || ref.length > 1024 || ref.startsWith('!')) return;
    const directory = ref.slice(0, -1);
    if (within(ref, areaFolder) && (notes.has(ref) ||
        (ref.endsWith('/') && folders.has(directory) && !notes.has(directory + '.md')))) {
      return ref;
    }
    let target: string;
    try { target = decodeURIComponent(ref.trim().replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0]); }
    catch { return; }
    if (!target || target.includes('#') || /[\\\x00-\x1f\x7f]/.test(target) || /^[A-Za-z][\w+.-]*:/.test(target) || target.startsWith('//')) return;
    target = target.replace(/^\//, '').replace(/\/$/, '');
    let match: string | null | undefined;
    if (target.includes('/')) {
      const relative = target.startsWith('./') || target.startsWith('../');
      const path = posix.normalize(relative ? posix.join(posix.dirname(source), target)
        : root && !target.startsWith(root + '/') ? root + '/' + target : target);
      const note = path.endsWith('.md') ? path : path + '.md';
      match = notes.has(note) ? note : folders.has(path) ? path + '/' : undefined;
    } else match = names.get(target.replace(/\.md$/, '').toLocaleLowerCase('und'));
    if (!match || !within(match, areaFolder)) return;
    return match;
  };
}

export function resolveAreaDeclaration(resolve: ReturnType<typeof areaLookup>, raw: unknown, source: string): string[] {
  const refs = Array.isArray(raw) ? raw : [raw];
  if (refs.length > 8) return [];
  const matches = refs.map(ref => resolve(ref, source));
  return matches.every(match => match !== undefined) ? matches : [];
}

/** The Person ID a People note declares and the contact it stands for. GTD never writes `contact_id`. */
export function personEntry(note: { properties: Record<string, unknown>; malformed?: boolean }) {
  const value = (raw: unknown) => typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() || null : null;
  const contact = value(note.properties.contact_id);
  return { id: note.properties.id === undefined ? null : value(note.properties.id) ?? 'unreadable',
    contact: contact && contact.length <= 256 ? contact : null };
}
const personEvidence = z.object({
  hash: z.string().regex(/^[a-f0-9]{64}$/), properties: z.record(z.string(), z.unknown()),
  references: z.array(pageUrl).max(16).optional(),
  avatar: personAvatar.nullable(), avatarUnavailable: z.literal(true).optional(),
}).strict();
/** The profile a People note gives: the fields GTD shows, and for a command, the email and links it may search with. */
export function noteProfile(path: string, evidence: z.infer<typeof personEvidence>) {
  const { properties } = evidence;
  const { name, organization } = personSummary(path, properties);
  const profile: Profile & { version: string } = { version: evidence.hash, name, organization: organization ?? null,
    bio: z.string().trim().min(1).max(4096).safeParse(properties.bio).data ?? null,
    photo: evidence.avatar && { mime: evidence.avatar.mime, base64: evidence.avatar.base64, path: evidence.avatar.path,
      source: evidence.avatar.source ?? null },
    photoUnavailable: !!evidence.avatarUnavailable };
  const email = z.email().safeParse(typeof properties.email === 'string' ? properties.email.trim() : undefined).data;
  return { profile, email, references: evidence.references ?? [] };
}
export class ObsidianBackend implements ProjectBackend, AreaBackend, PeopleSource {
  private generation = 0;

  constructor(private sdk: BbPluginApi['sdk'], private config: { vaultId: string; folder: string; root?: string; areasFolder?: string }) {}

  invalidate() { this.generation++; }

  private areaSection(source: string, id: string, heading: string) {
    if (source !== this.config.vaultId || !relativeFolder.safeParse(id).success ||
        !immediate(id, this.scope(this.config.areasFolder ?? this.config.folder)) || !id.endsWith('.md')) throw new GtdError('invalid_source');
    return { vaultId: source, path: id, heading };
  }

  private projectSection(source: string, id: string, heading: string) {
    if (source !== this.config.vaultId) throw new GtdError('invalid_source');
    const project = projectFromNote(this.scope(this.config.folder), id);
    if (!project || project === 'invalid') throw new GtdError('invalid_source');
    return { vaultId: source, path: id, heading };
  }

  private actionTarget({ kind, source, id }: ActionTarget) {
    return kind === 'area' ? this.areaSection(source, id, 'TODO') : this.projectSection(source, id, 'TODO');
  }

  async readActions(target: ActionTarget, signal: AbortSignal) {
    return noteSection.parse(await vaultRpc(this.sdk, 'readNoteSection', this.actionTarget(target), signal));
  }

  get peopleFolder() { return this.scope('People'); }

  /** The People folder as GTD's People source: each note directly in it, with the ID and contact it declares. */
  async readPeople(signal: AbortSignal) {
    const generation = this.generation;
    const { vaultId, root = '' } = this.config;
    const inventory = await readVaultInventory(this.sdk, {
      vaultId, root, folders: [this.peopleFolder], metadataFolders: [this.peopleFolder], metadataDepth: 1, fields: ['id', 'contact_id'],
    }, signal);
    this.checkGeneration(generation, signal);
    return { source: vaultId, complete: !inventory.incomplete,
      notes: inventory.notes.filter(note => isPersonNotePath(note.path, this.peopleFolder)).map(note => ({ ...note, ...personEntry(note) })) };
  }

  async noteVersion(path: string, signal: AbortSignal) {
    const note = z.object({ hash: z.string() }).loose().nullable()
      .parse(await vaultRpc(this.sdk, 'noteEvidence', { vaultId: this.config.vaultId, path, reportMissing: true }, signal));
    return note?.hash ?? null;
  }

  /** A People note as a profile. With `references`, also the email and links a command may search with. */
  async readPerson(path: string, signal: AbortSignal, references = false) {
    if (!isPersonNotePath(path, this.peopleFolder)) throw new GtdError('invalid_source');
    const target = { vaultId: this.config.vaultId, root: this.config.root ?? '', path, ...(references ? { references: true } : {}) };
    return noteProfile(path, personEvidence.parse(await vaultRpc(this.sdk, 'readPerson', target, signal)));
  }

  async readProfile(path: string, signal: AbortSignal) { return (await this.readPerson(path, signal)).profile; }

  /**
   * One listing of the Contexts folder and everything under the Areas folder, for GTD's copies. A part that was not
   * listed completely is left out. Contexts are the notes directly in their folder, each with its `color` when valid.
   */
  async readListings(signal: AbortSignal) {
    const root = this.config.root ?? '';
    const contexts = this.scope(contextsFolder), areas = this.scope(this.config.areasFolder ?? this.config.folder);
    const generation = this.generation;
    const inventory = await readVaultInventory(this.sdk, {
      vaultId: this.config.vaultId, root, folders: [contexts, areas], metadataFolders: [contexts], metadataDepth: 1, fields: ['color'],
    }, signal);
    this.checkGeneration(generation, signal);
    if (inventory.incomplete) return {};
    const colors = new Map<string, string | null>();
    for (const { path, properties, malformed } of inventory.notes) {
      if (!immediate(path, contexts)) continue;
      const name = contextName.safeParse(posix.basename(path, '.md'));
      if (!name.success) continue;
      const color = contextColor.safeParse(properties.color);
      colors.set(name.data, !malformed && color.success ? color.data : colors.get(name.data) ?? null);
    }
    const source = this.config.vaultId;
    const under = (path: string) => path.startsWith(areas + '/');
    return {
      contexts: { source, folder: contexts, items: [...colors].map(([name, color]) => ({ name, color }))
        .sort((a, b) => a.name.localeCompare(b.name)) },
      ...(inventory.folders.includes(areas) && { targets: { source, folder: areas, items: [
        ...inventory.notes.filter(note => under(note.path)).map(note => ({ path: note.path, kind: 'note' as const })),
        ...inventory.folders.filter(under).map(path => ({ path, kind: 'folder' as const })),
      ].sort((a, b) => a.path.localeCompare(b.path, 'en')) } }),
    };
  }

  async readCorrespondenceSections({ source, id }: { source: string; id: string }, signal: AbortSignal) {
    const section = correspondenceLinks.extend({ hash: noteEvidence.shape.hash });
    const read = async (heading: string) => section.parse(
      await vaultRpc(this.sdk, 'readSectionLinks', this.projectSection(source, id, heading), signal));
    const active = await read(correspondenceSections.active);
    const archived = await read(correspondenceSections.archived);
    const legacy = await read(correspondenceSections.legacy);
    const snoozed = snoozedLinks.extend({ hash: noteEvidence.shape.hash }).parse(await vaultRpc(this.sdk,
      'readSectionLinks', { ...this.projectSection(source, id, correspondenceSections.snoozed), dated: true }, signal));
    if (active.hash !== archived.hash || active.hash !== legacy.hash || active.hash !== snoozed.hash) throw new GtdError('source_unavailable');
    return { hash: active.hash, active, archived, legacy, snoozed };
  }

  async readCorrespondenceVersion(input: { source: string; id: string }, signal: AbortSignal) {
    const { hash, active, archived, legacy, snoozed } = await this.readCorrespondenceSections(input, signal);
    return { hash, correspondence: combineCorrespondence(active, archived, legacy, snoozed) };
  }

  async readCorrespondence(input: { source: string; id: string }, signal: AbortSignal) {
    return (await this.readCorrespondenceVersion(input, signal)).correspondence;
  }

  async correspondenceReceipt({ source, id, operationId }: { source: string; id: string; operationId: string }, signal: AbortSignal) {
    const { vaultId, path } = this.projectSection(source, id, correspondenceSections.active);
    return noteEvidence.parse(await vaultRpc(this.sdk, 'noteEvidence', { vaultId, path, operationId }, signal));
  }

  private correspondencePatch(input: CorrespondenceWrite) {
    if ('urls' in input) {
      const from = input.kind === 'snooze' ? [correspondenceSections.active, correspondenceSections.legacy] : [correspondenceSections.snoozed];
      const to = input.kind === 'unsnooze' ? correspondenceSections.active : correspondenceSections.snoozed;
      const { vaultId, path } = this.projectSection(input.source, input.id, to);
      return { type: 'edit_dated_links' as const,
        vaultId, path, from, to, fromDated: input.kind !== 'snooze', urls: input.urls,
        expectedHash: input.expectedHash, operationId: input.operationId,
        ...(input.kind !== 'unsnooze' ? { returnDate: input.returnDate } : {}),
      };
    }
    const { kind, source, id, url, expectedHash, operationId } = input;
    const heading = kind === 'archive' || input.status === 'archived' ? 'Archived conversations' : 'Active conversations';
    const target = this.projectSection(source, id, heading);
    const base = { vaultId: target.vaultId, path: target.path, expectedHash, operationId, url };
    return kind === 'archive'
      ? { ...base, type: 'move_link' as const, from: ['Active conversations', 'Correspondence'], to: heading }
      : { ...base, type: 'add_link' as const, heading, title: input.title };
  }

  async writeCorrespondence(input: CorrespondenceWrite, signal: AbortSignal, replay = false) {
    const { type, ...patch } = this.correspondencePatch(input);
    const method = { add_link: 'addSectionLink', move_link: 'moveSectionLink', edit_dated_links: 'editDatedSectionLinks' }[type];
    return correspondenceReceipt.parse(await vaultRpc(this.sdk, replay ? 'replayLocalMutation' : method,
      replay ? { ...patch, type } : patch, signal));
  }

  async readAreaStandard({ source, id }: { source: string; id: string }, signal: AbortSignal) {
    return noteSection.parse(await vaultRpc(this.sdk, 'readNoteSection', this.areaSection(source, id, 'Standard'), signal));
  }

  async saveAreaStandard({ source, id, ...change }: z.infer<typeof areaStandardInput>, signal: AbortSignal) {
    const result = sectionSaveResult.parse(await vaultRpc(this.sdk, 'writeNoteSection', { ...this.areaSection(source, id, 'Standard'), ...change }, signal));
    if (result.operationId !== change.operationId) throw new Error('Obsidian returned a different operation receipt.');
    const { reason, ...receipt } = result;
    return reason === undefined || reason === 'busy' ? receipt : { ...receipt, reason };
  }

  private scope(folder: string) { return [this.config.root, folder].filter(Boolean).join('/'); }

  async checkAccess(signal: AbortSignal) {
    const generation = this.generation;
    const result = await readVaultInventory(this.sdk, {
      vaultId: this.config.vaultId, root: this.config.root ?? '', folders: [], fields: [],
    }, signal);
    if (result.incomplete || result.notes.length || result.folders.length) throw new GtdError('source_unavailable');
    this.checkGeneration(generation, signal);
  }

  private checkGeneration(generation: number, signal: AbortSignal) {
    if (signal.aborted) throw new GtdError('cancelled');
    if (generation !== this.generation) throw new GtdError('source_unavailable');
  }

  async readProjects(signal: AbortSignal) {
    return (await this.load(signal, true, false)).projects!;
  }

  async readAreas(signal: AbortSignal) {
    return (await this.load(signal, false, true)).areas!;
  }

  async readBoth(signal: AbortSignal) {
    const { projects, areas } = await this.load(signal, true, true);
    return { projects: projects!, areas: areas! };
  }

  private async load(signal: AbortSignal, projects: boolean, areas: boolean) {
    const generation = this.generation;
    const root = this.config.root ?? '';
    const projectFolder = this.scope(this.config.folder);
    const areaFolder = this.scope(this.config.areasFolder ?? this.config.folder);
    try {
      const inventory = await readVaultInventory(this.sdk, {
        vaultId: this.config.vaultId, root,
        ...(projects ? {} : { folders: [areaFolder] }),
        metadataFolders: projects ? [...new Set([projectFolder, areaFolder])] : [areaFolder],
        metadataDepth: projects ? 2 : 1,
        fields: projects ? ['area'] : [],
      }, signal);
      this.checkGeneration(generation, signal);
      const notes = new Set(inventory.notes.map(note => note.path));
      const folders = new Set(inventory.folders);
      const vault = inventory.source;
      const observedAt = new Date().toISOString();
      const source = (scope: string) => inventorySource(vault, root, scope, observedAt);
      const warnings = (): Set<Warning> => new Set(notes.size < inventory.notes.length ? ['duplicate_id'] : []);
      const projectWarnings = warnings();
      const areaWarnings = warnings();
      if (inventory.incomplete || !folders.has(projectFolder) || (this.config.areasFolder && !folders.has(areaFolder))) projectWarnings.add('source_partial');
      if (inventory.incomplete || !folders.has(areaFolder)) areaWarnings.add('source_partial');
      const projectRows: Project[] = [], areaRows: Area[] = [];
      const badProjects: string[] = [];
      const resolveArea = areaLookup(root, areaFolder, notes, folders);
      for (const note of inventory.notes) {
        const { path, properties, malformed } = note;
        if (projects && (immediate(path, projectFolder) || projectStatusFolder(projectFolder, path))) {
          const project = malformed ? 'invalid' : projectFromNote(projectFolder, path);
          if (project === 'invalid') {
            projectWarnings.add('invalid_project');
            if (malformed && badProjects.length < 12) badProjects.push(path);
          } else if (project) {
            if (this.config.areasFolder && !projectWarnings.has('source_partial') && !projectWarnings.has('duplicate_id')) {
              const ids = [...new Set(resolveAreaDeclaration(resolveArea, properties.area, path))];
              if (ids[0]) project.areaId = ids[0];
              if (ids.length > 1) project.areaIds = ids;
            }
            projectRows.push(project);
          }
        }
        if (areas && immediate(path, areaFolder)) {
          const area = areaFromNote(areaFolder, path);
          if (area === 'invalid') areaWarnings.add('invalid_area');
          else if (area) areaRows.push(area);
        }
      }
      if (areas && !areaWarnings.has('source_partial')) for (const folder of folders) {
        if (!immediate(folder, areaFolder) || notes.has(folder + '.md')) continue;
        const title = posix.basename(folder);
        if (text(title)) areaRows.push({ id: folder + '/', title });
        else areaWarnings.add('invalid_area');
      }
      const coverage = (items: Project[] | Area[], warnings: Set<Warning>, malformed: string[]) => {
        if (items.length > 5000) warnings.add('scan_limit');
        return { complete: !warnings.size, warnings: [...warnings],
          ...(malformed.length ? { malformedFrontmatter: malformed } : {}) };
      };
      return {
        projects: projects ? snapshotSchema.parse({ source: source(this.config.folder),
          ...coverage(projectRows, projectWarnings, badProjects), projects: projectRows.slice(0, 5000) }) : undefined,
        areas: areas ? areaSnapshotSchema.parse({ source: source(this.config.areasFolder ?? this.config.folder),
          ...coverage(areaRows, areaWarnings, []), areas: areaRows.slice(0, 5000) }) : undefined,
      };
    } catch (error) {
      if (signal.aborted) throw new GtdError('cancelled');
      if (error instanceof GtdError) throw error;
      if (error instanceof z.ZodError) throw new GtdError('invalid_source');
      const refusal = z.object({ code: z.literal('unknown_method') }).safeParse(error);
      const envelope = z.object({ body: z.object({ error: z.object({ code: z.literal('unknown_method') }) }) }).safeParse(error);
      throw new GtdError(refusal.success || envelope.success ? 'incompatible' : 'source_unavailable');
    }
  }
}

export async function connectedVaults(sdk: BbPluginApi['sdk'], signal: AbortSignal) {
  try {
    const state = await vaultOptions(sdk, signal);
    if (state.incomplete) throw new GtdError('source_unavailable');
    return state.vaults.map(vault => ({ id: vault.selection, name: vault.name, available: true }));
  } catch { throw new GtdError(signal.aborted ? 'cancelled' : 'source_unavailable'); }
}
