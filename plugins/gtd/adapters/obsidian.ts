import { combineCorrespondence, correspondenceLinks, correspondenceSections, snoozedLinks } from '../core/correspondence.ts';
import type { CorrespondenceWrite } from '../core/correspondence-tools.ts';
import type { ActionTarget } from '../core/actions.ts';
import { isPersonNotePath, parseRelationships, relationshipTable, relationshipsHeading, type relationshipRow } from '../core/relationships.ts';
import { projectAreas } from '../core/area-presentation.ts';
import { contextColor, contextName, contextsFolder } from '../core/contexts.ts';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { correspondenceReceipt, nextAction, noteSection, inventoryRevision, noteSaveReceipt, sectionSaveResult, type areaStandardInput, type createProjectResult } from '../contract.ts';
import { areaSnapshotSchema, GtdError, snapshotSchema } from '../core/model.ts';
import { leadingEmoji } from '../core/project-emoji.ts';
import type { Area, AreaBackend, Project, ProjectBackend, ProjectStatus, Warning } from '../core/model.ts';

export const relativeFolder = z.string().min(1).max(1024).refine(value =>
  !/[\\\x00-\x1f\x7f]/.test(value) && value.split('/').every(part => !!part && part !== '.' && part !== '..'),
  'Use a relative folder such as Projects or Life/Projects, without a trailing slash.');
