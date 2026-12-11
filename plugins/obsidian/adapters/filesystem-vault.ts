import type { Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import timers from 'node:timers/promises';
import { VaultError, WriteCheckBusy } from '../core/ports.ts';
import type { AttachmentWrite, AvatarDelivery, AvatarDeliveryEvidence, AvatarSaveEvidence, Diagnose, DesktopLinkOperation, PathMove, PathMoveReceipt, Receipt, Resolution, VaultFiles } from '../core/ports.ts';
import { digest, equivalent, identity, LocalNotes, validateNotePath, validateRelativePath, vaultScopeFingerprint } from './local-notes.ts';
import type { DirectoryGrant } from './local-notes.ts';
import { fileIdentity, LocalReceipts } from './local-receipts.ts';
import type { FileIdentity, LocalReceipt } from './local-receipts.ts';
import type { RecoveryCheck, RecoveryInput } from '../core/receipt-recovery.ts';
import type { DesktopLinks } from './desktop-links.ts';
import type { InventoryTrace } from '../core/inventory-trace.ts';

type Target = { mirrorId: string; revision: number; path: string };
const writeCheckDelays = [1000, 2000, 4000, 8000];
const writeCheckBudget = 16_000;
type DirectoryLookup = (mirrorId: string, revision: number, signal?: AbortSignal) => Promise<string>;
type Mutation<T> = {
  check: () => Promise<void>;
  begin: (row: T) => Promise<void>;
  dispatch: () => void;
  committed: () => void;
  rootIdentity: FileIdentity;
};
type Entry = NonNullable<ReturnType<LocalReceipts['get']>>;
type Proof = { status: 'proven'; row: LocalReceipt; witness: string } | { status: 'review'; reason: string };
type EvidenceToken = { operationId: string; revision: number; owner: string; check: RecoveryCheck; witness: string; expires: number };
type Observed = Awaited<ReturnType<LocalNotes['observe']>>;
type Save = Extract<LocalReceipt, { kind: 'save' }>;
type Copy = Awaited<ReturnType<LocalNotes['conflictCopies']>>[number];
type Conflict = { canonical: Observed; copies: Copy[]; logical: NonNullable<Observed>; incoming: NonNullable<Observed> };
type Token = { target: Target; root: string; identity: FileIdentity; version: string; expires: number; manual: boolean };

const review = (reason: string): Proof => ({ status: 'review', reason });
const outcome = (row: LocalReceipt) => row.outcome === 'uncertain' ? 'unresolved' :
  row.outcome === 'not_saved' || row.outcome === 'not_moved' ? 'not_applied' : 'applied';
const notApplied = (row: LocalReceipt): LocalReceipt => row.kind === 'move' ? { ...row, outcome: 'not_moved' } : { ...row, outcome: 'not_saved' };
const statWitness = (info: Stats) => [info.dev, info.ino, info.birthtimeMs, info.mtimeMs, info.ctimeMs, info.nlink];
const observationIdentity = (info: Stats) => digest(JSON.stringify(statWitness(info)));
const matchesVersion = (info: Stats, expected: FileIdentity & { birthtime?: number }) =>
  identity(info, expected) && info.birthtimeMs === expected.birthtime;

const versionIdentity = (info: Stats) => ({ ...fileIdentity(info), birthtime: info.birthtimeMs });

export class FilesystemVault {
  private files = new LocalNotes();
  private evidenceTokens = new Map<string, EvidenceToken>();
  private tokens = new Map<string, Token>();
  constructor(private directory: DirectoryLookup, private grant: (id: string, revision: number, signal?: AbortSignal) => Promise<DirectoryGrant>,
    private ledger: LocalReceipts, private diagnose: Diagnose, private applied: (row: LocalReceipt) => void = () => {},
    private writeCheck: (id: string, revision: number, signal?: AbortSignal) => Promise<unknown> = async () => {},
    private assertSelected: (id: string, revision: number) => void = () => {}) {}

  cloudWriteReady(mirrorId: string) {
    return this.ledger.run(async () => this.ledger.outstanding([mirrorId], 1).length === 0);
  }
  assertSettledPath(mirrorId: string, path: string) { this.ledger.assertFree(mirrorId, [path]); }

  async desktopRoot(id: string, revision: number, requested: string | undefined, signal: AbortSignal) {
    const grant = await this.grant(id, revision, signal);
    let prefix = requested;
    if (prefix === undefined) {
      const { roots, incomplete } = await this.files.vaultRoots(grant.directory);
      if (incomplete || roots.length !== 1) throw new VaultError('unsupported', 'Configure the exact Desktop vault root.');
      prefix = roots[0]!;
    }
    if (prefix) validateRelativePath(prefix);
    return this.files.desktopRoot(grant, prefix);
  }

  async desktopRun(id: string, revision: number, root: Awaited<ReturnType<FilesystemVault['desktopRoot']>>,
    desktop: DesktopLinks, operation: DesktopLinkOperation, signal: AbortSignal, assertSelected: () => void, before?: () => Promise<void>,
    trace?: InventoryTrace) {
    return desktop.run({ id, directory: root.directory, identity: [root.dev, root.ino, root.settingsDev, root.settingsIno].join(':') }, operation, async (phase, request) => {
      const current = await this.desktopRoot(id, revision, root.prefix, request);
      if (current.directory !== root.directory || current.dev !== root.dev || current.ino !== root.ino ||
          current.settingsDev !== root.settingsDev || current.settingsIno !== root.settingsIno) throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
      if (phase === 'before_command') await before?.();
    }, signal, assertSelected, trace);
  }

  private async moved(root: string, row: Extract<LocalReceipt, { kind: 'move' }>, saves: LocalReceipt[] = []) {
    if (await this.files.entry(root, row.path)) return false;
    const target = await this.files.entry(root, row.destination);
    let expected: FileIdentity & { birthtime?: number } = { ...row.inode, birthtime: row.birthtime };
    if (!row.directory && expected.birthtime !== undefined) for (const save of saves) {
      if (save.kind !== 'save' || save.outcome !== 'saved_locally_pending_sync' || (save.physicalPath ?? save.path) !== row.destination ||
          save.mirrorId !== row.mirrorId || !identity(row.root, save.root) || !save.previousIdentity ||
          !identity(expected, save.previousIdentity) || expected.birthtime !== save.previousIdentity.birthtime ||
          save.birthtime === undefined) continue;
      expected = { ...save.inode, birthtime: save.birthtime };
    }
    if (!target || !identity(target, expected) || (expected.birthtime !== undefined && expected.birthtime !== target.birthtimeMs) ||
        (row.directory ? !target.isDirectory() : !target.isFile())) return false;
    if (!row.tree || row.directory) return true;
    const folder = await this.files.entry(root, row.tree.to);
    return !await this.files.entry(root, row.tree.from) && !!folder?.isDirectory() && identity(folder, row.tree.inode);
  }

  projectMoveTree(root: Awaited<ReturnType<FilesystemVault['desktopRoot']>>, signal?: AbortSignal) {
    return this.files.projectMoveTree(root, signal);
  }

  async movePath(input: PathMove, revision: number, run: (before: () => Promise<void>) => Promise<unknown>, signal?: AbortSignal,
    checkedTree?: () => Promise<string>): Promise<PathMoveReceipt> {
    const { vaultId, path, destination, operationId, expectedHash, expectedTree, kind } = input;
    const folder = kind === 'folder';
    (folder ? validateRelativePath : validateNotePath)(destination);
    if (path === destination || (folder && (destination.startsWith(path + '/') || path.startsWith(destination + '/')))) throw new VaultError('invalid_path');
    const endpoints = { vaultId, path, destination, operationId };
    try {
      const row = await this.mutate<Extract<LocalReceipt, { kind: 'move' }>>(
        { mirrorId: vaultId, path, revision, ...(folder ? { directory: true as const } : {}) },
        async (root, { check, begin, dispatch, committed, rootIdentity }) => {
          const source = await this.files.entry(root, path);
          const base = {
            kind: 'move' as const, mirrorId: vaultId, path, destination, operationId,
            hash: expectedHash ?? digest(''), root: rootIdentity, inode: fileIdentity(source ?? rootIdentity),
            at: new Date().toISOString(), birthtime: source?.birthtimeMs, publication: 'desktop' as const, ...(folder ? { directory: true as const } : {}),
            ...(expectedTree && { expectedTree }),
          };
          const verify = async () => {
            await check();
            const current = await this.files.entry(root, path);
            if (!source || !current || !identity(source, current) || (folder ? !current.isDirectory() : !current.isFile()) ||
              await this.files.entry(root, destination)) throw new VaultError('conflict', 'Check the source and choose an unoccupied destination.');
            if (!folder) {
              if (expectedHash && (await this.files.observe(root, path))?.hash !== expectedHash) throw new VaultError('conflict');
              await this.clearPath(root, path);
              await this.clearPath(root, destination);
            }
          };
          await verify();
          await begin({ ...base, outcome: 'uncertain' });
          const applied = await run(async () => {
            if (expectedTree && await checkedTree?.() !== expectedTree) throw new VaultError('conflict');
            await verify();
            dispatch();
            committed();
          });
          if (applied === false) return { ...base, outcome: 'not_moved' };
          if (!await this.moved(root, { ...base, outcome: 'uncertain' })) throw new VaultError('uncertain');
          await this.files.syncParent(root, path);
          await this.files.syncParent(root, destination);
          await check();
          if (!await this.moved(root, { ...base, outcome: 'uncertain' })) throw new VaultError('uncertain');
          return { ...base, outcome: 'moved_locally_pending_sync' };
        }, signal);
      return { ...endpoints, outcome: row.outcome };
    } catch (error) {
      if (!(error instanceof VaultError)) throw error;
      if (error.category === 'uncertain') return { ...endpoints, outcome: 'uncertain' };
      if (['conflict', 'invalid_path', 'cancelled'].includes(error.category)) return { ...endpoints, outcome: 'not_moved' };
      throw error;
    }
  }

  async moveReceipt(vaultId: string, revision: number, operationId: string): Promise<(PathMoveReceipt & {
    localExpectedHash: string; localExpectedTree?: string;
  }) | null> {
    return this.ledger.run(async () => {
      const entry = this.ledger.get(operationId);
      if (!entry || entry.row.kind !== 'move' || entry.row.mirrorId !== vaultId) return null;
      let current = await this.reconcile(entry, revision);
      if (current.kind !== 'move') return null;
      if (current.outcome === 'moved_locally_pending_sync') {
        try {
          const root = await this.directory(vaultId, revision);
          if (!identity(current.root, await this.files.rootIdentity(root)) || !await this.moved(root, current, this.ledger.laterSaves(vaultId, current.destination, entry.sequence)))
            current = { ...current, outcome: 'uncertain' };
        } catch { current = { ...current, outcome: 'uncertain' }; }
      }
      return { vaultId, path: current.path, destination: current.destination, operationId, outcome: current.outcome, localExpectedHash: current.hash,
        ...(current.expectedTree && { localExpectedTree: current.expectedTree }) };
    });
  }

  private async access<T>(mirrorId: string, revision: number, action: (root: string) => Promise<T>, signal?: AbortSignal) {
    const root = await this.directory(mirrorId, revision, signal);
    try {
      if (signal?.aborted) throw new VaultError('cancelled');
      const rootIdentity = async () => {
        try { return await this.files.rootIdentity(root); }
        catch { throw new VaultError('source_unavailable'); }
      };
      const before = await rootIdentity();
      try { return await action(root); }
      finally {
        if (!identity(before, await rootIdentity())) throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
      }
    } catch (error) { throw this.report(error); }
  }

  private report(error: unknown, committed = false): VaultError {
    if (error instanceof VaultError && error.diagnosticReported && !committed) return error;
    const code = (error as NodeJS.ErrnoException)?.code;
    const category = committed ? 'uncertain' : error instanceof VaultError ? error.category :
      code === 'ENOSPC' || code === 'EDQUOT' ? 'capacity' : code === 'ELOOP' ? 'invalid_path' : 'unavailable';
    this.diagnose('filesystem', category);
    const access = error instanceof VaultError && (!committed || error.access === 'binding_changed') ? error.access : undefined;
    return new VaultError(category, committed ? 'Inspect the exact operation receipt before making another change.' :
      error instanceof VaultError ? error.nextAction : 'Check the local vault and reread before preparing a change.', true, access);
  }

  children(id: string, revision: number, folder: string, signal?: AbortSignal) {
    return this.access(id, revision, async root => {
      const result = await this.files.children(root, folder);
      if (result.incomplete) this.diagnose('filesystem', 'unavailable');
      return result;
    }, signal);
  }

  vaultRoots(id: string, revision: number) {
    return this.access(id, revision, async root => {
      const result = await this.files.vaultRoots(root);
      if (result.incomplete) this.diagnose('filesystem', result.warnings[0] ?? 'unavailable');
      return result;
    });
  }

  read(id: string, revision: number, path: string, { reportMissing = false }: { reportMissing?: boolean } = {}) {
    return this.access(id, revision, async root =>
      this.files.read(root, await this.files.resolveNotePath(root, path, reportMissing), reportMissing));
  }

  readAttachment(id: string, revision: number, path: string, signal?: AbortSignal) {
    return this.access(id, revision, async root => {
      const observed = await this.files.observeBytes(root, path);
      if (!observed) return null;
      await this.clearPath(root, path, true);
      if (!equivalent(observed, await this.files.observeBytes(root, path))) throw new VaultError('conflict');
      return observed.bytes;
    }, signal);
  }

  private async avatarScope(input: AvatarDelivery, grant: DirectoryGrant) {
    const root = await this.files.desktopRoot(grant, input.root, 'caller');
    return vaultScopeFingerprint(input.mirrorId, input.root, { rootDev: String(root.dev), rootIno: String(root.ino) });
  }

  private async avatarReceipt(input: AvatarDelivery, root: FileIdentity, path: string, physical: string,
    operationId: string, live: { hash: string; info: Stats } | null): Promise<AvatarSaveEvidence> {
    const entry = this.ledger.get(operationId);
    if (!entry) return { state: 'absent' };
    const row = entry.row;
    if (row.kind !== 'save' || row.mirrorId !== input.mirrorId || !identity(row.root, root) ||
        row.path !== path || (row.physicalPath ?? row.path) !== physical)
      return { state: 'contradictory' };
    const settled = await this.reconcile(entry, input.revision) as Save;
    return { state: 'recorded', receipt: this.saveReceipt(settled),
      liveVersion: !!live && settled.hash === live.hash && matchesVersion(live.info, { ...settled.inode, birthtime: settled.birthtime }) };
  }

  avatarDeliveryEvidence(input: AvatarDelivery, signal?: AbortSignal): Promise<AvatarDeliveryEvidence> {
    const { mirrorId, revision, path, operationId, attachmentPath, attachmentOperationId } = input;
    return this.ledger.run(async () => {
      const grant = await this.grant(mirrorId, revision, signal);
      const { directory } = grant;
      const fingerprint = await this.avatarScope(input, grant);
      const root = await this.files.rootIdentity(directory);
      const physicalPath = await this.files.resolveNotePath(directory, path);
      const note = await this.files.observe(directory, physicalPath);
      const file = await this.files.observeBytes(directory, attachmentPath);
      if (!note) throw new VaultError('conflict');
      const noteReceipt = await this.avatarReceipt(input, root, path, physicalPath, operationId, note);
      const attachmentReceipt = await this.avatarReceipt(input, root, attachmentPath, attachmentPath, attachmentOperationId, file);
      if (attachmentReceipt.state === 'absent') this.ledger.assertFree(mirrorId, [attachmentPath]);
      const latest = await this.grant(mirrorId, revision, signal);
      if (latest.directory !== directory || latest.rootDev !== grant.rootDev || latest.rootIno !== grant.rootIno ||
          !identity(root, await this.files.rootIdentity(directory)))
        throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
      if (await this.avatarScope(input, latest) !== fingerprint) throw new VaultError('source_unavailable');
      await this.clearPath(directory, physicalPath);
      await this.clearPath(directory, attachmentPath, true);
      if (physicalPath !== await this.files.resolveNotePath(directory, path) ||
          !equivalent(note, await this.files.observe(directory, physicalPath)) ||
          !equivalent(file, await this.files.observeBytes(directory, attachmentPath))) throw new VaultError('conflict');
      return { fingerprint, note: { text: note.text, hash: note.hash, identity: observationIdentity(note.info), physicalPath, receipt: noteReceipt },
        attachment: { file: file && { hash: file.hash, byteLength: file.bytes.length, identity: observationIdentity(file.info) }, receipt: attachmentReceipt } };
    }, signal);
  }

  resumeAvatarNote(input: Parameters<NonNullable<VaultFiles['resumeAvatarNote']>>[0], signal?: AbortSignal) {
    const { mirrorId, revision, path, operationId, attachmentPath, expectedHash, text } = input;
    return this.commitContent({ mirrorId, revision, path, operationId, expectedHash, kind: 'replace' }, text, signal, undefined,
      async (directory, physical, current) => {
        const grant = await this.grant(mirrorId, revision, signal);
        if (grant.directory !== directory) throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
        if (await this.avatarScope(input, grant) !== input.fingerprint) throw new VaultError('source_unavailable');
        this.ledger.assertFree(mirrorId, [attachmentPath]);
        const file = await this.files.observeBytes(directory, attachmentPath);
        await this.clearPath(directory, attachmentPath, true);
        if (physical !== input.notePhysicalPath || !current || observationIdentity(current.info) !== input.noteIdentity ||
            !file || file.hash !== input.attachmentHash || observationIdentity(file.info) !== input.attachmentIdentity)
          throw new VaultError('conflict');
      });
  }

  private async conflict(root: string, { mirrorId, path }: Target, manual: boolean) {
    validateNotePath(path);
    const copies = await this.files.conflictCopies(root, path, manual);
    if (!copies.length) return null;
    const canonical = await this.files.observe(root, path);
    const local = copies.filter(c => c.side === 'bb');
    const remote = copies.filter(c => c.side === 'icloud');
    const logical = canonical ?? local[0]?.observation;
    if (!remote.length)
      throw new VaultError(manual ? 'incoming_missing' : 'conflict', 'Only a BB conflict copy is visible. Check the mirror status and rerun exact-path status after the incoming copy is available.');
    if (remote.length !== 1 || local.length > 1 || (local.length && local[0].number !== remote[0].number))
      throw new VaultError('conflict', 'Check the numbered copies in the vault directory. A single incoming version could not be identified.');
    if (!logical)
      throw new VaultError(manual ? 'logical_missing' : 'conflict', 'Check the vault directory for the canonical note or its BB conflict copy.');
    const receipts = manual ? this.ledger.recent({ mirrorId, path, limit: 100 }) : [];
    const rootIdentity = manual ? await this.files.rootIdentity(root) : null;
    const saves = receipts.filter(({ row }) => rootIdentity && row.kind === 'save' &&
      row.outcome === 'saved_locally_pending_sync' && identity(row.root, rootIdentity));
    const confirmed = saves.find(({ row }) => row.hash === logical.hash && matchesVersion(logical.info, { ...row.inode, birthtime: row.birthtime }));
    // Native sync can preserve the predecessor while a newer save remains at
    // the canonical path. Require a receipt for that exact canonical version
    // before treating a differing BB copy as superseded.
    const predecessor = confirmed?.row.kind === 'save' ? confirmed.row.previousHash : undefined;
    if (canonical && local.length && canonical.hash !== local[0].observation.hash && predecessor !== local[0].observation.hash)
      throw new VaultError('conflict', 'The canonical note and BB copy differ without a confirmed predecessor relationship. Inspect the preserved copies in the vault directory.');
    const incoming = remote[0].observation;
    const matchingSave = confirmed && saves.find(entry => entry.sequence < confirmed.sequence && entry.row.hash === incoming.hash);
    return { canonical, copies, logical, incoming, logicalSaveAt: confirmed?.row.at, incomingSaveAt: matchingSave?.row.at, receipts, confirmed };
  }

  // An incoming copy that is exactly one of our own earlier saves is an echo
  // when the logical version descends from it through an unbroken chain of
  // our own later saves: it already holds everything in that copy. Returns
  // the earlier save's operation ID, or null when any link is unproven.
  private echo({ copies, incoming, receipts, confirmed }: Awaited<ReturnType<FilesystemVault['conflict']>> & {}) {
    if (!confirmed || confirmed.row.kind !== 'save') return null;
    const newest = confirmed.row;
    const ordered = [...receipts].sort((a, b) => b.sequence - a.sequence);
    // A later applied or unsettled operation means the logical copy is not our latest version.
    if (ordered.some(({ sequence, row }) => sequence > confirmed.sequence && row.outcome !== 'not_saved')) return null;
    const chain: Save[] = [];
    let expected: string | null | undefined;
    for (const { sequence, row } of ordered) {
      if (sequence > confirmed.sequence || row.outcome === 'not_saved') continue;
      if (expected !== undefined && row.hash !== expected) return null;
      // keep_local republishes the text of the save before it.
      if (chain.length && row.kind === 'resolution' && row.choice === 'keep_local' && row.outcome === 'saved_locally_pending_sync') {
        expected = row.hash;
        continue;
      }
      if (row.kind !== 'save' || row.outcome !== 'saved_locally_pending_sync' || row.physicalPath || !identity(row.root, newest.root)) return null;
      chain.push(row);
      if (row.hash === incoming.hash) break;
      expected = row.previousHash;
    }
    const origin = chain.at(-1);
    if (!origin || origin.hash !== incoming.hash) return null;
    const ours = new Set(chain.map(row => row.hash));
    return copies.every(copy => ours.has(copy.observation.hash)) ? origin.operationId : null;
  }

  // Resolve an echo conflict as keep_local. Anything else is left for the
  // usual review and returns null without changing the vault.
  async resolveEcho(mirrorId: string, revision: number, path: string, operationId: string, signal?: AbortSignal) {
    const target = { mirrorId, revision, path };
    const found = await this.ledger.run(() => this.access(mirrorId, revision, async root => {
      let conflict;
      try { conflict = await this.conflict(root, target, true); }
      catch (error) { if (error instanceof VaultError) return null; throw error; }
      const origin = conflict && this.echo(conflict);
      if (!conflict || !origin) return null;
      return { origin, token: await this.issueToken(root, target, conflict, true), logical: conflict.logical.hash, incoming: conflict.incoming.hash };
    }), signal);
    if (!found) return null;
    const automatic = { reason: 'own_earlier_save' as const, incomingOperationId: found.origin };
    const receipt = await this.resolve({ ...target, operationId, token: found.token, choice: 'keep_local',
      expectedLogicalHash: found.logical, expectedIncomingHash: found.incoming, automatic }, signal);
    return { ...receipt, automatic };
  }

  /**
   * One empty folder, made under the same authorization as a save and in turn with every recorded write. A folder is
   * made whole or not at all, so no receipt is kept: the folder itself is the evidence.
   */
  createFolder(mirrorId: string, revision: number, path: string, signal?: AbortSignal) {
    validateRelativePath(path);
    if (path.endsWith('.md')) throw new VaultError('invalid_path');
    return this.ledger.run(async () => {
      try {
        if (signal?.aborted) throw new VaultError('cancelled');
        this.assertSelected(mirrorId, revision);
        const grant = await this.grant(mirrorId, revision, signal);
        const rootIdentity = await this.files.rootIdentity(grant.directory);
        if (String(rootIdentity.dev) !== grant.rootDev || String(rootIdentity.ino) !== grant.rootIno)
          throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
        this.ledger.assertFree(mirrorId, [path]);
        return await this.files.makeFolder(grant.directory, path);
      } catch (error) { throw this.report(error); }
    }, signal);
  }

  // Whether numbered sync copies sit beside a path, whatever their state.
  hasConflictCopies(mirrorId: string, revision: number, path: string, signal?: AbortSignal) {
    return this.access(mirrorId, revision, async root => {
      validateNotePath(path);
      try { return (await this.files.binaryConflictCopies(root, path)).length > 0; }
      catch (error) { if (error instanceof VaultError && error.category === 'conflict') return true; throw error; }
    }, signal);
  }

  private conflictVersion(conflict: Conflict) {
    const stamp = (value: Observed) => value && [value.hash, value.info.dev, value.info.ino, value.info.mtimeMs, value.info.ctimeMs];
    return JSON.stringify([stamp(conflict.canonical), ...conflict.copies.map(c => [c.path, stamp(c.observation)]).sort()]);
  }

  private async guardedConflict(root: string, target: Target, token: string) {
    const entry = this.tokens.get(token);
    if (!entry || entry.expires < Date.now() || entry.root !== root || entry.target.mirrorId !== target.mirrorId ||
      entry.target.revision !== target.revision || entry.target.path !== target.path ||
      !identity(entry.identity, await this.files.rootIdentity(root))) {
      throw new VaultError('conflict', 'Inspect the exact conflict again before proceeding.');
    }
    const conflict = await this.conflict(root, target, entry.manual);
    if (!conflict || this.conflictVersion(conflict) !== entry.version)
      throw new VaultError('conflict', 'Inspect the exact conflict again before proceeding.');
    return conflict;
  }

  private async issueToken(root: string, target: Target, conflict: Conflict, manual: boolean): Promise<string> {
    const token = randomUUID();
    if (this.tokens.size >= 128) this.tokens.delete(this.tokens.keys().next().value!);
    this.tokens.set(token, { target, root, identity: await this.files.rootIdentity(root),
      version: this.conflictVersion(conflict), expires: Date.now() + 5 * 60_000, manual });
    return token;
  }

  inspect(mirrorId: string, revision: number, path: string) {
    return this.ledger.run(() => this.access(mirrorId, revision, async root => {
      const target = { mirrorId, revision, path };
      const conflict = await this.conflict(root, target, true);
      if (!conflict) return null;
      const token = await this.issueToken(root, target, conflict, true);
      await this.guardedConflict(root, target, token);
      const { canonical, logical, incoming, logicalSaveAt, incomingSaveAt } = conflict;
      return { token, logicalHash: logical.hash, incomingHash: incoming.hash, incomingAbsent: false,
        logicalVersion: { source: canonical ? 'canonical' as const : 'bb_conflict_copy' as const, modifiedMs: logical.info.mtimeMs,
          ...(logicalSaveAt ? { matchingSaveAt: logicalSaveAt } : {}) },
        incomingVersion: { source: 'icloud_conflict_copy' as const, modifiedMs: incoming.info.mtimeMs,
          ...(incomingSaveAt ? { matchingSaveAt: incomingSaveAt } : {}) } };
    }));
  }

  // Both versions of a conflicted note, with a token for resolve().
  conflictVersions(mirrorId: string, revision: number, path: string, manual = false) {
    return this.access(mirrorId, revision, async root => {
      const target = { mirrorId, revision, path };
      const conflict = await this.conflict(root, target, manual);
      if (!conflict) return null;
      const version = (o: NonNullable<Observed>) => ({ text: o.text, hash: o.hash, modifiedMs: o.info.mtimeMs });
      return { token: await this.issueToken(root, target, conflict, manual),
        local: version(conflict.logical), icloud: version(conflict.incoming) };
    });
  }

  // Every file in the vault with sync conflict copies beside it.
  conflictPaths(mirrorId: string, revision: number, signal?: AbortSignal) {
    return this.access(mirrorId, revision, async root => {
      const originals = new Set<string>();
      let seen = 0;
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        if (++seen > 200_000) throw new VaultError('capacity');
        const match = entry.isFile() && /^(.+)\.(?:icloud|bb)-conflict[1-9][0-9]*$/.exec(entry.name);
        if (match) originals.add(relative(root, join(entry.parentPath, match[1]!)));
      }
      return [...originals].sort();
    }, signal);
  }

  // For files that aren't notes, keep the newest version, as iCloud does.
  keepNewest(mirrorId: string, revision: number, path: string) {
    return this.ledger.run(() => this.access(mirrorId, revision, async root => {
      await this.writeCheck(mirrorId, revision);
      validateRelativePath(path);
      const copies = await this.files.conflictCopies(root, path);
      if (!copies.length) return 'gone' as const;
      const canonical = await this.files.observe(root, path);
      const newest = copies.reduce((a, b) => b.observation.info.mtimeMs > a.observation.info.mtimeMs ? b : a);
      const promote = !canonical || newest.observation.info.mtimeMs > canonical.info.mtimeMs;
      if (promote) await this.files.promoteCopy(root, newest.path, path, newest.observation);
      for (const copy of copies) if (!(promote && copy === newest)) await this.files.removeCopy(root, copy.path, copy.observation);
      return 'kept_newest' as const;
    }));
  }

  async readIncoming(mirrorId: string, revision: number, path: string, token: string) {
    return { ...await this.readConflictVersion({ mirrorId, revision, path }, token, 'incoming'), absent: false as const };
  }

  readConflictLogical(mirrorId: string, revision: number, path: string, token: string) {
    return this.readConflictVersion({ mirrorId, revision, path }, token, 'logical');
  }

  private readConflictVersion(target: Target, token: string, side: 'incoming' | 'logical') {
    const { mirrorId, revision, path } = target;
    return this.access(mirrorId, revision, async root => {
      const version = (await this.guardedConflict(root, target, token))[side];
      return { text: version.text, hash: version.hash, readAt: new Date().toISOString(), complete: true as const };
    });
  }

  private async mutate<T extends LocalReceipt>(target: Target & { directory?: true; attachment?: true },
    plan: (root: string, mutation: Mutation<T>) => Promise<T>, signal?: AbortSignal, resolveConflict = false): Promise<T> {
    if (!resolveConflict) return this.ledger.run(() => this.publishMutation(target, plan, signal), signal);
    const caller = signal ?? new AbortController().signal;
    let retryBudget: AbortSignal | undefined;
    for (let attempt = 0; ; attempt++) {
      const fenceSignal = retryBudget ? AbortSignal.any([retryBudget, caller]) : caller;
      let passedFence = false;
      try {
        return await this.ledger.run(async () => {
          try { await this.writeCheck(target.mirrorId, target.revision, fenceSignal); }
          catch (error) {
            if (error instanceof VaultError && error.category === 'busy') throw new WriteCheckBusy();
            throw error;
          }
          if (fenceSignal.aborted) throw new VaultError('cancelled');
          passedFence = true;
          return this.publishMutation(target, plan, signal);
        }, fenceSignal);
      } catch (error) {
        if (passedFence) throw error;
        if (signal?.aborted) throw new VaultError('cancelled');
        if (!(error instanceof WriteCheckBusy) &&
            !(retryBudget?.aborted && error instanceof VaultError && error.category === 'cancelled')) throw error;
        const wait = writeCheckDelays[attempt];
        if (wait === undefined || retryBudget?.aborted) {
          this.diagnose('filesystem', 'busy');
          throw new WriteCheckBusy();
        }
        retryBudget ??= AbortSignal.timeout(writeCheckBudget);
        const waitSignal = AbortSignal.any([retryBudget, caller]);
        // iCloud needs access to the ledger while it releases the write fence.
        try { await timers.setTimeout(wait, undefined, { signal: waitSignal }); }
        catch (error) {
          if (signal?.aborted) throw new VaultError('cancelled');
          if (!retryBudget.aborted) throw error;
          this.diagnose('filesystem', 'busy');
          throw new WriteCheckBusy();
        }
      }
    }
  }

  private async publishMutation<T extends LocalReceipt>(target: Target & { directory?: true; attachment?: true },
    plan: (root: string, mutation: Mutation<T>) => Promise<T>, signal?: AbortSignal) {
    const { mirrorId, revision } = target;
    this.assertSelected(mirrorId, revision);
    const grant = await this.grant(mirrorId, revision, signal);
    const root = grant.directory;
    let intent: T | undefined, changed = false;
    try {
      (target.directory || target.attachment ? validateRelativePath : validateNotePath)(target.path);
      const rootIdentity = fileIdentity(await this.files.rootIdentity(root));
      if (String(rootIdentity.dev) !== grant.rootDev || String(rootIdentity.ino) !== grant.rootIno) throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
      const check = async () => {
        const current = await this.grant(mirrorId, revision, signal);
        if (current.directory !== root || current.rootDev !== grant.rootDev || current.rootIno !== grant.rootIno ||
            !identity(rootIdentity, await this.files.rootIdentity(root))) throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
        this.assertSelected(mirrorId, revision);
      };
      const begin = async (row: T) => {
        if (signal?.aborted) throw new VaultError('cancelled');
        this.assertSelected(mirrorId, revision);
        this.ledger.begin(row);
        intent = row;
      };
      const result = await plan(root, { check, begin, rootIdentity, dispatch: () => {
        if (signal?.aborted) throw new VaultError('cancelled');
        this.assertSelected(mirrorId, revision);
        if (!intent) throw new VaultError('uncertain');
        this.ledger.dispatch(intent);
      }, committed: () => { changed = true; } });
      this.ledger.finish(result);
      if (outcome(result) === 'applied') this.applied(result);
      return result;
    } catch (error) {
      if (intent && !changed) {
        try { this.ledger.finish(notApplied(intent)); }
        catch (stateError) { throw this.report(stateError, true); }
      }
      // Before publication a filesystem failure cannot leave a partial edit.
      const refusal = this.report(error, changed);
      if (!changed && refusal.category === 'unavailable') throw new VaultError('source_unavailable', refusal.nextAction, true);
      throw refusal;
    }
  }

  private async clearPath(root: string, path: string, binary = false) {
    const copies = await (binary ? this.files.binaryConflictCopies(root, path) : this.files.conflictCopies(root, path));
    if (copies.length) throw new VaultError('conflict', 'Inspect and resolve the conflict copies first.');
  }

  commit({ text, ...input }: Parameters<VaultFiles['commit']>[0], signal?: AbortSignal) {
    return this.commitContent(input, text, signal);
  }

  createAttachment({ bytes, ...input }: AttachmentWrite, signal?: AbortSignal) {
    return this.commitContent({ ...input, expectedHash: null, kind: 'create' }, bytes, signal);
  }

  private async commitContent(input: Target & { operationId: string; expectedHash: string | null; expectedNoteIdentity?: string; kind: 'create' | 'replace' }, content: string | Buffer,
    signal?: AbortSignal, desktop?: (before: () => Promise<void>) => Promise<unknown>,
    verifyDependency?: (root: string, physical: string, previous: { hash: string; info: Stats } | null) => Promise<void>) {
    const { mirrorId, path, operationId, expectedHash, expectedNoteIdentity } = input;
    const binary = typeof content !== 'string';
    const target = binary ? { ...input, attachment: true as const } : input;
    const row = await this.mutate<Save>(target, async (root, mutation) => {
      const { check, begin, dispatch, committed, rootIdentity } = mutation;
      const replacing = input.kind === 'replace';
      const physical = replacing ? await this.files.resolveNotePath(root, path) : path;
      const current = await (binary ? this.files.observeBytes(root, physical) : this.files.observe(root, physical, expectedNoteIdentity));
      if (input.kind === 'create' ? current || expectedHash !== null : !current || current.hash !== expectedHash) throw new VaultError('conflict');
      const verify = async () => {
        await check();
        if (replacing && await this.files.resolveNotePath(root, path) !== physical) throw new VaultError('conflict');
        await this.clearPath(root, physical, binary);
        await verifyDependency?.(root, physical, current);
      };
      await this.clearPath(root, physical, binary);
      const base = { kind: 'save' as const, mirrorId, path, ...(physical !== path ? { physicalPath: physical } : {}),
        operationId, previousHash: expectedHash, hash: digest(content),
        root: rootIdentity, at: new Date().toISOString(), ...(current ? { previousIdentity: versionIdentity(current.info) } : {}) };
      // Identity-bound saves also use the pinned filesystem path and recheck
      // the predecessor immediately before publication.
      if (desktop && !expectedNoteIdentity && current && physical === path && physical === physical.normalize('NFC')) {
        return this.publishDesktop(root, base, current, mutation, verify, desktop);
      }
      const atomic = { ...base, publication: 'atomic' as const };
      let inode!: FileIdentity;
      let birthtime!: number;
      await this.files.publish(root, physical, content, current, async stage => {
        inode = fileIdentity(stage);
        birthtime = stage.birthtimeMs;
        await begin({ ...atomic, inode, birthtime, outcome: 'uncertain' });
      }, verify, dispatch, committed, expectedNoteIdentity);
      return { ...atomic, inode, birthtime, outcome: 'saved_locally_pending_sync' };
    }, signal);
    return this.saveReceipt(row);
  }

  desktopCommit(input: Parameters<VaultFiles['commit']>[0], run: (before: () => Promise<void>) => Promise<unknown>, signal?: AbortSignal) {
    return this.commitContent(input, input.text, signal, run);
  }

  private async publishDesktop(root: string, base: Omit<Save, 'outcome' | 'inode'>, current: Pick<NonNullable<Observed>, 'hash' | 'info'>,
    { check, begin, dispatch, committed }: Mutation<Save>, verify: () => Promise<void>,
    run: (before: () => Promise<void>) => Promise<unknown>): Promise<Save> {
    const { path } = base;
    const intent = { ...base, inode: fileIdentity(current.info), publication: 'desktop' as const };
    await begin({ ...intent, outcome: 'uncertain' });
    const applied = await run(async () => {
      await verify();
      if (!equivalent(current, await this.files.observe(root, path))) throw new VaultError('conflict');
      dispatch();
      committed();
    });
    if (applied === false) return { ...intent, outcome: 'not_saved' };
    const updated = await this.files.observe(root, path);
    if (!updated || updated.hash !== base.hash) throw new VaultError('uncertain');
    await this.files.syncParent(root, path);
    await check();
    if (!equivalent(updated, await this.files.observe(root, path))) throw new VaultError('uncertain');
    return { ...intent, inode: fileIdentity(updated.info), birthtime: updated.info.birthtimeMs, outcome: 'saved_locally_pending_sync' };
  }

  async resolve(input: Resolution, signal?: AbortSignal) {
    const { mirrorId, path, operationId, token } = input;
    const row = await this.mutate<Extract<LocalReceipt, { kind: 'resolution' }>>(input, async (root, { check, begin, dispatch, committed, rootIdentity }) => {
      const conflict = await this.guardedConflict(root, input, token);
      if (input.expectedLogicalHash !== conflict.logical.hash || input.expectedIncomingHash !== conflict.incoming.hash) throw new VaultError('conflict');
      const text = input.choice === 'accept_incoming' ? conflict.incoming.text : input.choice === 'keep_local' ? conflict.logical.text : input.text;
      if (text === undefined) throw new VaultError('invalid_query');
      const base = { kind: 'resolution' as const, publication: 'atomic' as const, mirrorId, path, operationId, choice: input.choice, hash: digest(text), root: rootIdentity, at: new Date().toISOString(),
        ...(input.automatic && { automatic: input.automatic }) };
      let inode!: FileIdentity;
      let birthtime!: number;
      await this.files.publish(root, path, text, conflict.canonical, async stage => {
        inode = fileIdentity(stage);
        birthtime = stage.birthtimeMs;
        await begin({ ...base, inode, birthtime, outcome: 'uncertain' });
      }, async () => { await check(); await this.guardedConflict(root, input, token); }, dispatch, committed);
      const canonical = await this.files.observe(root, path);
      if (!canonical || !identity(inode, canonical.info) || canonical.hash !== base.hash) throw new VaultError('uncertain');
      const copies = await this.files.conflictCopies(root, path);
      if (copies.length !== conflict.copies.length || !copies.every(copy => {
        const original = conflict.copies.find(c => c.path === copy.path);
        return original && equivalent(original.observation, copy.observation);
      })) throw new VaultError('uncertain');
      for (const copy of copies) {
        await check();
        if (!equivalent(canonical, await this.files.observe(root, path))) throw new VaultError('uncertain');
        await this.files.removeCopy(root, copy.path, copy.observation);
      }
      this.tokens.delete(token);
      const outcome = input.choice === 'accept_incoming' ? 'adopted_content' : 'saved_locally_pending_sync';
      return { ...base, inode, birthtime, outcome };
    }, signal, true);
    return { hash: row.hash, outcome: row.outcome as 'adopted_content' | 'saved_locally_pending_sync' };
  }

  private saveReceipt({ mirrorId, path, operationId, at, outcome, hash, previousHash }: Extract<LocalReceipt, { kind: 'save' }>) {
    return { mirrorId, path, operationId, at, outcome, hash, previousHash };
  }

  private checks({ row, dispatched }: Entry): RecoveryCheck[] {
    if (row.publication && !dispatched) return ['nonpublication'];
    if ((row.kind === 'save' && row.publication === 'desktop') || row.birthtime === undefined) return [];
    return ['publication'];
  }

  private async prove(entry: Entry, revision: number, check: RecoveryCheck, flush = false): Promise<Proof> {
    const { row, dispatched } = entry;
    if (!this.checks(entry).includes(check)) return review('missing_operation_specific_evidence');
    // Every new publication path records a dispatch event before it can take
    // effect. An older intent cannot use the absence of that event as evidence.
    if (check === 'nonpublication' && row.publication && !dispatched)
      return { status: 'proven', row: notApplied(row), witness: 'before_publication_dispatch' };
    try {
      const root = await this.directory(row.mirrorId, revision);
      const rootMatches = async () => identity(row.root, await this.files.rootIdentity(root)) &&
        root === await this.directory(row.mirrorId, revision);
      if (!await rootMatches()) return review('source_identity_changed');
      const physical = row.kind === 'save' ? row.physicalPath ?? row.path : row.path;
      const observe = async (): Promise<Proof> => {
        if (row.kind === 'move') {
          if (!await this.moved(root, row)) return review('move_endpoints_do_not_prove_publication');
          const target = await this.files.entry(root, row.destination);
          if (!target || !matchesVersion(target, { ...row.inode, birthtime: row.birthtime })) return review('move_endpoints_changed');
          return { status: 'proven', row: { ...row, outcome: 'moved_locally_pending_sync' }, witness: JSON.stringify(statWitness(target)) };
        }
        const written = await this.files.observeBytes(root, physical);
        if (!written || !identity(row.inode, written.info) || row.hash !== written.hash ||
            (row.birthtime !== undefined && row.birthtime !== written.info.birthtimeMs)) return review('note_identity_or_contents_differ');
        if ((await this.files.binaryConflictCopies(root, physical)).length)
          return review(row.kind === 'resolution' ? 'conflict_cleanup_unconfirmed' : 'conflict_copies_present');
        const applied = row.kind === 'resolution' && row.choice === 'accept_incoming'
          ? { ...row, outcome: 'adopted_content' as const } : { ...row, outcome: 'saved_locally_pending_sync' as const };
        return { status: 'proven', row: { ...applied, birthtime: written.info.birthtimeMs }, witness: JSON.stringify(statWitness(written.info)) };
      };
      const proof = await observe();
      if (proof.status !== 'proven' || !flush) return proof;
      await this.files.syncParent(root, physical);
      if (row.kind === 'move') await this.files.syncParent(root, row.destination);
      if (!await rootMatches()) return review('source_identity_changed');
      const latest = await observe();
      return latest.status === 'proven' && latest.witness === proof.witness ? latest : review('evidence_changed');
    } catch (error) {
      if (!(error instanceof VaultError && error.diagnosticReported)) this.diagnose('filesystem', 'uncertain');
      return review('local_evidence_unavailable');
    }
  }

  // Preserve exact receipt lookup for existing callers. It can confirm a local
  // publication, using the same proof as the explicit recovery interface.
  private async reconcile(entry: Entry, revision: number): Promise<LocalReceipt> {
    if (entry.row.outcome !== 'uncertain') return entry.row;
    const proof = await this.prove(entry, revision, 'publication', true);
    if (proof.status !== 'proven') return entry.row;
    try {
      this.ledger.finish(proof.row);
      return proof.row;
    } catch {
      this.diagnose('filesystem', 'uncertain');
      return entry.row;
    }
  }

  private legacyOutstanding(markers: Array<{ operationId: string }>) {
    return markers.filter(marker => !this.ledger.get(marker.operationId));
  }

  statusPending(mirrors: string[], filter: Parameters<LocalReceipts['statusPending']>[1], markers: Array<{ operationId: string }>) {
    return this.ledger.run(async () => ({
      ...this.ledger.statusPending(mirrors, filter),
      knownLegacy: markers.filter(marker => this.ledger.get(marker.operationId)).map(marker => marker.operationId),
      settledLegacy: markers.filter(marker => {
        const entry = this.ledger.get(marker.operationId);
        return entry && entry.row.outcome !== 'uncertain';
      }).map(marker => marker.operationId),
    }));
  }

  recoveryHasWork(mirrors: string[], markers: Array<{ operationId: string }>) {
    return this.ledger.run(async () => this.ledger.outstanding(mirrors, 1).length > 0 || this.legacyOutstanding(markers).length > 0);
  }

  recoveryPage(mirrors: string[], markers: Array<{ operationId: string }>, after?: number) {
    return this.ledger.run(async () => {
      const { page, nextAfter } = this.ledger.recoveryPage(mirrors, after);
      const legacy = this.legacyOutstanding(markers);
      return { operations: page.map(({ row }) => ({ operationId: row.operationId, kind: row.kind })),
        nextAfter, legacyOperations: legacy.slice(0, 10).map(({ operationId }) => operationId), legacyCount: legacy.length };
    });
  }

  async recovery(input: Exclude<RecoveryInput, { action: 'list' }>, scope: { vaultIds: string[]; revision: number },
    owner: string, authorize: (id: string) => void) {
    return this.ledger.run(async () => {
      const entry = this.ledger.get(input.operationId);
      if (!entry || !scope.vaultIds.includes(entry.row.mirrorId)) return { status: 'unknown_operation' as const };
      const { row } = entry;
      const operationId = row.operationId;
      authorize(row.mirrorId);
      if (row.outcome !== 'uncertain') return { operationId, status: outcome(row) };
      if (input.action === 'inspect') {
        const checks = this.checks(entry);
        return { operationId, kind: row.kind, status: 'unresolved' as const, checks,
          ...(checks.length ? {} : { blocker: 'missing_operation_specific_evidence' }) };
      }
      if (input.action === 'check') {
        const proof = await this.prove(entry, scope.revision, input.check);
        authorize(row.mirrorId);
        if (proof.status !== 'proven') return { operationId, status: proof.status, blocker: proof.reason };
        const token = randomUUID();
        if (this.evidenceTokens.size >= 128) this.evidenceTokens.delete(this.evidenceTokens.keys().next().value!);
        this.evidenceTokens.set(token, { operationId, revision: scope.revision, owner, check: input.check,
          witness: proof.witness, expires: Date.now() + 5 * 60_000 });
        return { operationId, status: 'proven' as const, outcome: outcome(proof.row), token };
      }
      const token = this.evidenceTokens.get(input.token);
      if (!token || token.operationId !== operationId || token.owner !== owner || token.revision !== scope.revision ||
          token.expires < Date.now() || input.outcome !== (token.check === 'publication' ? 'applied' : 'not_applied'))
        return { operationId, status: 'review' as const, blocker: 'fresh_evidence_required' };
      this.evidenceTokens.delete(input.token);
      const proof = await this.prove(entry, scope.revision, token.check, true);
      authorize(row.mirrorId);
      if (proof.status !== 'proven') return { operationId, status: proof.status, blocker: proof.reason };
      if (proof.witness !== token.witness)
        return { operationId, status: 'review' as const, blocker: 'evidence_changed' };
      this.ledger.finish(proof.row);
      return { operationId, status: outcome(proof.row) };
    });
  }

  guardLegacyWrite<T>(mirrorId: string, path: string, operationId: string, write: () => Promise<T>) {
    return this.ledger.run(async () => {
      if (this.ledger.get(operationId)) throw new VaultError('operation_reused');
      this.ledger.assertFree(mirrorId, [path]);
      return write();
    });
  }

  async receipts(input: Parameters<VaultFiles['receipts']>[0]) {
    return this.ledger.run(async () => {
      const rows = this.ledger.recent(input);
      const receipts: Receipt[] = [];
      for (const row of rows) {
        const r = input.operationId ? await this.reconcile(row, input.revision) : row.row;
        if (r.kind === 'save') receipts.push({ kind: 'save', ...this.saveReceipt(r) });
        if (r.kind === 'resolution' && (r.outcome === 'adopted_content' || r.outcome === 'saved_locally_pending_sync')) {
          receipts.push({ kind: 'resolution', mirrorId: r.mirrorId, path: r.path, operationId: r.operationId, at: r.at, outcome: r.outcome, hash: r.hash,
            ...(r.automatic && { automatic: r.automatic }) });
        }
      }
      return { known: rows.length > 0, receipts };
    });
  }

}
