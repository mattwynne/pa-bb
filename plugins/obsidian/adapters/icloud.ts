import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { isAbsolute, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FilesystemVault } from './filesystem-vault.ts';
import type { LocalReceipt, LocalReceipts } from './local-receipts.ts';
import type { PendingOperation, PendingStatus } from '../core/ports.ts';
import type { RecoveryInput } from '../core/receipt-recovery.ts';
import { directoryRefusalReason, mirrorFileContract } from './icloud-mirror-contract.ts';
import type { ManagedDesktop } from './desktop-install.ts';
import { DesktopLinks, type DesktopConfiguration } from './desktop-links.ts';
import { inventoryWatchProbe } from './desktop-inventory-watch.ts';
import { desktopPartialReasons, type InventoryTrace } from '../core/inventory-trace.ts';
import { MAX_NOTE_BYTES, VaultError, usesGuardedFiles } from '../core/ports.ts';
import type { DesktopStatus, MirrorCatalog, VaultFiles, Diagnose, Catalog, Configuration, DesktopLinkOperation, InventoryInput, Inventory, NoteParser, PathMove, OrphanAction } from '../core/ports.ts';
import { validateRelativePath, validateNotePath } from './local-notes.ts';
import { MarkdownNotes } from './markdown-notes.ts';
import { projectMoveEvidence, type MoveStep } from './project-move-evidence.ts';

const local = z.object({ available: z.boolean(), writeAccess: z.enum(['ready', 'guarded', 'read_only', 'unavailable']).optional(), reason: z.enum(['ownership', 'recovery_required', 'source_changed']).nullable(), pendingAgeMs: z.number().int().nonnegative().nullable(), applicationBlocker: z.enum(['application_uncertain', 'native_recovery']).nullable() }).strict();
const filesystemMode = z.enum(['ready', 'legacy_pending', 'legacy_conflict', 'read_only', 'guarded', 'unavailable']);
const absoluteDirectory = z.string().min(1).max(4096).refine(p => isAbsolute(p) && p !== '/' && normalize(p) === p && !/[\x00-\x1f\x7f]/.test(p));
const directoryResult = mirrorFileContract.mirrorDirectory.output.extend({ directory: absoluteDirectory });
const directoryGrantResult = mirrorFileContract.mirrorDirectoryGrant.output.extend({ directory: absoluteDirectory,
  rootDev: mirrorFileContract.mirrorDirectoryGrant.output.shape.rootDev.max(20), rootIno: mirrorFileContract.mirrorDirectoryGrant.output.shape.rootIno.max(20) });
const mirror = z.object({ id: z.string(), folder: z.object({ name: z.string() }), initialized: z.boolean(), enabled: z.boolean(), phase: z.enum(['paused', 'ready', 'running', 'failed', 'retained']), lastSuccess: z.string().nullable(), failure: z.string().nullable(), local: local.optional(), filesystem: filesystemMode.optional(), preserveConflicts: z.literal(true).optional() });
const status = z.object({ orphanedConflictAccessVersion: z.literal(1).optional(), mirrorAccessVersion: z.number().int().nullish(), mirrorFileAccessVersion: z.number().int().nullish(), available: z.boolean(), connected: z.boolean(), challenge: z.string().nullable(), mirrors: z.array(mirror) });
const unavailable = (setup: string, nextAction: string): Catalog => ({ setup, nextAction, sources: [], connected: false, compatible: false });
type FileMethod = Exclude<keyof typeof mirrorFileContract, 'mirrorDirectory' | 'mirrorDirectoryCapabilities' | 'mirrorDirectoryGrant'>;
type FileReply<K extends FileMethod> = z.output<(typeof mirrorFileContract)[K]['output']>;
type FileValue<K extends FileMethod> = Extract<FileReply<K>, { ok: true }>['value'];
const fileSchemas: { [K in FileMethod]: { output: z.ZodType<FileReply<K>> } } = mirrorFileContract;
export class ICloud implements MirrorCatalog, VaultFiles {
  readonly desktopNoteReauthorizes = true as const;
  readonly localReceiptWrites?: true;
  private filesystem?: FilesystemVault;
  private desktopRunner?: DesktopLinks;
  private configuration?: Configuration;
  private launch?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private stopping = new AbortController();
  private admission?: { identity: string; completed: Promise<void> };
  private checking?: Promise<Catalog>;
  private roots = new Map<string, Awaited<ReturnType<FilesystemVault['desktopRoot']>>>();
  private startFailed = false;
  private pauseStartup = false;
  private readonly installStop = new AbortController();

  constructor(private sdk: BbPluginApi['sdk'], private diagnose: Diagnose, private ledger?: LocalReceipts,
    private parser: NoteParser = new MarkdownNotes(), private setup?: DesktopConfiguration, private managed?: ManagedDesktop,
    private bindingLost: (vaultId: string) => void = () => {}) {
    if (ledger) {
      this.localReceiptWrites = true;
      this.filesystem = new FilesystemVault(this.directory.bind(this), this.directoryGrant.bind(this), ledger, diagnose,
        row => this.push(row), (id, revision, signal) => this.request('mirrorWriteCheck', { mirrorId: id, revision }, false, signal),
        this.assertSelected.bind(this));
      const binaries = setup?.binaries ?? managed?.binaries;
      if (binaries) this.desktopRunner = new DesktopLinks(binaries, diagnose, !!managed);
    }
  }
  private forgetRoot(vaultId: string) {
    const hadRoot = this.roots.delete(vaultId);
    this.bindingLost(vaultId);
    if (hadRoot && this.desktopRunner?.activeVaultId === vaultId)
      void this.desktopRunner.reset().catch(() => this.diagnose('desktop_cleanup', 'unavailable'));
  }
  cloudWriteReady(mirrorId: string) { return this.filesystem?.cloudWriteReady(mirrorId) ?? false; }
  async conflictPaths(mirrorId: string, revision: number, signal?: AbortSignal) {
    const catalog = await this.snapshot();
    const source = catalog.sources.find(source => source.id === mirrorId);
    if (!source?.local.available || source.preserveConflicts) return [];
    const mode = catalog.filesystem?.[mirrorId];
    if (mode === 'legacy_conflict') {
      const conflicts = await this.request('fileScanConflicts', { mirrorId, revision }, false, signal);
      return conflicts.map(c => c.path);
    }
    return mode === 'ready' && this.filesystem ? this.filesystem.conflictPaths(mirrorId, revision, signal) : [];
  }

  async conflictVersions(mirrorId: string, revision: number, path: string) {
    return this.route(mirrorId, files => files.conflictVersions(mirrorId, revision, path), async () => {
      const [c] = await this.request('fileScanConflicts', { mirrorId, revision, path }, false);
      if (!c) return null;
      validateNotePath(path);
      const local = await this.readFile(mirrorId, revision, path);
      const incoming = await this.readFile(mirrorId, revision, path, c.token);
      if (!('text' in local) || !('text' in incoming) || local.hash !== c.logicalHash || incoming.hash !== c.incomingHash)
        throw new VaultError('conflict');
      return { token: c.token, local: { text: local.text, hash: local.hash, modifiedMs: c.localModifiedMs },
        icloud: { text: incoming.text, hash: incoming.hash, modifiedMs: c.incomingModifiedMs } };
    });
  }

  keepNewest(mirrorId: string, revision: number, path: string) {
    return this.route(mirrorId, files => files.keepNewest(mirrorId, revision, path), async () => { throw new VaultError('unsupported'); });
  }