export const vaultIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
export const vaultSelectionSchema = z.string().min(1).max(1100).refine(value => {
  const [id, ...parts] = value.split('/');
  return vaultIdSchema.safeParse(id).success && (!parts.length || relativeFolder.safeParse(parts.join('/')).success);
});
export const vaultStatus = z.object({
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
export function inventorySource(vault: VaultInventorySource, root: string, scope: string, observedAt: string) {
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
const noteChangeTarget = z.strictObject({ vaultId: vaultIdSchema, path: relativeFolder });
export const noteChange = z.discriminatedUnion('kind', [
  noteChangeTarget.extend({ kind: z.literal('create'), text: z.string().max(64000) }),
  noteChangeTarget.extend({ kind: z.literal('section'), heading: z.literal('TODO'),
    expectedHash: noteEvidence.shape.hash, text: noteSection.shape.text }),
]);
export type NoteChange = z.output<typeof noteChange>;
const noteChangeOutcome = z.enum(['accepted', 'retry', 'rejected', 'unresolved']);

export function vaultRpc(sdk: BbPluginApi['sdk'], method: string, input: RpcInput, signal: AbortSignal) {
  return sdk.plugins.callRpc<unknown>({ pluginId: 'obsidian', method, input, outputSchema: z.unknown(), signal });
}
export const vaultSelection = (id: string, root: string) => root ? `${id}/${root}` : id;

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

function projectTitleInUse(notes: Set<string>, id: string) {
  if (notes.has(id)) return true;
  const folder = posix.dirname(id);
  const name = posix.basename(id, '.md');
  if (leadingEmoji(name)) return false;
  // An earlier creation can now exist under its prefixed ID, including when
  // action removal failed. Keep the original name's duplicate protection.
  return [...notes].some(path => {
    if (!immediate(path, folder)) return false;
    const title = posix.basename(path, '.md');
    const prefix = leadingEmoji(title);
    return prefix !== undefined && title === `${prefix} ${name}`;
  });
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

// Request-local file evidence used by explicit changes.
export type ProjectEvidence = { owners: Map<string, Record<string, unknown>>; entries: Set<string> };

export class ObsidianBackend implements ProjectBackend, AreaBackend {
  private generation = 0;

  constructor(private sdk: BbPluginApi['sdk'], private config: { vaultId: string; folder: string; root?: string; areasFolder?: string },
    private evidence?: ProjectEvidence,
    private boundArea?: (path: string, properties: Record<string, unknown>, notes: ReadonlySet<string>) => string | undefined,
    private ownedRoles?: (target: ActionTarget, signal: AbortSignal) => Promise<z.output<typeof relationshipRow>[] | undefined>,
    private ownedInventory?: (signal: AbortSignal) => Promise<{
      projects: z.output<typeof snapshotSchema>; areas: z.output<typeof areaSnapshotSchema>;
    }>) {}

  invalidate() { this.generation++; }

  async prepareProject(input: { source: string; areaIds: string[]; name: string; initialAction?: string; expectedId?: string;
    status?: 'active' | 'someday'; initialLinks?: string[] }, signal: AbortSignal) {
    const { vaultId, root = '', areasFolder, folder } = this.config;
    const { areaIds } = input;
    if (input.source !== vaultId || !areasFolder) throw new GtdError('invalid_source');
    const areaFolder = this.scope(areasFolder);
    const projectFolder = this.scope(folder);
    const generation = this.generation;
    const inventory = await readVaultInventory(this.sdk, {
      vaultId, root, folders: [...new Set([areaFolder, projectFolder])],
      metadataFolders: [areaFolder], metadataDepth: 1, fields: ['area'],
    }, signal);
    const notes = new Set(inventory.notes.map(note => note.path));
    const folders = new Set(inventory.folders);
    const directories = input.status === 'someday' ? inventory.folders.filter(path =>
      immediate(path, projectFolder) && posix.basename(path).toLowerCase() === 'someday') : [projectFolder];
    if (directories.length !== 1) throw new GtdError('invalid_source');
    const [directory] = directories;
    const id = `${directory}/${input.name}.md`;
    if (!relativeFolder.safeParse(id).success || (input.expectedId && id !== input.expectedId)) throw new GtdError('invalid_source');
    if (inventory.incomplete) throw new GtdError('source_unavailable');
    if (!folders.has(directory) || !areaIds.length) throw new GtdError('invalid_source');
    const resolve = areaLookup(root, areaFolder, notes, folders);
    for (const areaId of areaIds) {
      const areaPath = areaId.replace(/\/$/, '');
      if (!relativeFolder.safeParse(areaPath).success || !immediate(areaPath, areaFolder) ||
          (!areaId.endsWith('/') && !inventory.notes.some(note => note.path === areaId && !note.malformed)) ||
          resolve(areaId, id) !== areaId) throw new GtdError('invalid_source');
    }
    if (projectTitleInUse(notes, id) || folders.has(id)) return null;

    this.checkGeneration(generation, signal);
    const initialAction = input.initialAction ? `\n## TODO\n\n- [ ] ${input.initialAction}\n` : '';
    const evidenceLinks = input.initialLinks?.length ? '\n## ' + correspondenceSections.active + '\n\n' +
      input.initialLinks.map((url, index) => `- [Email ${index + 1}](${url})`).join('\n') + '\n' : '';
    return { kind: 'create' as const, vaultId, path: id,
      text: `---\narea: ${JSON.stringify(areaIds.length === 1 ? areaIds[0] : areaIds)}\n---\n\n## ${relationshipsHeading}\n\n${relationshipTable}\n${initialAction}${evidenceLinks}` };
  }

  async createProject(input: Parameters<ObsidianBackend['prepareProject']>[0] & { operationId: string },
    signal: AbortSignal, beforeSave: () => Promise<void>): Promise<z.infer<typeof createProjectResult>> {
    const generation = this.generation;
    const change = await this.prepareProject(input, signal);
    if (!change) return { state: 'exists' };
    await beforeSave();
    this.checkGeneration(generation, signal);
    return this.saveProjectNote(change.path, change.text, input.operationId, signal);
  }

  async createProjectNote(input: { source: string; id: string; text: string; operationId: string }, signal: AbortSignal,
    beforeSave: () => Promise<void>): Promise<z.infer<typeof createProjectResult>> {
    const { vaultId, root = '', folder } = this.config;
    const { id } = input;
    const project = projectFromNote(this.scope(folder), id);
    if (input.source !== vaultId || !project || project === 'invalid') throw new GtdError('invalid_source');
    const directory = posix.dirname(id);
    const generation = this.generation;
    const inventory = await readVaultInventory(this.sdk, { vaultId, root, folders: [directory], fields: [] }, signal);
    if (inventory.incomplete || !inventory.folders.includes(directory)) throw new GtdError('invalid_source');
    if (projectTitleInUse(new Set(inventory.notes.map(note => note.path)), id) || inventory.folders.includes(id))
      return { state: 'exists' };
    await beforeSave();
    this.checkGeneration(generation, signal);
    return this.saveProjectNote(id, input.text, input.operationId, signal);
  }

  private async saveProjectNote(id: string, text: string, operationId: string, signal: AbortSignal): Promise<z.infer<typeof createProjectResult>> {
    try {
      const result = noteSaveReceipt.extend({ reason: z.literal('conflict').optional() }).parse(await vaultRpc(this.sdk, 'createNote', {
        vaultId: this.config.vaultId, path: id, operationId, text,
      }, signal));
      if (result.operationId !== operationId || result.outcome === 'uncertain') return { state: 'uncertain' };
      if (result.outcome === 'not_saved') return { state: result.reason === 'conflict' ? 'exists' : 'blocked' };
      return { state: 'created', id };
    } catch {
      return { state: 'uncertain' };
    }
  }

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

  async readNextAction({ source, id }: { source: string; id: string }, signal: AbortSignal) {
    return nextAction.parse(await vaultRpc(this.sdk, 'readSectionTask', this.projectSection(source, id, 'TODO'), signal));
  }

  private actionTarget({ kind, source, id }: ActionTarget) {
    return kind === 'area' ? this.areaSection(source, id, 'TODO') : this.projectSection(source, id, 'TODO');
  }

  async readActions(target: ActionTarget, signal: AbortSignal) {
    return noteSection.parse(await vaultRpc(this.sdk, 'readNoteSection', this.actionTarget(target), signal));
  }

  get peopleFolder() { return this.scope('People'); }

  private relationshipTarget({ kind, source, id }: ActionTarget) {
    return kind === 'area' ? this.areaSection(source, id, relationshipsHeading) : this.projectSection(source, id, relationshipsHeading);
  }

  async readRelationships(target: ActionTarget, signal: AbortSignal) {
    return noteSection.parse(await vaultRpc(this.sdk, 'readNoteSection', this.relationshipTarget(target), signal));
  }

  async readPeople(signal: AbortSignal) {
    const generation = this.generation;
    const { vaultId, root = '' } = this.config;
    const inventory = await readVaultInventory(this.sdk, {
      vaultId, root, folders: [this.peopleFolder], metadataFolders: [this.peopleFolder], metadataDepth: 1,
      fields: ['name', 'organization', 'organisation'],
    }, signal);
    this.checkGeneration(generation, signal);
    return { source: vaultId, complete: !inventory.incomplete,
      notes: inventory.notes.filter(note => isPersonNotePath(note.path, this.peopleFolder)) };
  }

  async readPersonRelationships(id: string, signal: AbortSignal) {
    const generation = this.generation;
    const { projects, areas } = await this.readBoth(signal);
    const targets = [
      ...areas.areas.filter(area => area.id.endsWith('.md')).map(area => ({ ...area, kind: 'area' as const })),
      ...projects.projects.map(project => ({ ...project, kind: 'project' as const })),
    ];
    const matches: { kind: ActionTarget['kind']; id: string; title: string; role: string }[] = [];
    const complete = await this.scanRelationships(targets, signal, ({ kind, id: targetId, title }, rows) => {
      const row = rows.find(row => row.person === id);
      if (row) matches.push({ kind, id: targetId, title, role: row.role });
    });
    this.checkGeneration(generation, signal);
    matches.sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    return { relationships: matches.slice(0, 200), complete: complete && projects.complete && areas.complete && matches.length <= 200 };
  }

  async readPeopleForArea(area: { source: string; id: string }, signal: AbortSignal) {
    const generation = this.generation;
    if (area.source !== this.config.vaultId) throw new GtdError('invalid_source');
    const { projects, areas } = await this.readBoth(signal);
    const selected = areas.areas.find(record => record.id === area.id);
    if (!selected) throw new GtdError('invalid_source');
    const targets = [
      ...(selected.id.endsWith('.md') ? [{ ...selected, kind: 'area' as const }] : []),
      ...projects.projects.filter(project => projectAreas(areas.areas, project).includes(selected))
        .map(project => ({ ...project, kind: 'project' as const })),
    ];
    const ids = new Set<string>();
    const complete = await this.scanRelationships(targets, signal, (_, rows) => {
      for (const { person } of rows) ids.add(person);
    });
    this.checkGeneration(generation, signal);
    return { ids, complete: complete && projects.complete && areas.complete };
  }

  private async scanRelationships<T extends { kind: ActionTarget['kind']; id: string }>(
    targets: T[], signal: AbortSignal, visit: (target: T, rows: z.output<typeof relationshipRow>[]) => void,
  ) {
    let complete = true;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, targets.length) }, async () => {
      while (!signal.aborted && next < targets.length) {
        const target = targets[next++];
        try {
          const ref = { kind: target.kind, source: this.config.vaultId, id: target.id };
          const owned = await this.ownedRoles?.(ref, signal);
          if (owned) {
            visit(target, owned);
            continue;
          }
          const { text } = await this.readRelationships(ref, signal);
          const table = parseRelationships(text, this.peopleFolder);
          if (!table) complete = false;
          else visit(target, table.rows);
        } catch {
          complete = false;
        }
      }
    }));
    return complete;
  }

  async verifyPeople(paths: string[], signal: AbortSignal) {
    if (!paths.length) return 'verified';
    const { vaultId, root = '' } = this.config;
    const inventory = await readVaultInventory(this.sdk, { vaultId, root, folders: [this.peopleFolder], fields: [] }, signal);
    const notes = new Set(inventory.notes.map(note => note.path));
    if (paths.every(path => notes.has(path))) return 'verified';
    return inventory.incomplete ? 'unavailable' : 'person_missing';
  }

  async writeRelationships(target: ActionTarget,
    change: { text: string; expectedHash: string; operationId: string }, signal: AbortSignal) {
    return sectionSaveResult.parse(await vaultRpc(this.sdk, 'writeNoteSection', { ...this.relationshipTarget(target), ...change }, signal));
  }

  async listContexts(signal: AbortSignal) {
    const root = this.config.root ?? '';
    const folder = this.scope(contextsFolder);
    const generation = this.generation;
    const inventory = await readVaultInventory(this.sdk, {
      vaultId: this.config.vaultId, root, folders: [folder], metadataFolders: [folder], metadataDepth: 1, fields: ['color'],
    }, signal);
    this.checkGeneration(generation, signal);
    const names = new Set<string>();
    const colors = new Map<string, string>();
    for (const { path, properties, malformed } of inventory.notes) {
      if (!immediate(path, folder)) continue;
      const name = contextName.safeParse(posix.basename(path, '.md'));
      if (!name.success) continue;
      names.add(name.data);
      const color = contextColor.safeParse(properties.color);
      if (!malformed && color.success) colors.set(name.data, color.data);
    }
    return { source: this.config.vaultId, names: [...names].sort((a, b) => a.localeCompare(b)), colors: Object.fromEntries(colors), complete: !inventory.incomplete };
  }

  async writeActions(target: ActionTarget,
    change: { text: string; expectedHash: string; operationId: string }, signal: AbortSignal) {
    return sectionSaveResult.parse(await vaultRpc(this.sdk, 'writeNoteSection', { ...this.actionTarget(target), ...change }, signal));
  }

  prepareActionChange(target: ActionTarget, text: string, expectedHash: string): NoteChange {
    return { ...this.actionTarget(target), kind: 'section', heading: 'TODO', text, expectedHash };
  }

  async applyNoteChange(requestId: string, change: NoteChange, signal: AbortSignal) {
    return noteChangeOutcome.parse(await vaultRpc(this.sdk, 'applyNoteChange', { requestId, change }, signal));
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

  async previewCorrespondence(input: CorrespondenceWrite, signal: AbortSignal) {
    const result = z.object({ hash: noteEvidence.shape.hash, sections: z.tuple([
      correspondenceLinks, correspondenceLinks, correspondenceLinks, snoozedLinks,
    ]) }).parse(await vaultRpc(this.sdk, 'previewCorrespondencePatch', this.correspondencePatch(input), signal));
    const [active, archived, legacy, snoozed] = result.sections;
    return { hash: result.hash, active, archived, legacy, snoozed };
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

  async inventoryRevision(signal: AbortSignal) {
    const folders = [...new Set([this.scope(this.config.folder), this.scope(this.config.areasFolder ?? this.config.folder)])];
    return inventoryRevision.parse(await vaultRpc(this.sdk, 'inventoryRevision', { vaultId: this.config.vaultId, folders }, signal));
  }

  async checkAccess(signal: AbortSignal) {
    if (this.ownedInventory) { await this.ownedInventory(signal); return; }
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

  async readProjects(signal: AbortSignal, correlationId?: string) {
    return (await this.load(signal, true, false, correlationId)).projects!;
  }

  async readAreas(signal: AbortSignal) {
    return (await this.load(signal, false, true)).areas!;
  }

  async readBoth(signal: AbortSignal, correlationId?: string) {
    const { projects, areas } = await this.load(signal, true, true, correlationId);
    return { projects: projects!, areas: areas! };
  }

  private async load(signal: AbortSignal, projects: boolean, areas: boolean, correlationId?: string) {
    const generation = this.generation;
    const root = this.config.root ?? '';
    const projectFolder = this.scope(this.config.folder);
    const areaFolder = this.scope(this.config.areasFolder ?? this.config.folder);
    try {
      if (this.ownedInventory) return await this.ownedInventory(signal);
      const inventory = await readVaultInventory(this.sdk, {
        vaultId: this.config.vaultId, root,
        ...(projects ? {} : { folders: [areaFolder] }),
        metadataFolders: projects ? [...new Set([projectFolder, areaFolder])] : [areaFolder],
        metadataDepth: projects ? 2 : 1,
        fields: projects ? this.boundArea ? ['area', 'id'] : ['area'] : [],
        ...(correlationId ? { correlationId } : {}),
      }, signal);
      this.checkGeneration(generation, signal);
      const notes = new Set(inventory.notes.map(note => note.path));
      const folders = new Set(inventory.folders);
      const vault = inventory.source;
      const observedAt = new Date().toISOString();
      const source = (scope: string) => inventorySource(vault, root, scope, observedAt);
      for (const path of folders) this.evidence?.entries.add(path);
      for (const path of notes) this.evidence?.entries.add(path);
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
              const bound = this.boundArea?.(path, properties, notes);
              const ids = bound ? [bound] : [...new Set(resolveAreaDeclaration(resolveArea, properties.area, path))];
              if (ids[0]) project.areaId = ids[0];
              if (ids.length > 1) project.areaIds = ids;
            }
            projectRows.push(project);
            this.evidence?.owners.set(path, properties);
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