  // Tell iCloud which path changed so it can send it now. Not awaited: if
  // iCloud is busy or the call fails, the next sync scan sends the change.
  private push(row: LocalReceipt) {
    if (row.kind !== 'save') return; // Bisync assesses renames and conflict resolutions together.
    const change = { kind: 'write' as const, path: row.physicalPath ?? row.path, hash: row.hash,
      baseHash: row.previousHash, operationId: row.operationId };
    void this.sdk.plugins.callRpc({ pluginId: 'icloud', method: 'pushChange', input: { mirrorId: row.mirrorId, change },
      outputSchema: z.null(), signal: AbortSignal.timeout(5000) }).catch(() => {});
  }

  // Connected vaults the conflict sweeper may visit, with the direct filesystem access it uses.
  conflictAccess() {
    const configuration = this.configuration;
    return { vault: this.filesystem, targets: this.filesystem && configuration
      ? configuration.vaultIds.map(mirrorId => ({ mirrorId, revision: configuration.revision })) : [] };
  }

  cancelInstallation() {
    this.installStop.abort();
  }

  async stop() {
    this.cancelInstallation();
    this.stopping.abort();
    clearTimeout(this.timer);
    await this.desktopRunner?.stop();
    await this.launch;
    await this.managed?.drain();
  }

  desktopConfiguration(value: Configuration) {
    if (this.configuration?.revision === value.revision) return;
    const removed = this.configuration?.vaultIds.some(id => !value.vaultIds.includes(id));
    this.configuration = value;
    this.roots.clear();
    this.pauseStartup = false;
    this.startFailed = false;
    if (removed) {
      void this.desktopRunner?.reset().catch(() => this.diagnose('desktop_cleanup', 'unavailable'));
    }
    this.startDesktop();
  }

  desktopStatus(): DesktopStatus {
    const mode = this.managed ? 'managed' : 'manual';
    if (!this.setup || (this.setup.vaultId && this.configuration?.vaultIds.length && !this.configuration.vaultIds.includes(this.setup.vaultId))) return { mode, state: 'configuration_needed' };
    if (this.managed && this.managed.state !== 'installed' && this.managed.state !== 'pending')
      return { mode, state: this.managed.state };
    const state = this.desktopRunner?.running ? 'ready' : this.startFailed ? 'start_failed' :
      this.configuration?.vaultIds.length ? 'starting' : 'pending';
    return { mode, state };
  }

  retryDesktop() {
    this.managed?.retry();
    this.pauseStartup = false;
    this.startFailed = false;
    this.startDesktop();
  }

  private startDesktop() {
    const state = this.configuration;
    if (!this.desktopRunner || !state?.vaultIds.length || this.stopping.signal.aborted ||
        this.launch || this.managed?.failed || this.pauseStartup) return;
    if (this.setup?.vaultId && !state.vaultIds.includes(this.setup.vaultId)) return;
    clearTimeout(this.timer);
    this.launch = (async () => {
      const catalog = await this.snapshot();
      const available = (id: string) => catalog.compatible && catalog.filesystem?.[id] === 'ready' &&
        catalog.sources.some(source => source.id === id && source.local.available);
      const active = this.desktopRunner?.activeVaultId;
      const id = this.setup?.vaultId ?? (active && state.vaultIds.includes(active) && available(active) ? active : state.vaultIds.find(available));
      if (!id || !available(id)) throw new VaultError('source_unavailable');
      await this.admitConfiguration(state);
      await this.desktop(id, state.revision, { kind: 'start' }, this.stopping.signal);
    })().catch(error => {
      if (this.configuration?.revision === state.revision) {
        this.startFailed = true;
        // A host launch failure needs operator action. Continue observing transient source availability.
        if (error instanceof VaultError && ['unavailable', 'desktop_timeout', 'desktop_restricted', 'desktop_reply', 'unsupported', 'invalid_path'].includes(error.category))
          this.pauseStartup = true;
      }
      if (!this.stopping.signal.aborted && !(error instanceof VaultError && error.diagnosticReported))
        this.diagnose('desktop_start', error instanceof VaultError ? error.category : 'unavailable');
    }).finally(() => {
      this.launch = undefined;
      if (this.stopping.signal.aborted || this.managed?.failed) return;
      if (this.configuration?.revision !== state.revision) { this.startDesktop(); return; }
      if (this.pauseStartup) return;
      this.timer = setTimeout(() => this.startDesktop(), this.desktopRunner?.running ? 30_000 : 5_000);
      this.timer.unref();
    });
  }

  private async desktopAccess(vaultId: string, revision: number, signal?: AbortSignal, trace?: InventoryTrace) {
    const filesystem = this.filesystem, runner = this.desktopRunner;
    if (!filesystem || !runner || !this.setup || (this.setup.vaultId && this.setup.vaultId !== vaultId)) throw new VaultError('desktop_setup',
      'Configure Obsidian Desktop and select this connected vault.');
    const lifetime = AbortSignal.any([this.stopping.signal, ...(signal ? [signal] : [])]);
    let request = AbortSignal.any([lifetime, AbortSignal.timeout(40_000)]);
    const check = () => {
      if (request.aborted) throw new VaultError('cancelled');
      if (this.configuration?.revision !== revision || !this.configuration.vaultIds.includes(vaultId)) throw new VaultError('not_connected');
    };
    check();
    const root = this.roots.get(vaultId) ?? await filesystem.desktopRoot(vaultId, revision, this.setup.root, request).catch(error => {
      if (error instanceof VaultError && error.access === 'binding_changed') this.forgetRoot(vaultId);
      throw error;
    });
    check();
    this.roots.set(vaultId, root);
    if (this.managed && this.managed.state !== 'installed') {
      trace?.enter('desktop_start');
      await this.managed.ensure(this.installStop.signal, lifetime);
      request = AbortSignal.any([lifetime, AbortSignal.timeout(40_000)]);
      check();
    }
    const relative = (path: string) => {
      validateRelativePath(path);
      if (root.prefix && !path.startsWith(root.prefix + '/')) throw new VaultError('invalid_path');
      return root.prefix ? path.slice(root.prefix.length + 1) : path;
    };
    const inMirror = (path: string) => validateRelativePath(root.prefix ? root.prefix + '/' + path : path);
    const run = async (operation: DesktopLinkOperation, before?: () => Promise<void>) => {
      try {
        const result = await filesystem.desktopRun(vaultId, revision, root, runner, operation, request, check, before, trace);
        return 'value' in result ? result.value : undefined;
      } catch (error) {
        if (error instanceof VaultError && error.access === 'binding_changed') this.forgetRoot(vaultId);
        throw error;
      }
    };
    return { relative, inMirror, root, filesystem, run };
  }

  async desktop(vaultId: string, revision: number, operation: DesktopLinkOperation, signal?: AbortSignal) {
    const { relative, inMirror, run } = await this.desktopAccess(vaultId, revision, signal);
    switch (operation.kind) {
    case 'start': return run(operation);
    case 'backlinks': {
      const rows = z.array(z.object({ file: z.string() })).max(10000).parse(await run({ ...operation, path: relative(operation.path) }));
      return rows.map(row => validateNotePath(inMirror(row.file)));
    }
    case 'search': return z.array(z.object({ file: z.string(), matches: z.array(z.object({ line: z.number().int().positive(), text: z.string() })) }))
      .max(10001).parse(await run(operation)).map(row => ({ ...row, file: validateNotePath(inMirror(row.file)) }));
    case 'tasks': {
      const rows = z.array(z.object({ file: z.string(), line: z.coerce.number().int().positive(), text: z.string(), status: z.string().min(1).max(2) })).max(10000)
        .parse(await run(operation.path ? { ...operation, path: relative(operation.path) } : operation));
      return rows.map(row => ({ ...row, file: validateNotePath(inMirror(row.file)) }));
    }
    default: throw new VaultError('unsupported');
    }
  }

  async desktopNote(vaultId: string, revision: number, path: string, signal?: AbortSignal) {
    const { relative, run } = await this.desktopAccess(vaultId, revision, signal);
    const text = await run({ kind: 'eval', code: `(async () => {
      const file = app.vault.getAbstractFileByPath(${JSON.stringify(relative(path))});
      return file?.extension === "md" ? JSON.stringify(await app.vault.read(file)) : null;
    })()` });
    if (text === null) throw new VaultError('missing');
    if (typeof text !== 'string') throw new VaultError('desktop_reply');
    return text;
  }

  async desktopTargets(vaultId: string, revision: number, path: string, links: string[], signal?: AbortSignal) {
    const { relative, inMirror, root, run } = await this.desktopAccess(vaultId, revision, signal);
    const query = JSON.stringify({ links, source: relative(path), prefix: root.prefix });
    const output = await run({ kind: 'eval', code: `(() => {
      const {links, source, prefix} = ${query};
      const files = app.vault.getFiles();
      const parent = p => p.includes("/") ? p.slice(0,p.lastIndexOf("/")) : "";
      const normalized = p => {
        const parts = [];
        for (const part of p.split("/")) {
          if (part === "..") {
            if (!parts.length) return null;
            parts.pop();
          } else if (part && part !== ".") parts.push(part);
        }
        return parts.join("/");
      };
      return links.map(link => {
        if (!link) return {status:"resolved",target:source};
        if (prefix && link.startsWith(prefix + "/")) link = link.slice(prefix.length+1);
        const relative = link.startsWith("./") || link.startsWith("../");
        const name = normalized(relative ? parent(source)+"/"+link : link);
        if (!name) return {status:"missing"};
        const variants = [name.toLowerCase(), name.toLowerCase()+".md"];
        const resolve = rows => rows.length === 1 ? {status:"resolved",target:rows[0].path} :
          {status:"ambiguous",candidates:rows.slice(0,20).map(f=>f.path)};
        const exact = files.filter(f=>variants.includes(f.path.toLowerCase()));
        if (exact.length) return resolve(exact);
        if (link.startsWith("/") || relative) return {status:"missing"};
        const suffix = files.filter(f=>variants.some(v=>f.path.toLowerCase().endsWith("/"+v)));
        const near = suffix.filter(f=>parent(f.path) === parent(source));
        if (near.length) return resolve(near);
        if (suffix.length > 1) return resolve(suffix);
        const target = app.metadataCache.getFirstLinkpathDest(link,source)?.path;
        return target ? {status:"resolved",target} : {status:app.metadataCache.isCacheClean()?"missing":"incomplete"};
      });
    })()` });
    return z.array(z.object({ status: z.enum(['resolved', 'ambiguous', 'missing', 'incomplete']),
      target: z.string().optional(), candidates: z.array(z.string()).max(20).optional() }))
      .length(links.length).parse(output).map(res => ({ status: res.status,
        ...(res.target ? { target: inMirror(res.target) } : {}), ...(res.candidates ? { candidates: res.candidates.map(inMirror) } : {}) }));
  }

  async inventoryRevision(vaultId: string, folders: string[], revision: number, signal?: AbortSignal) {
    const catalog = await this.snapshot();
    if (usesGuardedFiles(catalog, vaultId)) return null;
    const { relative, run } = await this.desktopAccess(vaultId, revision, signal);
    const scope = [...new Set(folders.map(relative))].sort();
    const value = await run({ kind: 'eval', code: inventoryWatchProbe(scope, randomUUID()) });
    return z.object({ revision: z.string().regex(/^[a-f0-9-]{36}:\d{1,16}$/).nullable() }).strict().parse(value).revision;
  }

  async vaultInventory(input: InventoryInput, revision: number, signal?: AbortSignal, trace?: InventoryTrace, freshCatalog?: Promise<Catalog>): Promise<Inventory> {
    trace?.enter('local_access');
    const catalog = await (freshCatalog ?? this.snapshot());
    if (usesGuardedFiles(catalog, input.vaultId)) {
      if (trace) trace.path = 'guarded_scan';
      return this.guardedInventory(input, revision, signal, trace);
    }
    if (trace) trace.path = 'desktop';
    const { relative, inMirror, root, run } = await this.desktopAccess(input.vaultId, revision, signal, trace);
    trace?.enter('local_access');
    const prefix = input.root === root.prefix ? '' : input.root ? relative(input.root) : '';
    const folders = input.folders?.map(folder => folder === root.prefix ? '' : relative(folder));
    const metadataFolders = input.metadataFolders?.map(folder => folder === root.prefix ? '' : relative(folder));
    if (folders?.length === 0) {
      await run({ kind: 'start' });
      return { notes: [], folders: [], incomplete: false };
    }
    const criteria = JSON.stringify({ prefix, folders, metadataFolders, metadataDepth: input.metadataDepth, fields: input.fields, tags: input.tags ?? false });
    const output = await run({ kind: 'eval', code: String.raw`(async () => {
      const { prefix, folders, metadataFolders, metadataDepth, fields, tags } = ${criteria};
      const within = (p, r) => !r || p === r || p.startsWith(r + "/");
      const visible = () => app.vault.getAllLoadedFiles().filter(file =>
        (file.extension === "md" || Array.isArray(file.children)) && within(file.path, prefix) &&
        (!folders || folders.some(folder => within(file.path, folder))));
      const scopes = metadataFolders ?? [prefix];
      const selected = path => scopes.some(folder => within(path, folder) &&
        (metadataDepth === undefined || path === folder || path.slice(folder ? folder.length + 1 : 0).split("/").length <= metadataDepth));
      const files = visible();
      const signature = files.map(file => file.path).sort().join("\n");
      const reasons = new Set();
      if (files.length > 10000) reasons.add("entry_limit");
      const notes = [], directories = [];
      const unknown = [], parents = new Map();
      for (const file of files.slice(0, 10000)) {
        const {path} = file;
        if (path === "/") continue;
        const includeMetadata = selected(path);
        if (includeMetadata && (fields.length || metadataFolders)) {
          const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          let children = parents.get(parent);
          if (!children) parents.set(parent, children = new Set());
          children.add(path);
        }
        if (Array.isArray(file.children)) {
          directories.push(path);
          if ((fields.length || metadataFolders) && selected(path + "/note.md") && !parents.has(path)) parents.set(path, new Set());
        } else {
          const cache = includeMetadata ? app.metadataCache.getFileCache(file) : null;
          const fm = cache?.frontmatter;
          const properties = Object.fromEntries(fields.filter(key => fm && Object.hasOwn(fm, key)).map(key => [key, fm[key]]));
          const row = { path, properties, malformed: false };
          if (tags) {
            row.tags = [...(cache?.tags ?? []).map(t => t.tag), ...(Array.isArray(fm?.tags) ? fm.tags : typeof fm?.tags === "string" ? [fm.tags] : [])].filter(t => typeof t === "string");
          }
          if (includeMetadata && !fm && fields.length) unknown.push([file, row]);
          notes.push(row);
        }
      }
      // Directory listings verify visible endpoint names in one call per
      // relevant parent. They also expose a name added ahead of Desktop's watcher.
      const missing = new Set();
      const groups = [...parents];
      for (let i = 0; i < groups.length; i += 32) {
        await Promise.all(groups.slice(i, i + 32).map(async ([parent, expected]) => {
          try {
            const listing = await app.vault.adapter.list(parent);
            const actual = new Set([...listing.folders, ...listing.files.filter(path => path.endsWith(".md"))]
              .filter(path => within(path, prefix) && selected(path) && (!folders || folders.some(folder => within(path, folder))) &&
                !path.split("/").some(part => part.startsWith("."))));
            for (const path of expected) if (!actual.has(path)) { missing.add(path); reasons.add("directory_mismatch"); }
            for (const path of actual) if (!expected.has(path)) reasons.add("directory_mismatch");
          } catch {
            for (const path of expected) missing.add(path);
            if (expected.size) reasons.add("directory_listing_failed");
          }
        }));
      }
      // Desktop represents invalid YAML and absent properties the same way.
      // Verify only the selected notes with missing cached frontmatter.
      for (let i = 0; i < unknown.length; i += 64) {
        await Promise.all(unknown.slice(i, i + 64).map(async ([file, row]) => {
          if (missing.has(row.path)) return;
          try {
            const text = await app.vault.cachedRead(file);
            if (/^(?:\uFEFF)?---(?:\r?\n|$)/.test(text)) {
              const closing = /^---[ \t]*\r?$/m.exec(text.slice(text.indexOf("\n") + 1));
              if (!closing || closing.index > 32768) row.malformed = true;
              else row.frontmatter = text.slice(0, text.indexOf("\n") + 1 + closing.index + closing[0].length);
            }
          } catch { row.malformed = true; reasons.add("note_read_failed"); }
        }));
      }
      if (!reasons.size && signature !== visible().map(f => f.path).sort().join("\n")) reasons.add("visible_changed");
      return {
        notes: notes.filter(row => !missing.has(row.path)), folders: directories.filter(path => !missing.has(path)),
        incomplete: reasons.size > 0, reasons: [...reasons],
      };
    })()` });
    trace?.enter('inventory');
    const parsed = z.object({ notes: z.array(z.object({ path: z.string(), properties: z.record(z.string(), z.unknown()),
      malformed: z.boolean(), frontmatter: z.string().max(33000).optional(), tags: z.array(z.string()).max(1000).optional() })).max(10000),
      folders: z.array(z.string()).max(10000), incomplete: z.boolean(),
      reasons: z.array(z.enum(desktopPartialReasons)).max(desktopPartialReasons.length).optional() }).parse(output);
    for (const reason of parsed.reasons ?? []) trace?.reasons.add(reason);
    return {
      notes: parsed.notes.map(({ path, properties, malformed, frontmatter, tags }) => ({
        path: validateNotePath(inMirror(path)), properties,
        malformed: malformed || (!!frontmatter && this.parser.frontmatter(frontmatter).warnings.length > 0),
        ...(tags ? { tags } : {}),
      })),
      folders: [...(root.prefix && !prefix ? [root.prefix] : []), ...parsed.folders.map(inMirror)],
      incomplete: parsed.incomplete,
    };
  }

  private async guardedInventory(input: InventoryInput, revision: number, signal?: AbortSignal, trace?: InventoryTrace): Promise<Inventory> {
    const { vaultId, fields, tags, text } = input;
    trace?.reasons.add('guarded_scan');
    const { roots, incomplete: rootsIncomplete } = await this.vaultRoots(vaultId, revision);
    if (rootsIncomplete) trace?.reasons.add('roots_partial');
    const selected = this.setup?.root ?? this.roots.get(vaultId)?.prefix ?? (roots.length === 1 ? roots[0] : undefined);
    if (selected === undefined || !roots.includes(selected)) {
      trace?.reasons.add('root_unavailable');
      return { notes: [], folders: [], incomplete: true };
    }
    const within = (path: string, parent: string) => !parent || path === parent || path.startsWith(parent + '/');
    const root = input.root || selected;
    if (!within(root, selected)) {
      trace?.reasons.add('root_outside_vault');
      return { notes: [], folders: [], incomplete: true };
    }
    trace?.enter('inventory');
    const result: Inventory = { notes: [], folders: [], incomplete: true };
    const queue = [root];
    const started = Date.now();
    let total = 0;
    while (queue.length) {
      if (signal?.aborted) throw new VaultError('cancelled');
      if (total >= 10_000) { trace?.reasons.add('entry_limit'); break; }
      if (Date.now() - started > 10_000) { trace?.reasons.add('time_limit'); break; }
      const folder = queue.shift()!;
      if (input.folders && !input.folders.some(scope => within(folder, scope) || within(scope, folder))) continue;
      const { entries, incomplete } = await this.children(vaultId, revision, folder);
      total += entries.length + 1;
      if (!input.folders || input.folders.some(scope => within(folder, scope))) result.folders.push(folder);
      if (incomplete) trace?.reasons.add('children_partial');
      for (const entry of entries) {
        if (signal?.aborted) throw new VaultError('cancelled');
        if (entry.name.startsWith('.')) { trace?.reasons.add('hidden_entry'); continue; }
        const path = folder ? folder + '/' + entry.name : entry.name;
        if (entry.kind === 'directory') { queue.push(path); continue; }
        if (input.folders && !input.folders.some(scope => within(path, scope))) continue;
        const metadata = (input.metadataFolders ?? [root]).some(scope => within(path, scope) &&
          (input.metadataDepth === undefined || path.slice(scope ? scope.length + 1 : 0).split('/').length <= input.metadataDepth));
        const row: Inventory['notes'][number] = { path, properties: {}, malformed: false };
        if (text || metadata && (fields.length || tags)) {
          if (Date.now() - started > 10_000) { trace?.reasons.add('time_limit'); break; }
          try {
            const note = await this.read(vaultId, revision, path);
            if (metadata && (fields.length || tags)) {
              const parsed = this.parser.parse(note.text);
              row.properties = Object.fromEntries(fields.filter(key => Object.hasOwn(parsed.properties, key)).map(key => [key, parsed.properties[key]]));
              row.malformed = parsed.warnings.includes('properties_unsupported');
              if (tags) row.tags = [...parsed.tags.map(tag => tag.tag), ...(Array.isArray(parsed.properties.tags) ? parsed.properties.tags.filter(tag => typeof tag === 'string') : [])];
            }
            if (text) {
              const lines = note.text.split('\n');
              const index = lines.findIndex(line => line.includes(text));
              if (index >= 0) row.match = { line: index + 1, text: lines[index]!.slice(0, 240) };
            }
          } catch { trace?.reasons.add('note_read_failed'); continue; }
        }
        result.notes.push(row);
      }
    }
    // Traversal uses separately checked reads while the filesystem can change.
    // GTD and search must not treat this fallback as a stable full inventory.
    return result;
  }

  async desktopCommit(input: Parameters<VaultFiles['commit']>[0], previous: string, signal?: AbortSignal) {
    // Task and single-property changes are contiguous. Keep unchanged text out of argv.
    const updated = input.text;
    let start = 0, end = previous.length, updatedEnd = updated.length;
    while (start < Math.min(end, updatedEnd) && previous[start] === updated[start]) start++;
    while (end > start && updatedEnd > start && previous[end - 1] === updated[updatedEnd - 1]) {
      end--;
      updatedEnd--;
    }
    const { relative, run, filesystem } = await this.desktopAccess(input.mirrorId, input.revision, signal);
    const args = JSON.stringify({ path: relative(input.path), expectedHash: input.expectedHash, start, end, replacement: updated.slice(start, updatedEnd) });
    const operation = { kind: 'write' as const, code: `(async () => {
      const {path, expectedHash, start, end, replacement} = ${args};
      const {createHash} = require("node:crypto");
      const file = app.vault.getAbstractFileByPath(path);
      if (file?.extension !== "md") return false;
      const mismatch = new Error();
      try {
        await app.vault.process(file, text => {
          if (file.path !== path || createHash("sha256").update(text, "utf8").digest("hex") !== expectedHash) throw mismatch;
          return text.slice(0, start) + replacement + text.slice(end);
        });
        if (file.path !== path) throw new Error();
        return true;
      } catch (cause) {
        if (cause === mismatch) return false;
        throw cause;
      }
    })()` };
    if (Buffer.byteLength('code=' + operation.code) > 100_000)
      throw new VaultError('capacity', 'Use a smaller change for a Desktop task or single-property edit.');
    return filesystem.desktopCommit(input, before => run(operation, before), signal);
  }

  async projectMoveEvidence(input: Parameters<NonNullable<VaultFiles['projectMoveEvidence']>>[0], revision: number, signal?: AbortSignal) {
    const { vaultId } = input;
    const { relative, inMirror, root, run, filesystem } = await this.desktopAccess(vaultId, revision, signal);
    const path = relative(input.path);
    const steps = input.steps.map(step => ({ ...step, path: relative(step.path), destination: relative(step.destination) }));
    const pair = input.pair && { path: relative(input.pair.path), destination: relative(input.pair.destination) };
    const paths = [path, ...steps.flatMap(step => [step.path, step.destination]), ...(pair ? [pair.path, pair.destination] : [])];
    if (paths.some(path => path !== path.normalize('NFC'))) throw new VaultError('unsupported');
    if (pair && (!pair.path.endsWith('.md') || !pair.destination.endsWith('.md') || pair.path === pair.destination ||
        (path !== pair.path && path !== pair.destination) || steps.some(step => step.kind === 'note'
          ? step.path !== pair.path || step.destination !== pair.destination
          : step.path !== pair.path.slice(0, -3) || step.destination !== pair.destination.slice(0, -3)))) throw new VaultError('invalid_path');
    try {
      const before = await filesystem.projectMoveTree(root, signal);
      const proof = await projectMoveEvidence(before, path, steps, this.parser,
        code => run({ kind: 'eval', code }), root.prefix,
        (source, links) => this.desktopTargets(vaultId, revision, inMirror(source), links, signal), input.deferUntil, pair);
      const savedRevision = input.saveOperationId && await filesystem.projectMoveSavedRevision(
        vaultId, revision, input.path, input.saveOperationId, before, path, !!pair);
      if ((await filesystem.projectMoveTree(root, signal)).revision !== before.revision) throw new VaultError('conflict');
      return { ...proof, ...(savedRevision && { savedRevision }) };
    } catch (error) {
      // The filesystem checks run outside Desktop's binding check.
      if (error instanceof VaultError && error.access === 'binding_changed' && this.roots.get(vaultId) === root)
        this.forgetRoot(vaultId);
      throw error;
    }
  }

  async movePath(input: PathMove, revision: number, signal?: AbortSignal) {
    const { relative, root, run, filesystem } = await this.desktopAccess(input.vaultId, revision, signal);
    const operation = { kind: 'move' as const, path: relative(input.path), destination: relative(input.destination),
      ...(input.expectedTree && { checked: true as const }) };
    return filesystem.movePath(input, revision, before => run(operation, before), signal,
      input.expectedTree ? async () => (await filesystem.projectMoveTree(root, signal)).revision : undefined);
  }

  async gtdMoveOrigin(vaultId: string, revision: number, operationId: string) {
    return await this.filesystem?.gtdMoveOrigin(vaultId, revision, operationId) ?? null;
  }

  async moveReceipt(vaultId: string, revision: number, operationId: string) {
    const local = await this.filesystem?.moveReceipt(vaultId, revision, operationId);
    if (local) return local;
    const legacy = await this.call('fileMoveReceipts', { mirrorId: vaultId, revision, operationId });
    const row = legacy[0];
    return row?.path.endsWith('.md') && row.destination.endsWith('.md')
      ? { vaultId, path: row.path, destination: row.destination, operationId, outcome: row.outcome } : null;
  }

  async checkLocalReplay(mirrorId: string, revision: number, operationId: string, signal: AbortSignal) {
    const ledger = this.ledger;
    if (!ledger || operationId !== operationId.toLowerCase() || !z.uuidv7().safeParse(operationId).success)
      throw new VaultError('uncertain');
    const issued = Number.parseInt(operationId.slice(0, 8) + operationId.slice(9, 13), 16);
    const age = Date.now() - issued;
    // Legacy save receipts may be pruned after the UUIDv7 retention window.
    if (age < -300_000 || age >= 30 * 86_400_000) throw new VaultError('operation_expired');
    const catalog = await this.snapshot({ fresh: true, signal });
    if (catalog.filesystem?.[mirrorId] !== 'ready') throw new VaultError('uncertain');
    await ledger.run(async () => {
      // Look up the ID globally in the local ledger, including unresolved
      // intents and operations still publishing under the ledger lock.
      if (ledger.get(operationId)) throw new VaultError('uncertain');
      // The directory grant fences legacy canonical writers in iCloud. A
      // ready catalog alone cannot rule out a write already entering there.
      await this.directoryGrant(mirrorId, revision, signal);
      const saves = await this.request('fileReceipts', { mirrorId, revision, operationId, limit: 1 }, false, signal);
      const moves = await this.request('fileMoveReceipts', { mirrorId, revision, operationId }, false, signal);
      if (saves.length || moves.length) throw new VaultError('uncertain');
      if (Date.now() - issued >= 30 * 86_400_000) throw new VaultError('operation_expired');
    }, signal);
  }

  snapshot(options?: { fresh: true; signal?: AbortSignal }): Promise<Catalog> {
    if (options?.fresh) return this.checkCatalog(options.signal);
    return this.checking ??= this.checkCatalog().finally(() => { this.checking = undefined; });
  }

  desktopSnapshot(signal?: AbortSignal) {
    return this.checkCatalog(signal, true);
  }

  private async checkCatalog(signal?: AbortSignal, direct = false): Promise<Catalog> {
    try {
      if (!direct) {
        const plugins = await this.sdk.plugins.list();
        if (signal?.aborted) throw new VaultError('cancelled');
        const plugin = plugins.plugins.find(p => p.id === 'icloud');
        if (!plugin?.enabled || plugin.status !== 'running') {
          if (!plugin) return unavailable('missing', 'Install iCloud from Plugins, then open its settings.');
          if (!plugin.enabled) return unavailable('disabled', 'Enable iCloud in Plugins.');
          return unavailable(plugin.status === 'error' ? 'icloud_error' : 'starting', 'Open iCloud settings and check its startup status.');
        }
      }
      const state = await this.sdk.plugins.callRpc({ pluginId: 'icloud', method: 'status', input: null, outputSchema: status, signal });
      if (signal?.aborted) throw new VaultError('cancelled');
      const filesystem = state.mirrorAccessVersion === 3 ? Object.fromEntries(state.mirrors.map(m => [m.id, m.filesystem ?? 'unavailable'])) : undefined;
      const catalog: Catalog = { orphanedConflictAccessVersion: state.orphanedConflictAccessVersion, filesystem, search: { version: 1, available: !!this.desktopRunner?.running, reason: this.desktopRunner?.running ? null : 'unavailable' }, setup: 'ready', nextAction: null, connected: state.connected, compatible: state.mirrorFileAccessVersion === 1,
        sources: state.mirrors.map(m => ({ id: m.id, name: m.folder.name, initialized: m.initialized, enabled: m.enabled, cloudConnected: state.connected, phase: m.phase, lastSuccess: m.lastSuccess, failure: m.failure, ...(m.preserveConflicts ? { preserveConflicts: m.preserveConflicts } : {}), local: {
          available: !!m.local?.available && filesystem?.[m.id] !== 'unavailable',
          ...(m.local?.writeAccess ? { writeAccess: m.local.writeAccess } : {}),
          reason: m.local?.reason ?? null,
          pendingAgeMs: m.local?.pendingAgeMs ?? null,
          applicationBlocker: m.local?.applicationBlocker ?? null,
        } })) };
      if (catalog.compatible && state.mirrors.some(m => !m.local)) throw new Error('Invalid local capability');
      if (!catalog.compatible) return { ...catalog, setup: 'incompatible', nextAction: 'Update iCloud and Obsidian together for compatible vault access.' };
      for (const id of this.roots.keys()) {
        const source = catalog.sources.find(item => item.id === id);
        if (!source || source.local.reason === 'source_changed') this.forgetRoot(id);
      }
      if (!state.available) return { ...catalog, setup: 'host_prerequisite', nextAction: 'Ask the operator to check the host requirements shown in iCloud settings.' };
      if (!state.mirrors.length) return { ...catalog, setup: 'no_folder', nextAction: 'Choose a vault folder in iCloud settings.' };
      if (state.mirrors.some(m => !m.initialized && m.phase === 'running')) return { ...catalog, setup: 'initial_sync_running', nextAction: 'Wait for initial sync to finish in iCloud settings.' };
      if (state.mirrors.some(m => !m.initialized && m.phase === 'failed')) return { ...catalog, setup: 'initial_sync_failed', nextAction: 'Inspect the initial-sync failure in iCloud settings.' };
      if (!state.mirrors.some(m => m.initialized)) return { ...catalog, setup: 'sync_disabled', nextAction: 'Enable sync for the selected folder and finish initial sync.' };
      if (state.challenge) return { ...catalog, setup: 'apple_verification', nextAction: 'Finish Apple verification in iCloud settings; sound local notes remain accessible.' };
      if (!state.connected) return { ...catalog, setup: 'apple_disconnected', nextAction: 'Apple is disconnected; sound local notes remain accessible but cloud delivery is stopped.' };
      return catalog;
    } catch {
      if (!signal?.aborted) this.diagnose('catalog', 'unavailable');
      return unavailable('check_failed', 'Could not check iCloud. Keep your settings and choose Check again.');
    }
  }
  private async call<K extends FileMethod>(method: K, input: unknown, uncertain = false): Promise<FileValue<K>> {
    const catalog = await this.snapshot();
    if (!catalog.compatible) throw new VaultError(catalog.setup === 'incompatible' ? 'incompatible' : 'source_unavailable', catalog.nextAction ?? 'Check iCloud status.');
    // Configuration must remain removable and historical receipts inspectable
    // even when a source is blocked. Content access obeys current local safety.
    const mirrorId = (input as { mirrorId?: string }).mirrorId;
    if (mirrorId && method !== 'fileReceipts' && method !== 'fileMoveReceipts' && !catalog.sources.find(s => s.id === mirrorId)?.local.available) throw new VaultError('source_unavailable', 'Local note access is unavailable. Check this source in iCloud settings.');
    return this.request(method, input, uncertain);
  }
  private async directory(mirrorId: string, revision: number, signal?: AbortSignal): Promise<string> {
    this.assertSelected(mirrorId, revision);
    let value;
    try {
      value = await this.sdk.plugins.callRpc({ pluginId: 'icloud', method: 'mirrorDirectory',
        input: { mirrorId, revision }, outputSchema: directoryResult, signal });
    } catch (error) { throw this.directoryError(mirrorId, error, signal); }
    this.assertSelected(mirrorId, revision);
    return value.directory;
  }

  private assertSelected(mirrorId: string, revision: number) {
    if (this.stopping.signal.aborted || this.configuration &&
        (this.configuration.revision !== revision || !this.configuration.vaultIds.includes(mirrorId))) throw new VaultError('not_connected');
  }

  private async directoryGrant(mirrorId: string, revision: number, signal?: AbortSignal) {
    this.assertSelected(mirrorId, revision);
    let grant;
    try {
      grant = await this.sdk.plugins.callRpc({ pluginId: 'icloud', method: 'mirrorDirectoryGrant',
        input: { mirrorId, revision }, outputSchema: directoryGrantResult, signal });
    } catch (error) { throw this.directoryError(mirrorId, error, signal); }
    this.assertSelected(mirrorId, revision);
    return grant;
  }

  private directoryError(mirrorId: string, error: unknown, signal?: AbortSignal) {
    if (signal?.aborted) return new VaultError('cancelled');
    const detail = error instanceof experimental_PluginRpcCallError
      ? error.issues?.find(issue => issue.path?.length === 1 && issue.path[0] === 'mirrorAccess')
      : undefined;
    const reason = directoryRefusalReason.safeParse(detail?.message).data;
    const bindingChanged = reason === 'source_changed' || reason === 'invalid_selection';
    const category = reason === 'invalid_selection' ? 'not_connected' : reason === 'maintenance' || reason === 'busy' ? 'busy' : 'source_unavailable';
    const actions = {
      maintenance: 'iCloud maintenance has paused mirror access. Check maintenance status.',
      recovery_required: 'The mirror requires recovery. Check its recovery status in iCloud settings.',
      source_changed: 'The mirror source or directory identity changed. Check its binding in iCloud settings.',
      invalid_selection: 'Check the current connected folder selection.',
      busy: 'The mirror directory is busy. Wait for the current file operation to finish.',
      unavailable: 'iCloud could not authorize direct local access. Check the mirror in iCloud settings.',
    };
    if (bindingChanged) this.forgetRoot(mirrorId);
    this.diagnose('rpc', reason ?? category);
    return new VaultError(category, actions[reason ?? 'unavailable'], true, bindingChanged ? 'binding_changed' : 'temporary');
  }

  private async route<T>(mirrorId: string, local: (filesystem: FilesystemVault) => Promise<T>, legacy: () => Promise<T>, expectedLocal?: boolean) {
    const catalog = await this.snapshot();
    if (!catalog.compatible) throw new VaultError(catalog.setup === 'incompatible' ? 'incompatible' : 'source_unavailable', catalog.nextAction ?? 'Check iCloud status.');
    if (!catalog.sources.find(s => s.id === mirrorId)?.local.available) throw new VaultError('source_unavailable', 'Local note access is unavailable. Check this source in iCloud settings.');
    const localRoute = catalog.filesystem?.[mirrorId] === 'ready';
    if (expectedLocal !== undefined && expectedLocal !== localRoute)
      throw new VaultError('source_unavailable', 'Local access changed. Inspect the source before preparing a new operation.');
    if (!localRoute) return legacy();
    if (!this.filesystem) throw new VaultError('source_unavailable');
    try { return await local(this.filesystem); }
    catch (error) {
      if (error instanceof VaultError && error.access === 'binding_changed') this.forgetRoot(mirrorId);
      throw error;
    }
  }

  private async request<K extends FileMethod>(method: K, input: unknown, uncertain: boolean, signal?: AbortSignal): Promise<FileValue<K>> {
    if (signal?.aborted) throw new VaultError('cancelled');
    const contract = fileSchemas[method];
    try {
      const result = await this.sdk.plugins.callRpc({ pluginId: 'icloud', method, input: { ...(input as object), version: 1 }, outputSchema: contract.output, signal });
      if (!result.ok) {
        const retryableFence = method === 'mirrorWriteCheck' && result.category === 'busy' && signal !== undefined;
        if (!retryableFence) this.diagnose('rpc', result.category);
        throw new VaultError(result.category, result.nextAction, !retryableFence);
      }
      return result.value;
    } catch (e) {
      if (e instanceof VaultError) throw e;
      if (signal?.aborted) throw new VaultError('cancelled');
      this.diagnose('rpc', uncertain ? 'uncertain' : 'unavailable');
      throw new VaultError(uncertain ? 'uncertain' : 'unavailable', uncertain ? 'The mutation reply was lost. Inspect its scoped operation receipt; do not repeat the change.' : 'Check iCloud is updated and running, then choose Check again.', true);
    }
  }
  private configurationKey(value: Configuration) {
    return JSON.stringify([value.revision, [...value.vaultIds].sort()]);
  }

  private admitConfiguration(value: Configuration) {
    const identity = this.configurationKey(value);
    // iCloud persists a successful mirror admission revision. Its exact
    // directory grant rechecks that revision plus current local access.
    if (this.admission?.identity === identity) return this.admission.completed;
    const completed = this.request('mirrorConfigure', { revision: value.revision, mirrorIds: value.vaultIds }, false)
      .then(result => {
        if (result.revision !== value.revision) throw new VaultError('incompatible');
      }).catch(error => {
        if (this.admission?.completed === completed) this.admission = undefined;
        throw error;
      });
    this.admission = { identity, completed };
    return completed;
  }

  async configure(value: Configuration) {
    if (this.admission?.identity === this.configurationKey(value)) return this.admission.completed;
    const catalog = await this.snapshot();
    if (!catalog.compatible) throw new VaultError(catalog.setup === 'incompatible' ? 'incompatible' : 'source_unavailable', catalog.nextAction ?? 'Check iCloud status.');
    return this.admitConfiguration(value);
  }
  async backupVaultDirectory(vaultId: string, revision: number, root: string, signal?: AbortSignal) {
    const request = AbortSignal.any([this.stopping.signal, ...(signal ? [signal] : [])]);
    const check = () => {
      if (request.aborted) throw new VaultError('cancelled');
      if (this.configuration?.revision !== revision || !this.configuration.vaultIds.includes(vaultId)) throw new VaultError('not_connected');
    };
    check();
    const filesystem = this.filesystem;
    if (!filesystem) throw new VaultError('source_unavailable');
    const selected = await filesystem.desktopRoot(vaultId, revision, root, request);
    check();
    return { directory: selected.directory, rootDev: String(selected.dev), rootIno: String(selected.ino) };
  }
  vaultRoots(mirrorId: string, revision: number) {
    return this.route(mirrorId, files => files.vaultRoots(mirrorId, revision), async () => {
      const { directories, incomplete } = await this.request('mirrorFindDirectories', {
        mirrorId, revision, markerName: '.obsidian', exclude: ['.git', 'node_modules'],
      }, false);
      return { roots: directories, incomplete };
    });
  }
  children(mirrorId: string, revision: number, folder: string) {
    return this.route(mirrorId, files => files.children(mirrorId, revision, folder), async () => {
      const result = await this.request('mirrorChildren', { mirrorId, revision, folder: folder ? validateRelativePath(folder) : '' }, false);
      return {
        entries: result.entries.filter(entry => entry.kind === 'directory' || entry.name.endsWith('.md'))
          .map(entry => ({ name: entry.name, kind: entry.kind === 'directory' ? 'directory' as const : 'markdown' as const })),
        incomplete: result.incomplete,
      };
    });
  }
  private async readFile(mirrorId: string, revision: number, path: string, token?: string) {
    const result = await this.request('fileRead', {
      mirrorId, revision, path, ...(token === undefined ? {} : { selector: { version: 'incoming', token } }),
    }, false);
    if ('absent' in result && result.absent) return result;
    const { base64, ...version } = result;
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(base64, 'base64')); }
    catch { throw new VaultError('unsupported'); }
    if (text.includes('\0')) throw new VaultError('unsupported');
    return { ...version, text };
  }

  async read(mirrorId: string, revision: number, path: string, reportMissing = false) {
    validateNotePath(path);
    return this.route(mirrorId, files => files.read(mirrorId, revision, path, { reportMissing }), async () => {
      this.filesystem?.assertSettledPath(mirrorId, path);
      const note = await this.readFile(mirrorId, revision, path);
      this.filesystem?.assertSettledPath(mirrorId, path);
      if ('absent' in note && note.absent) throw new VaultError(reportMissing ? 'missing' : 'unavailable');
      return note;
    });
  }
  readAttachment(mirrorId: string, revision: number, path: string, signal?: AbortSignal) {
    return this.route(mirrorId, files => files.readAttachment(mirrorId, revision, path, signal),
      async () => { throw new VaultError('unsupported'); }, true);
  }
  createAttachment(input: Parameters<NonNullable<VaultFiles['createAttachment']>>[0], signal?: AbortSignal) {
    return this.route(input.mirrorId, files => files.createAttachment(input, signal),
      async () => { throw new VaultError('unsupported'); }, true);
  }
  avatarDeliveryEvidence(input: Parameters<NonNullable<VaultFiles['avatarDeliveryEvidence']>>[0], signal?: AbortSignal) {
    return this.route(input.mirrorId, files => files.avatarDeliveryEvidence(input, signal),
      async () => { throw new VaultError('unsupported'); }, true);
  }
  resumeAvatarNote(input: Parameters<NonNullable<VaultFiles['resumeAvatarNote']>>[0], signal?: AbortSignal) {
    return this.route(input.mirrorId, files => files.resumeAvatarNote(input, signal),
      async () => { throw new VaultError('unsupported'); }, true);
  }
  async readIncoming(mirrorId: string, revision: number, path: string, token: string) {
    validateNotePath(path);
    return this.route(mirrorId, files => files.readIncoming(mirrorId, revision, path, token),
      async () => {
        const note = await this.readFile(mirrorId, revision, path, token);
        if ('absent' in note && note.absent) return note;
        return { ...note, absent: false as const };
      });
  }
  async readConflictLogical(mirrorId: string, revision: number, path: string, token: string) {
    validateNotePath(path);
    return this.route(mirrorId, files => files.readConflictLogical(mirrorId, revision, path, token), async () => {
      const inspect = () => this.request('fileInspectConflict', { mirrorId, revision, path }, false);
      const before = await inspect();
      if (before?.token !== token) throw new VaultError('conflict', 'Run exact-path status again.');
      const note = await this.readFile(mirrorId, revision, path);
      if ('absent' in note && note.absent) throw new VaultError('conflict', 'Run exact-path status again.');
      if (note.hash !== before.logicalHash || (await inspect())?.token !== token)
        throw new VaultError('conflict', 'Run exact-path status again.');
      return note;
    });
  }
  async inspect(mirrorId: string, revision: number, path: string) {
    validateNotePath(path);
    return this.route(mirrorId, files => files.inspect(mirrorId, revision, path), () => this.request('fileInspectConflict', { mirrorId, revision, path }, false));
  }
  inspectOrphan(mirrorId: string, revision: number, path: string) {
    return this.request('fileInspectOrphan', { mirrorId, revision, path }, false);
  }
  orphanAction(input: OrphanAction, signal?: AbortSignal) {
    if (signal?.aborted) throw new VaultError('cancelled');
    if (input.action === 'verify') return this.request('fileOrphanAction', input, false, signal);
    // Hold the Obsidian write ledger while the iCloud native turn protects
    // mirror files. Keep the receipt ID available if a reply is lost.
    return this.legacyWrite({ ...input, operationId: input.token }, async () => {
      try { return await this.request('fileOrphanAction', input, true, signal); }
      catch (error) {
        if (error instanceof VaultError && ['uncertain', 'cancelled', 'unavailable'].includes(error.category))
          throw new VaultError(error.category, 'Verify this cleanup with the same token, vault ID and note path before another attempt.', error.diagnosticReported);
        throw error;
      }
    });
  }
  private encodeFile<T extends { text?: string }>({ text, ...input }: T) {
    if (text === undefined) return input;
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_NOTE_BYTES || bytes.toString('utf8') !== text || text.includes('\0'))
      throw new VaultError('invalid_path');
    return { ...input, base64: bytes.toString('base64') };
  }

  private legacyWrite<T>(input: { mirrorId: string; path: string; operationId: string }, write: () => Promise<T>) {
    return this.filesystem ? this.filesystem.guardLegacyWrite(input.mirrorId, input.path, input.operationId, write) : write();
  }

  async commit(input: Parameters<VaultFiles['commit']>[0], signal?: AbortSignal) {
    validateNotePath(input.path);
    const { local, expectedNoteIdentity, ...request } = input;
    return this.route(input.mirrorId, files => files.commit({ ...request, expectedNoteIdentity }, signal),
      () => this.legacyWrite(request, () => this.request('fileCommit', this.encodeFile(request), true)), expectedNoteIdentity ? true : local);
  }
  async resolve(input: Parameters<VaultFiles['resolve']>[0], signal?: AbortSignal) {
    validateNotePath(input.path);
    const { local, ...request } = input;
    return this.route(input.mirrorId, files => files.resolve(request, signal), () => this.legacyWrite(request, () => this.request('fileResolveConflict', this.encodeFile(request), true)), local);
  }
  async statusPending(vaultIds: string[], filter: Parameters<NonNullable<VaultFiles['statusPending']>>[1], markers: PendingOperation[]): Promise<PendingStatus> {
    const result = await this.filesystem?.statusPending(vaultIds, filter, markers);
    if (!result) return { rows: [], count: 0, knownLegacy: [], settledLegacy: [] };
    return { ...result, rows: result.rows.flatMap(row => row.kind === 'move' ? [] : [row]) };
  }

  async receiptRecovery(input: RecoveryInput, scope: { vaultIds: string[]; revision: number; pending?: PendingOperation[] },
    owner: string, authorize: (id: string) => void) {
    if (!this.filesystem) throw new VaultError('unsupported');
    if (input.action === 'list') return this.filesystem.recoveryPage(scope.vaultIds, scope.pending ?? [], input.after);
    const result = await this.filesystem.recovery(input, scope, owner, authorize);
    if (result.status === 'unknown_operation' && scope.pending?.some(row => row.operationId === input.operationId && scope.vaultIds.includes(row.vaultId)))
      return { operationId: input.operationId, status: 'review', blocker: 'legacy_receipt_requires_exact_status' };
    return result;
  }

  recoveryHasWork(scope: { vaultIds: string[]; pending?: PendingOperation[] }) {
    if (!this.filesystem) throw new VaultError('unsupported');
    return this.filesystem.recoveryHasWork(scope.vaultIds, scope.pending ?? []);
  }

  // Unlike status(), this path never reconciles a receipt or reads the note.
  async actionSaveReceipt(operationId: string, scope: { vaultIds: string[]; revision: number; pending: PendingOperation[] }) {
    const { vaultIds, revision, pending } = scope;
    if (!vaultIds.length) return { receipt: null, coverage: 'no_connected_vault' as const };
    const entry = this.ledger?.get(operationId);
    if (entry) {
      const { row, dispatched } = entry;
      if (!vaultIds.includes(row.mirrorId) || row.kind !== 'save' || !row.path.endsWith('.md'))
        return { receipt: null, coverage: 'available' as const };
      const stage = row.outcome !== 'uncertain' ? 'terminal_receipt' as const
        : dispatched ? 'publication_dispatched' as const : 'intent_recorded' as const;
      return { receipt: { source: 'obsidian_ledger' as const, stage, outcome: row.outcome, at: row.at }, coverage: 'available' as const };
    }
    let unavailable = false;
    if (operationId === operationId.toLowerCase() && z.uuidv7().safeParse(operationId).success) {
      for (const mirrorId of vaultIds) {
        try {
          const rows = await this.call('fileReceipts', { mirrorId, revision, operationId, limit: 1 });
          const row = rows.find(row => row.kind === 'save' && row.operationId === operationId && row.mirrorId === mirrorId && row.path.endsWith('.md'));
          if (row?.kind === 'save') return { receipt: { source: 'icloud_receipt' as const, stage: 'terminal_receipt' as const,
            outcome: row.outcome, at: row.at }, coverage: 'available' as const };
        } catch { unavailable = true; }
      }
    }
    const marker = pending.find(row => row.operationId === operationId && row.kind === 'save' && vaultIds.includes(row.vaultId));
    return { receipt: marker ? { source: 'obsidian_pending' as const, stage: 'intent_recorded' as const,
      outcome: 'uncertain' as const, at: marker.at } : null, coverage: unavailable ? 'unavailable' as const : 'available' as const };
  }

  async receipts(input: Parameters<VaultFiles['receipts']>[0]): ReturnType<VaultFiles['receipts']> {
    if (input.path !== undefined) validateNotePath(input.path);
    const local = await this.filesystem?.receipts(input);
    // Legacy journals accept only lowercase UUIDv7. Other valid operation IDs
    // are local-only, even when there is no matching entry in the local ledger.
    if (input.operationId && (local?.known || input.operationId !== input.operationId.toLowerCase() ||
        !z.uuidv7().safeParse(input.operationId).success)) return local?.receipts ?? [];
    const legacy = (await this.call('fileReceipts', input)).filter(row => row.path.endsWith('.md'));
    return [...(local?.receipts ?? []), ...legacy].sort((a, b) => b.at.localeCompare(a.at)).slice(0, input.limit);
  }
}
