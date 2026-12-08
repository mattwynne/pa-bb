import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { plugin } from '../server.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { cohortVault } from '../adapters/cohort-vault.ts';

const project = 'Life/Projects/Paint.md';
const renamed = 'Life/Projects/Paint the studio.md';
const area = 'Life/Areas/Studio.md';
const context = 'Life/Contexts/Errands.md';
const marker = 'Life/GTD disposable cohort.md';
const projectId = 'project-00000000-0000-4000-8000-000000000001';
const areaId = 'area-00000000-0000-4000-8000-000000000002';
const generation = '00000000-0000-4000-8000-000000000003';
const next = 'Buy paint [[Contexts/Errands]]';
const extra = '## Notes\n\nPreserve this paragraph.\n\n## Correspondence\n\nA legacy section.\n';
const initial = `---\nid: ${projectId}\narea: ${areaId}\n---\n\n## TODO\n\n- [ ] ${next}\n\n${extra}`;
const target = { kind: 'project', source: 'fixture', id: projectId } as const;
function properties(text: string) {
  const frontmatter = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
  return Object.fromEntries((frontmatter ?? '').split('\n').filter(Boolean).map(line => line.split(': ', 2)));
}
function section(text: string, heading: string) {
  const header = '## ' + heading + '\n';
  const start = text.indexOf(header);
  if (start < 0) return undefined;
  const from = start + header.length;
  const next = text.indexOf('\n## ', from);
  const to = next < 0 ? text.length : next + 1;
  return { text: text.slice(from, to).trim(), replace: (next: string) =>
    text.slice(0, from) + '\n' + (next ? next + '\n\n' : '') + text.slice(to) };
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function fixtureLinks(text: string) {
  return [...text.matchAll(/^- \[(.*)\]\((\S+?)\)(?: — (\d{4}-\d\d-\d\d))?$/gmu)]
    .map(([line, title, url, returnDate]) => ({ line, title, url, ...(returnDate && { returnDate }) }));
}
function fixtureLinkEdit(text: string, method: string, input: {
  heading?: string; title?: string; url?: string; urls?: string[]; from?: string[]; to?: string; returnDate?: string;
}) {
  const target = input.heading ?? input.to!;
  const selected = new Set(input.urls ?? [input.url!]);
  const links = [];
  if (method === 'addSectionLink') links.push({ title: input.title!, url: input.url! });
  for (const heading of input.from ?? []) {
    const at = section(text, heading);
    if (!at) continue;
    const found = fixtureLinks(at.text).filter(link => selected.has(link.url));
    links.push(...found);
    let remaining = at.text;
    for (const link of found) remaining = remaining.replace(link.line, '');
    text = at.replace(remaining.trim());
  }
  const at = section(text, target);
  const combined = [at?.text ?? '', ...links.map(link =>
    `- [${link.title}](${link.url})${input.returnDate ? ' — ' + input.returnDate : ''}`)].filter(Boolean).join('\n');
  return at ? at.replace(combined) : text.trimEnd() + `\n\n## ${target}\n\n${combined}\n`;
}

const person = 'Life/People/Cat.md';
const secondPerson = 'Life/People/Alex.md';
const secondPersonId = '00000000-0000-4000-8000-000000000006';
const personId = '00000000-0000-4000-8000-000000000004';
const contextId = '00000000-0000-4000-8000-000000000005';
const legacyUrl = 'https://app.fastmail.com/mail/legacy';
async function fixture(t: TestContext, options: {
  researchBio?: true; initialBio?: string; oldPending?: true; disabled?: true; additionalContexts?: true; areaActions?: true; roles?: true; secondPerson?: true; correspondence?: true; ownedInventory?: true;
} = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'gtd-cohort-'));
  const file = join(temp, 'state.db');
  let db = new Database(file);
  db.pragma('journal_mode = WAL');
  let openedFile = file;
  const notes = new Map([[project, initial], [area, `---\nid: ${areaId}\n---\n\n## Standard\n\nKeep clean.\n`],
    [context, '# Errands\n'], [marker, `---\ngtd-cohort-generation: ${generation}\n---\n`]]);
  const binding = (path: string) => ({ path, hash: hash(notes.get(path)!) });
  const fingerprints = { expected: hash('physical vault root'), actual: hash('physical vault root') };
  if (options.areaActions) notes.set(area, notes.get(area)! + '\n## TODO\n\n- [ ] Sweep the studio\n');
  if (options.roles) {
    notes.set(context, `---\nid: ${contextId}\ncolor: #AA2277\n---\n`);
    notes.set(person, `---\nid: ${personId}\nname: Cat Example\norganization: Fixture Studio\n---\n`);
    if (options.initialBio) notes.set(person, notes.get(person)! + `\n## Bio\n\n${options.initialBio}\n`);
    if (options.secondPerson) notes.set(secondPerson, `---\nid: ${secondPersonId}\nname: Alex Example\n---\n`);
    notes.set(project, notes.get(project)! + '\n## relationships\n\n| Person | Role |\n| --- | --- |\n| [[People/Cat\\|Cat T.]] | Designer |\n');
    notes.set(area, notes.get(area)! + '\n## relationships\n\n| Person | Role |\n| --- | --- |\n');
  }
  if (options.correspondence) notes.set(project, notes.get(project)!.replace('A legacy section.', `- [Legacy](${legacyUrl})`));
  const callsContext = 'Life/Contexts/Calls.md';
  if (options.additionalContexts) notes.set(callsContext, '# Calls\n');
  const manifest = {
    generation, vaultId: target.source, root: 'Life', projectsFolder: 'Projects', areasFolder: 'Areas',
    fingerprint: fingerprints.expected, marker: binding(marker), project: { ...binding(project), id: projectId, renameTo: renamed },
    area: { ...binding(area), id: areaId }, context: { ...binding(context), name: 'Errands', ...(options.roles && { id: contextId }) },
    ...(options.areaActions && { areaActions: true }),
    ...(options.roles && { people: [{ ...binding(person), id: personId },
      ...(options.secondPerson ? [{ ...binding(secondPerson), id: secondPersonId }] : [])] }),
    ...(options.correspondence && { correspondence: true }),
    ...(options.ownedInventory && { ownedInventory: true }),
    ...(options.additionalContexts && { additionalContexts: [{ ...binding(callsContext), name: 'Calls' }] }),
  };
  const calls: string[] = [];
  const supportFolders = new Set<string>();
  const supportIdentities = new Map<string, string>();
  const treeRows = () => [...[...notes].map(([path, text]) => ({ path, identity: hash(text) })),
    ...[...supportFolders].map(path => ({ path, identity: supportIdentities.get(path) ?? 'support folder' }))];
  const treeSignature = (rows: ReturnType<typeof treeRows>) => hash(JSON.stringify([...rows].sort((a, b) => a.path.localeCompare(b.path))));
  const checkedTree = () => treeSignature(treeRows());
  function projectFields(text: string, input: { area?: string | null; deferUntil?: string | null }) {
    const fields = properties(text);
    for (const [key, value] of [['area', input.area], ['defer-until', input.deferUntil]] as const) {
      if (value === null) delete fields[key];
      else if (value !== undefined) fields[key] = value;
    }
    return text.replace(/^---\n[\s\S]*?\n---\n/, `---\n${Object.entries(fields).map(([k, v]) => k + ': ' + v).join('\n')}\n---\n`);
  }
  const controls = { phase: 'paused', corruptLinkSave: false, partial: false, conflict: false, legacyPending: false, stopAfterCommit: false, loseSaveReply: false,
    dropSavePath: undefined as string | undefined, unavailableReceiptPath: undefined as string | undefined,
    beforeSave: undefined as (() => void) | undefined, afterSave: undefined as (() => void) | undefined,
    beforeReplay: undefined as (() => void) | undefined, dropMove: false, loseMoveReply: false,
    refuseFields: false, refuseCreation: false, refuseReplay: false, automaticReactivation: false,
    creationReference: undefined as unknown, afterThreadScan: undefined as (() => void) | undefined,
    projectsFolder: 'Projects', destinationThread: false, incompleteMoveEvidence: false,
    mixedSectionPath: undefined as string | undefined,
    badLinkEvidence: false, dropFolder: false, refuseMoveKind: undefined as string | undefined };
  const attempts: { method: string; input: any }[] = [];
  const receipts = new Map<string, { receiptHash: string; receiptPreviousHash: string | null; path: string; outcome?: 'not_saved' | 'uncertain' }>();
  const moves = new Map();
  const archivedThreads = new Set(['thr_archived']);
  const inbox = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
  const makeHost = async (selected: boolean | string) => {
    const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'fixture/Life', projectsFolder: controls.projectsFolder, automaticReactivation: controls.automaticReactivation }, sdk: {
      threads: {
        async list({ archived, offset } = {}) {
          if (offset) return [];
          return ['thr_archived', 'thr_active', 'thr_wrong_kind'].filter(id => archivedThreads.has(id) === !!archived)
            .map(id => ({ id })) as never;
        },
        async getPluginMetadata({ threadId }) {
          return threadId === 'thr_active' ? { project: { source: target.source, id: projectId } } : {};
        },
        async archive({ threadId }) {
          archivedThreads.add(threadId);
          return { archivedThreadIds: [threadId] } as never;
        },
        async experimental_listPluginMetadata({ threadIds }) {
          const threads = [
            { threadId: 'thr_archived', metadata: { project: { source: target.source, id: project } } },
            { threadId: 'thr_active', metadata: { project: { source: target.source, id: projectId }, area: { source: target.source, id: area } } },
            { threadId: 'thr_wrong_kind', metadata: { area: { source: target.source, id: project },
              ...(controls.destinationThread && { project: { source: target.source, id: renamed } }),
              ...(controls.creationReference !== undefined && { project: controls.creationReference }) } },
          ].filter(row => !threadIds || threadIds.includes(row.threadId));
          if (threadIds?.includes('thr_archived')) controls.afterThreadScan?.();
          return { threads };
        },
      },
      plugins: { async callRpc({ pluginId, input, method }: any) {
        calls.push(method);
        if (pluginId === 'fastmail' && method === 'fastmailConversationStatus')
          return { status: 'ok', unread: 0, latestAt: null, sender: null };
        assert.equal(pluginId, 'obsidian');
        if (['writeNoteSection', 'movePath', 'createNote', 'writeOwnedProjectFields', 'savePersonBio', 'replayLocalMutation', 'addSectionLink', 'moveSectionLink', 'editDatedSectionLinks'].includes(method)) {
          attempts.push({ method, input });
          if (method === 'replayLocalMutation') {
            controls.beforeReplay?.();
            if (controls.refuseReplay) throw new Error('Provider cannot prove nonpublication');
            const { type, ...prepared } = input;
            if (receipts.has(prepared.operationId) || moves.has(prepared.operationId))
              throw new Error('Provider holds an existing operation');
            input = prepared;
            method = ({ move: 'movePath', checked_move: 'movePath', add_link: 'addSectionLink', move_link: 'moveSectionLink',
              edit_dated_links: 'editDatedSectionLinks', create: 'createNote', project_fields: 'writeOwnedProjectFields', bio: 'savePersonBio', section: 'writeNoteSection' } as Record<string, string>)[type];
          }
        }
        if (method === 'vaultLocations') return { vaults: [{ id: 'fixture', root: 'Life', name: 'Generated' }], incomplete: false };
        if (method === 'inventoryRevision') return null;
        assert.equal(input.vaultId, 'fixture');
        if (method === 'gtdCohortIdentity') {
          if (controls.stopAfterCommit && db.prepare("SELECT 1 FROM gtd_cohort_requests WHERE state = 'pending'").get())
            throw new Error('sentinel-private dataset');
          return { fingerprint: fingerprints.actual, legacyPending: controls.legacyPending };
        }
        const source = { vaultId: 'fixture', name: 'Generated', lastSuccess: null, cloudConnected: false, enabled: false,
          phase: controls.phase, failure: controls.phase === 'failed' ? 'fixture_failure' : null };
        if (method === 'gtdVaultStatus') return source;
        if (method === 'vaultInventory') return {
          source,
          notes: [...notes].filter(([path]) => !input.folders || input.folders.some((root: string) => path.startsWith(root + '/')))
            .map(([path, text]) => ({ path, properties: properties(text), malformed: false })),
          folders: ['Life', 'Life/Projects', 'Life/Areas', 'Life/Contexts',
            'Life/Projects/Deferred', 'Life/Projects/Done', ...supportFolders], incomplete: controls.partial,
        };
        if (method === 'moveReceipt') return moves.get(input.operationId) ?? null;
        if (method === 'projectMoveEvidence') {
          if (controls.incompleteMoveEvidence || !notes.has(input.path)) throw new Error('sentinel-private incomplete evidence');
          const note = notes.get(input.path)!;
          function projectProof(subject: string) {
            const pair = input.pair as { path: string; destination: string } | undefined;
            let rows = treeRows().map(row => row.path === input.path ? { ...row, identity: hash(subject) } : row);
            const revision = treeSignature(rows);
            if (pair) {
              const names = [pair.path, pair.destination].map(path => path.slice(0, -3));
              rows = rows.filter(row => names.some(name => row.path === name + '.md' || row.path === name ||
                row.path.startsWith(name + '/') || notes.get(row.path)?.includes('[[' + name)));
            }
            const current = treeSignature(rows);
            const projected = [];
            const paths = new Set(treeRows().map(row => row.path));
            for (const step of input.steps) {
              if (!paths.has(step.path) || [...paths].some(path => path.toLowerCase() === step.destination.toLowerCase()))
                throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'Synthetic move conflict' });
              const relocate = (path: string) => path === step.path || step.kind === 'folder' && path.startsWith(step.path + '/')
                ? step.destination + path.slice(step.path.length) : path;
              for (const path of [...paths]) { paths.delete(path); paths.add(relocate(path)); }
              rows = rows.map(row => ({ ...row, path: relocate(row.path) }));
              projected.push(treeSignature(rows));
            }
            return { revision, noteHash: hash(subject), current, projected };
          }
          const proof = projectProof(note);
          if (input.saveOperationId) {
            const receipt = receipts.get(input.saveOperationId);
            assert.ok(receipt);
            assert.equal(receipt.path, input.path);
            assert.equal(receipt.receiptHash, proof.noteHash);
          }
          return { ...proof, noteIdentity: hash(projectId),
            current: controls.badLinkEvidence && input.path !== project ? hash('wrong targets') : proof.current,
            ...(input.pair && { affected: true }),
            ...(input.deferUntil !== undefined && { afterSave: { ...projectProof(projectFields(note, input)),
              ...(input.pair && { revision: hash(projectId) }) } }),
            ...(input.saveOperationId && { savedRevision: input.pair ? hash(projectId) : proof.revision }) };
        }
        if (method === 'noteSaveReceipt') {
          const receipt = receipts.get(input.operationId);
          return receipt && receipt.path === input.path ? { outcome: receipt.outcome ?? 'saved_locally_pending_sync',
            hash: receipt.receiptHash, previousHash: receipt.receiptPreviousHash } : null;
        }
        if (method === 'createNote') {
          if (controls.dropSavePath === input.path) throw new Error('sentinel-private pre-dispatch failure');
          if (controls.refuseCreation) {
            receipts.set(input.operationId, { receiptHash: hash(input.text), receiptPreviousHash: null, path: input.path, outcome: 'not_saved' });
            if (controls.loseSaveReply) throw new Error('sentinel-private reply');
            return { operationId: input.operationId, outcome: 'not_saved' };
          }
          if (notes.has(input.path)) return { operationId: input.operationId, outcome: 'not_saved', reason: 'conflict' };
          notes.set(input.path, input.text);
          receipts.set(input.operationId, { receiptHash: hash(input.text), receiptPreviousHash: null, path: input.path });
          controls.afterSave?.();
          if (controls.loseSaveReply) throw new Error('sentinel-private reply');
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        if (method === 'movePath' && input.expectedTree && (controls.refuseMoveKind === input.kind || input.expectedTree !== checkedTree())) {
          const { expectedHash, expectedTree, ...move } = input;
          const result = { ...move, outcome: 'not_moved' };
          moves.set(input.operationId, { ...result, localExpectedHash: expectedHash, localExpectedTree: expectedTree });
          return result;
        }
        if (method === 'movePath' && input.kind === 'folder') {
          if (controls.dropFolder) throw new Error('sentinel-private before folder dispatch');
          assert.ok(supportFolders.delete(input.path));
          supportFolders.add(input.destination);
          const identity = supportIdentities.get(input.path);
          if (identity) {
            supportIdentities.delete(input.path);
            supportIdentities.set(input.destination, identity);
          }
          for (const path of [...notes.keys()].filter(path => path.startsWith(input.path + '/'))) {
            notes.set(input.destination + path.slice(input.path.length), notes.get(path)!);
            notes.delete(path);
          }
          const { expectedTree, ...move } = input;
          const result = { ...move, outcome: 'moved_locally_pending_sync' };
          moves.set(input.operationId, { ...result, localExpectedTree: expectedTree });
          return result;
        }
        const text = notes.get(input.path);
        if (text === undefined) throw new Error('missing fixture note');
        const previousHash = hash(text);
        if (method === 'noteEvidence') {
          if (input.operationId && input.path === controls.unavailableReceiptPath)
            throw new Error('sentinel-private unavailable receipt');
          if (controls.conflict && input.requireUnconflicted && [project, renamed].includes(input.path))
            throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'sentinel-private conflict' });
          const receipt = receipts.get(input.operationId);
          const required = input.requiredSection && section(text, input.requiredSection);
          if (input.requiredSection && !required) throw new Error('missing section');
          return { hash: input.requiredSection === 'relationships' && input.path === controls.mixedSectionPath
              ? hash('mixed section revision') : previousHash, properties: properties(text),
            receipt: receipt && receipt.path === input.path ? receipt.outcome ?? 'saved_locally_pending_sync' : null,
            ...(receipt && receipt.path === input.path && { receiptHash: receipt.receiptHash, receiptPreviousHash: receipt.receiptPreviousHash }),
            ...(required && { section: required.text }),
            ...(input.personBio && section(text, 'Bio') && { bio: section(text, 'Bio')!.text }) };
        }
        if (method === 'readPerson') return { hash: previousHash, properties: properties(text), avatar: null };
        if (method === 'previewOwnedFields' || method === 'writeOwnedProjectFields' || method === 'savePersonBio') {
          const fieldsWrite = method === 'writeOwnedProjectFields' || input.type === 'project_fields';
          if (!fieldsWrite) assert.equal(input.root, 'Life');
          if (input.expectedHash !== previousHash) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
          const updated = fieldsWrite ? projectFields(text, input) :
            section(text, 'Bio')?.replace(input.bio) ?? text + '\n## Bio\n\n' + input.bio + '\n';
          if (method === 'previewOwnedFields') return { hash: hash(updated) };
          if (controls.dropSavePath === input.path) throw new Error('sentinel-private pre-dispatch failure');
          if (controls.refuseFields) {
            if (controls.loseSaveReply) {
              receipts.set(input.operationId, { receiptHash: hash(updated), receiptPreviousHash: previousHash, path: input.path, outcome: 'not_saved' });
              throw new Error('sentinel-private reply');
            }
            return { operationId: input.operationId, outcome: 'not_saved', reason: 'busy' };
          }
          notes.set(input.path, updated);
          receipts.set(input.operationId, { receiptHash: hash(updated), receiptPreviousHash: previousHash, path: input.path });
          controls.afterSave?.();
          if (controls.loseSaveReply) throw new Error('sentinel-private reply');
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        if (method === 'readNoteSection') return { hash: input.path === controls.mixedSectionPath ? hash('mixed section revision') : previousHash,
          text: section(text, input.heading)?.text ?? '' };
        const readLinks = (text: string, heading: string) => ({ incomplete: false,
          links: fixtureLinks(section(text, heading)?.text ?? '').map(({ line: _, ...link }) => link) });
        if (method === 'readSectionLinks') return { hash: previousHash, ...readLinks(text, input.heading) };
        if (method === 'previewCorrespondencePatch') {
          assert.equal(input.expectedHash, previousHash);
          const method = { add_link: 'addSectionLink', move_link: 'moveSectionLink', edit_dated_links: 'editDatedSectionLinks' }[input.type as string];
          const updated = fixtureLinkEdit(text, method!, input);
          return { hash: hash(updated), sections: ['Active conversations', 'Archived conversations', 'Correspondence', 'Snoozed conversations']
            .map(heading => readLinks(updated, heading)) };
        }
        if (method === 'readSectionTask') return { text: next };
        if (method === 'addSectionLink' || method === 'moveSectionLink' || method === 'editDatedSectionLinks') {
          if (controls.dropSavePath === input.path) throw new Error('sentinel-private pre-dispatch failure');
          controls.beforeSave?.();
          if (input.expectedHash !== hash(notes.get(input.path)!)) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
          const prepared = fixtureLinkEdit(text, method, input);
          const updated = controls.corruptLinkSave ? prepared.replace(input.title, 'Different saved title') : prepared;
          notes.set(input.path, updated);
          receipts.set(input.operationId, { receiptHash: hash(updated), receiptPreviousHash: previousHash, path: input.path });
          controls.afterSave?.();
          if (controls.loseSaveReply) throw new Error('sentinel-private reply');
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        if (method === 'writeNoteSection') {
          if (controls.dropSavePath === input.path) throw new Error('sentinel-private pre-dispatch failure');
          controls.beforeSave?.();
          if (input.expectedHash !== hash(notes.get(input.path)!))
            return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
          const updated = section(text, input.heading)!.replace(input.text);
          notes.set(input.path, updated);
          receipts.set(input.operationId, { receiptHash: hash(updated), receiptPreviousHash: previousHash, path: input.path });
          controls.afterSave?.();
          if (controls.loseSaveReply) throw new Error('sentinel-private reply');
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        if (method === 'movePath') {
          if (controls.dropMove) throw new Error('sentinel-private before dispatch');
          assert.equal(previousHash, input.expectedHash);
          assert.equal(notes.has(input.destination), false);
          notes.set(input.destination, text);
          notes.delete(input.path);
          const { expectedHash, expectedTree, ...move } = input;
          const result = { ...move, outcome: 'moved_locally_pending_sync' };
          moves.set(input.operationId, { ...result, localExpectedHash: expectedHash, localExpectedTree: expectedTree });
          if (controls.loseMoveReply) throw new Error('sentinel-private move reply');
          return result;
        }
        assert.fail(method);
      } },
    } });
    await plugin({ ...host.bb, storage: { ...host.bb.storage, database: () => db } },
      selected ? { cohortManifest: typeof selected === 'string' ? selected : JSON.stringify(manifest),
        ...(options.researchBio && { researchBio: async () => ({
          outcome: 'draft' as const, text: 'Example painter.', sources: [{ title: 'Example', url: 'https://example.com/artist' }],
        }) }),
      } : undefined);
    return host;
  };
  let host = await makeHost(!options.oldPending && !options.disabled);
  const open = async (selected: boolean | string = true) => {
    await host.harness.lifecycle.dispose();
    db.close();
    db = new Database(openedFile, { fileMustExist: true });
    host = await makeHost(selected);
  };
  t.after(async () => { await host.harness.lifecycle.dispose(); db.close(); await rm(temp, { recursive: true, force: true }); });
  const rpc = (method: string, input: unknown, caller?: typeof inbox) => host.harness.behavior.callRpc(method, input, caller);
  const cli = async (...args: string[]) => {
    const result = await host.harness.behavior.runCli(args);
    return { code: result.exitCode, value: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
  const count = (table: string) => (db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
  const drain = async () => {
    db.exec("UPDATE gtd_mutations SET retry_at = 0 WHERE state = 'pending'");
    await host.harness.behavior.runSchedule('deliver-mutations');
  };
  const tool = async (name: string, args: object) => {
    const response = await host.harness.behavior.callAgentTool(name, args, { threadId: 'fixture' });
    assert.ok(typeof response !== 'string');
    return JSON.parse((response.content[0] as { text: string }).text);
  };
  const listed = () => cli('actions', 'list', '--kind', 'project', '--source', target.source, '--id', target.id, '--json')
    .then(row => row.value as { version: string; actions: { status: string; text: string; line: number }[] });
  return { cli, rpc, tool, listed, notes, calls, controls, count, open, drain, receipts, fingerprints, inbox, attempts, moves, manifest, archivedThreads, supportFolders, supportIdentities,
    async restore(path: string) { openedFile = path; await open(); },
    get host() { return host; }, get db() { return db; } };
}

test('cohort routes normal action reads and writes through SQLite and preserves surrounding Markdown', async t => {
  const f = await fixture(t);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const versions = await f.listed();
  assert.equal(versions.actions[0].text, next);
  f.calls.length = 0;
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: project }), { text: next });
  assert.equal((await f.tool('gtd_list_actions', target)).version, versions.version);
  assert.equal(f.calls.includes('vaultInventory'), false);
  assert.equal(f.calls.includes('readNoteSection'), false);

  const operationId = noteOperationId();
  const change = { ...target, operationId, change: { operation: 'edit', line: 1, version: versions.version, status: 'done' } };
  const completed = await f.rpc('changeNoteAction', change) as { outcome: string; completionVersion: string };
  assert.equal(completed.outcome, 'saved_locally_pending_sync');
  assert.equal(f.notes.get(project), initial.replace('[ ]', '[x]'));
  assert.equal((await f.tool('gtd_inspect_action_save', { operationId })).status, 'confirmed_local_save');
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: projectId }), { text: null });
  assert.equal((await f.rpc('changeNoteAction', { ...target, operationId: noteOperationId(), change: {
    operation: 'undoCompletion', sectionVersion: completed.completionVersion, line: 1,
  } }) as any).outcome, 'saved_locally_pending_sync');
  assert.equal((await f.tool('gtd_add_action', { ...target, text: 'Clean brushes', contexts: ['Errands'] })).outcome, 'saved_locally_pending_sync');
  const list = await f.listed();
  assert.equal((await f.tool('gtd_delete_action', { ...target, line: 1, version: list.version })).outcome, 'saved_locally_pending_sync');
  assert.equal(f.notes.get(project), initial);
  assert.equal(f.count('gtd_action_publications'), 0);
  const requests = f.count('gtd_action_requests');
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(f.count('gtd_action_requests'), requests);
  const browse = await f.rpc('browseActions', null) as { actions: { id: string; text: string; areas: { id: string; title: string }[] }[] };
  assert.deepEqual(browse.actions.find(row => row.id === project)?.areas, [{ id: area, title: 'Studio' }]);
});

test('a fenced recovery copy settles only exact retained receipts and survives unavailable receipt evidence', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal((await f.cli('cohort', 'rename')).code, 0);
  const areaTarget = { kind: 'area', source: target.source, id: areaId };
  const areaAction = { requestId: randomUUID(), target: areaTarget, text: 'Store the brushes' };
  const input = { source: target.source, id: projectId, url: 'https://app.fastmail.com/mail/recovery',
    title: 'Approved generated link', operationId: noteOperationId() };
  const checkLink = () => f.rpc('inspectReviewCorrespondence', {
    source: input.source, id: input.id, url: input.url, operationId: input.operationId,
  }, f.inbox);
  f.controls.dropSavePath = renamed;
  assert.equal((await f.rpc('addCorrespondence', input, f.inbox) as { state: string }).state, 'uncertain');
  f.controls.dropSavePath = area;
  assert.equal(await f.rpc('addAction', areaAction, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await f.rpc('mutationOutcome', { requestId: areaAction.requestId }, f.inbox), 'pending');
  assert.equal(f.count("gtd_cohort_requests WHERE state = 'pending'"), 2);

  function tables(db: Database.Database) {
    return Object.fromEntries(db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT IN ('sqlite_sequence', 'gtd_cohort_recovery') ORDER BY name"
    ).all().map(({ name }) => [name, db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all()]));
  }
  const checkpoint = tables(f.db);
  const backup = (await f.cli('cohort', 'backup')).value as { path: string; recoveryId: string };
  t.after(() => rm(dirname(backup.path), { recursive: true, force: true }));
  assert.equal(dirname(dirname(backup.path)), dirname(f.db.name));
  assert.equal((await stat(dirname(backup.path))).mode & 0o777, 0o700);
  assert.equal((await stat(backup.path)).mode & 0o777, 0o600);
  const copy = new Database(backup.path, { readonly: true, fileMustExist: true });
  assert.deepEqual(tables(copy), checkpoint);
  copy.close();

  assert.equal(f.receipts.size, 0);
  f.controls.dropSavePath = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(f.receipts.size, 2);
  const later = { requestId: randomUUID(), target, text: 'Accepted after the backup' };
  assert.equal(await f.rpc('addAction', later, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await f.rpc('mutationOutcome', { requestId: later.requestId }, f.inbox), 'applied');
  assert.equal(await checkLink(), 'linked');
  const notes = [...f.notes];
  const writes = f.attempts.length;
  const calls = f.calls.length;
  await f.restore(backup.path);
  assert.deepEqual((await f.cli('cohort', 'recovery-status')).value, {
    recoveryId: backup.recoveryId, state: 'fenced', pending: true,
  });
  assert.deepEqual(f.host.harness.inspection.registrations.schedules, []);
  assert.equal(f.calls.length, calls);
  await assert.rejects(f.rpc('addAction', later, f.inbox), { code: 'conflict' });
  await assert.rejects(f.rpc('mutationOutcome', { requestId: later.requestId }, f.inbox), { code: 'conflict' });
  await assert.rejects(f.rpc('mutationOutcome', { requestId: areaAction.requestId }, f.inbox), { code: 'conflict' });
  await assert.rejects(checkLink(), { code: 'conflict' });
  await assert.rejects(f.tool('gtd_list_actions', target));
  assert.equal(f.calls.length, calls);

  f.controls.unavailableReceiptPath = area;
  const inspect = async () => (await f.cli('cohort', 'recover')).value;
  const unavailable = await inspect();
  assert.equal(unavailable.project, 'receipt_checked');
  assert.equal(unavailable.area, 'unavailable');
  assert.equal(unavailable.vault, 'newer_or_unconfirmed_revision');
  const logs = JSON.stringify(f.host.harness.inspection.logEntries);
  assert.match(logs, /GTD cohort_recovery area unavailable/);
  assert.doesNotMatch(logs, /sentinel-private|Approved generated link/);
  assert.equal(f.count("gtd_cohort_requests WHERE state = 'pending'"), 1);
  await f.open();
  f.controls.unavailableReceiptPath = undefined;
  const resumed = await inspect();
  assert.equal(resumed.project, 'settled');
  assert.equal(resumed.area, 'receipt_checked');
  assert.equal(resumed.vault, 'newer_or_unconfirmed_revision');
  assert.equal(f.count("gtd_cohort_requests WHERE state = 'pending'"), 0);
  assert.equal(f.db.prepare('SELECT 1 FROM gtd_mutations WHERE request_id = ?').get(later.requestId), undefined);
  const settled = tables(f.db);
  assert.equal((await inspect()).area, 'settled');
  assert.deepEqual(tables(f.db), settled);
  assert.deepEqual([...f.notes], notes);
  assert.equal(f.attempts.length, writes);
  await assert.rejects(checkLink(), { code: 'conflict' });
  await assert.rejects(f.open(false), /manifest is required/u);
});

test('matching pre-save bytes without a retained receipt never permit replay from recovery', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  await f.cli('cohort', 'sync');
  f.controls.dropSavePath = project;
  const input = { source: target.source, id: projectId, url: 'https://app.fastmail.com/mail/missing-receipt',
    title: 'Unconfirmed generated link', operationId: noteOperationId() };
  assert.equal((await f.rpc('addCorrespondence', input, f.inbox) as { state: string }).state, 'uncertain');
  const { path } = (await f.cli('cohort', 'backup')).value;
  t.after(() => rm(dirname(path), { recursive: true, force: true }));
  f.controls.dropSavePath = undefined;
  const writes = f.attempts.length;
  await f.restore(path);
  for (const vaultState of ['checkpoint_revisions_match', 'newer_or_unconfirmed_revision']) {
    const evidence = (await f.cli('cohort', 'recover')).value;
    assert.equal(evidence.project, 'receipt_not_found');
    assert.equal(evidence.vault, vaultState);
    await assert.rejects(f.rpc('inspectReviewCorrespondence', {
      source: input.source, id: input.id, url: input.url, operationId: input.operationId,
    }, f.inbox));
    await f.open();
    if (vaultState === 'checkpoint_revisions_match') {
      // Even identical projected bytes do not establish who saved them.
      f.notes.set(project, fixtureLinkEdit(f.notes.get(project)!, 'addSectionLink', {
        ...input, heading: 'Active conversations',
      }));
    }
  }
  assert.equal(f.count("gtd_cohort_requests WHERE state = 'pending'"), 1);
  assert.equal(f.receipts.size, 0);
  assert.equal(f.attempts.length, writes);
});

test('fenced recovery settles an exact action receipt after a later action changes the note', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const original = { requestId: randomUUID(), target, text: 'Original approved action' };
  f.controls.dropSavePath = project;
  assert.equal(await f.rpc('addAction', original, f.inbox), 'accepted');
  await f.drain();
  const { path } = (await f.cli('cohort', 'backup')).value;
  const [attempt] = f.attempts;
  const operation = attempt.input.operationId;

  f.controls.dropSavePath = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const retained = f.receipts.get(operation)!;
  assert.deepEqual(f.attempts[1], { method: 'replayLocalMutation', input: { ...attempt.input, type: 'section' } });
  assert.equal(retained.receiptPreviousHash, attempt.input.expectedHash);
  await f.drain();
  assert.equal(await f.rpc('mutationOutcome', { requestId: original.requestId }, f.inbox), 'applied');
  const later = { requestId: randomUUID(), target, text: 'Approved after the backup' };
  assert.equal(await f.rpc('addAction', later, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await f.rpc('mutationOutcome', { requestId: later.requestId }, f.inbox), 'applied');
  const laterNote = f.notes.get(project)!;
  const laterReceipt = f.receipts.get(f.attempts.at(-1)!.input.operationId)!;
  assert.equal(laterReceipt.receiptHash, hash(laterNote));

  const writes = f.attempts.length;
  await f.restore(path);
  const inspect = async () => (await f.cli('cohort', 'recover')).value;
  const request = () => f.db.prepare<[string], { state: string; save_id: string }>(
    'SELECT state, save_id FROM gtd_cohort_requests WHERE id = ?').get('plugin:' + original.requestId);
  f.receipts.set(operation, laterReceipt);
  assert.equal((await inspect()).project, 'receipt_mismatch_held');
  f.receipts.set(operation, { ...retained, outcome: 'uncertain' });
  assert.equal((await inspect()).project, 'receipt_uncertain_held');
  f.receipts.set(operation, { ...retained, outcome: 'not_saved' });
  assert.equal((await inspect()).project, 'receipt_refused_held');
  assert.deepEqual(request(), { state: 'pending', save_id: operation });

  f.receipts.set(operation, retained);
  const result = await inspect();
  assert.equal(result.project, 'receipt_checked');
  assert.equal(result.vault, 'newer_or_unconfirmed_revision');
  assert.deepEqual(request(), { state: 'applied', save_id: operation });
  const checkpoint = JSON.parse(f.db.prepare<[], { state: string }>(
    'SELECT state FROM gtd_cohort_scope WHERE singleton = 1').get()!.state);
  assert.equal(checkpoint.baseline.hash, retained.receiptHash);
  assert.ok(checkpoint.baseline.actions.some((action: { title: string }) => action.title === original.text));
  assert.ok(!checkpoint.baseline.actions.some((action: { title: string }) => action.title === later.text));
  for (const input of [original, later, { ...later, requestId: randomUUID() }]) {
    await assert.rejects(f.rpc('addAction', input, f.inbox), { code: 'conflict' });
    await assert.rejects(f.rpc('mutationOutcome', { requestId: input.requestId }, f.inbox), { code: 'conflict' });
  }
  assert.equal(f.count("gtd_cohort_requests WHERE owner_kind = 'project'"), 1);
  assert.equal((await inspect()).project, 'settled');
  assert.equal(f.notes.get(project), laterNote);
  assert.equal(f.attempts.length, writes);
});

test('completed catalog creations do not hold fenced recovery revision checks', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const created = await f.tool('gtd_create_project_in_area', { source: target.source, id: area, name: 'Mix colors' });
  assert.equal(created.state, 'created');
  const id = properties(f.notes.get(created.id)!).id;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const { path, recoveryId } = (await f.cli('cohort', 'backup')).value;
  await f.restore(path);
  assert.deepEqual((await f.cli('cohort', 'recovery-status')).value, { recoveryId, state: 'fenced', pending: false });
  assert.deepEqual((await f.cli('cohort', 'recover')).value, {
    recoveryId, state: 'fenced', project: 'settled', area: 'settled', vault: 'checkpoint_revisions_match',
    createdProjects: [{ id, state: 'settled' }],
  });
});

const fullCohort = { areaActions: true, roles: true, correspondence: true, ownedInventory: true } as const;

async function createTwoProjects(f: Awaited<ReturnType<typeof fixture>>) {
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const source = target.source;
  const panel = await f.rpc('createProject', { source, id: area, name: 'Mix colors', operationId: noteOperationId() });
  const agent = await f.tool('gtd_create_project_in_area', { source, id: area, name: 'Clean brushes' });
  const firstPath = 'Life/Projects/Mix colors.md';
  const secondPath = 'Life/Projects/Clean brushes.md';
  assert.deepEqual(panel, { state: 'created', id: firstPath });
  assert.equal(agent.state, 'created');
  assert.equal(agent.id, secondPath);
  const ref = (path: string) => ({ kind: 'project' as const, source, id: properties(f.notes.get(path)!).id });
  return { first: ref(firstPath), second: ref(secondPath), firstPath, secondPath };
}

test('created Projects isolate action, role and link writers through their ordinary entry points', async t => {
  const f = await fixture(t, fullCohort);
  const original = [f.notes.get(project), f.notes.get(area)];
  const { first, second, firstPath, secondPath } = await createTwoProjects(f);
  const list = (owner: typeof first) => f.tool('gtd_list_actions', owner);
  const roles = (owner: typeof first) => f.tool('gtd_list_relationships', owner);
  const links = (owner: typeof first) => f.tool('gtd_list_correspondence', { source: owner.source, id: owner.id });
  const emptyVersion = (await list(first)).version;
  assert.notEqual(emptyVersion, (await list(second)).version);
  assert.equal(f.count("gtd_action_owners WHERE kind = 'project'"), 3);
  const url = 'https://app.fastmail.com/mail/created-owners';
  const changeRole = { operation: 'set', person, role: 'Painter' };
  const linkInput = { source: target.source, title: 'Generated mail', url };
  const firstRole = { ...first, version: (await roles(first)).version, operationId: noteOperationId(), changes: [changeRole] };
  const secondRole = { ...second, version: (await roles(second)).version, operationId: noteOperationId(), changes: [changeRole] };
  const firstLink = { ...linkInput, id: first.id, operationId: noteOperationId() };
  const secondLink = { ...linkInput, id: secondPath, operationId: noteOperationId() };

  assert.equal((await f.tool('gtd_add_action', { ...first, text: 'Errands', contexts: ['Errands'] })).outcome, 'saved_locally_pending_sync');
  const addSecond = { ...second, id: secondPath, operationId: noteOperationId(), change: { operation: 'add', text: 'Errands', contexts: ['Errands'] } };
  assert.equal((await f.rpc('changeNoteAction', { ...addSecond, change: { ...addSecond.change, version: emptyVersion } }) as any).reason, 'changed');
  assert.equal((await f.rpc('changeNoteAction', addSecond) as any).outcome, 'saved_locally_pending_sync');
  const savedActions = f.db.prepare("SELECT id, title, owner_id FROM gtd_action_rows WHERE title = 'Errands'").all() as
    { id: string; title: string; owner_id: string }[];
  assert.deepEqual(new Set(savedActions.map(row => row.owner_id)), new Set([first.id, second.id]));
  assert.equal(new Set(savedActions.map(row => row.id)).size, 2);

  assert.equal((await f.tool('gtd_update_relationships', firstRole)).outcome, 'saved_locally_pending_sync');
  assert.deepEqual((await roles(second)).relationships, []);
  assert.equal((await f.tool('gtd_update_relationships', { ...secondRole, operationId: firstRole.operationId })).reason, 'changed');
  assert.equal((await f.tool('gtd_update_relationships', secondRole)).outcome, 'saved_locally_pending_sync');
  assert.equal((await f.rpc('addCorrespondence', firstLink, f.inbox) as any).state, 'added');
  assert.deepEqual((await links(second)).conversations, []);
  assert.equal((await f.rpc('addCorrespondence', { ...secondLink, operationId: firstLink.operationId }, f.inbox) as any).reason, 'changed');
  assert.equal((await f.rpc('addCorrespondence', secondLink, f.inbox) as any).state, 'added');

  f.calls.length = 0;
  const reads = await f.rpc('browseActions', null) as { actions: { id: string; next: boolean; text: string }[] };
  for (const [owner, path] of [[first, firstPath], [second, secondPath]] as const) {
    assert.equal((await list(owner)).actions[0].text, 'Errands [[Contexts/Errands]]');
    assert.deepEqual(await f.rpc('readNextAction', { source: owner.source, id: owner.id }), { text: 'Errands [[Contexts/Errands]]' });
    assert.deepEqual(reads.actions.filter(row => row.id === path).map(row => [row.text, row.next]), [['Errands [[Contexts/Errands]]', true]]);
    assert.equal((await roles(owner)).relationships[0].role, changeRole.role);
    assert.equal((await links(owner)).conversations[0].title, linkInput.title);
    assert.equal((await f.rpc('readCorrespondence', { source: owner.source, id: owner.id }) as any).active.links[0].url, url);
  }
  await f.rpc('readAreaMailStatus', { source: target.source, areaId: area, status: 'active' });
  const related = await f.tool('gtd_list_person_relationships', { source: target.source, id: person });
  assert.deepEqual(new Set(related.relationships.filter((row: { role: string }) => row.role === changeRole.role)
    .map((row: { id: string }) => row.id)), new Set([firstPath, secondPath]));
  assert.ok(!f.calls.some(method => ['vaultInventory', 'readNoteSection', 'readSectionLinks', 'readSectionTask'].includes(method)));
  const complete = async (owner: typeof first) => f.rpc('changeNoteAction', { ...owner, operationId: noteOperationId(),
    change: { operation: 'edit', line: 1, version: (await list(owner)).version, status: 'done' } }) as
    Promise<{ outcome: string; completionVersion: string }>;
  const completedFirst = await complete(first);
  const completedSecond = await complete(second);
  assert.equal(completedFirst.outcome, 'saved_locally_pending_sync');
  assert.equal(completedSecond.outcome, 'saved_locally_pending_sync');
  const undo = (owner: typeof first, sectionVersion: string) => f.rpc('changeNoteAction', { ...owner, operationId: noteOperationId(),
    change: { operation: 'undoCompletion', line: 1, sectionVersion } });
  assert.deepEqual(await undo(second, completedFirst.completionVersion), { outcome: 'not_saved', reason: 'changed' });
  assert.deepEqual(await undo(first, completedFirst.completionVersion), { outcome: 'saved_locally_pending_sync' });
  assert.equal((await list(first)).actions[0].status, 'todo');
  assert.equal((await list(second)).actions[0].status, 'done');
  const [conversation] = (await links(first)).conversations;
  await f.tool('gtd_archive_correspondence', { source: first.source, id: first.id, conversationId: conversation.conversationId,
    operationId: noteOperationId() });
  assert.equal((await links(first)).conversations[0].status, 'archived');
  assert.equal((await links(second)).conversations[0].status, 'active');
  assert.deepEqual([f.notes.get(project), f.notes.get(area)], original);
  assert.ok(f.attempts.every(({ input }) => [firstPath, secondPath].includes(input.path)));
});

test('two created owners keep independent pending attempts through restart and exact approval checks', async t => {
  const f = await fixture(t, fullCohort);
  const original = [f.notes.get(project), f.notes.get(area)];
  const { first, second, firstPath, secondPath } = await createTwoProjects(f);
  const action = { requestId: randomUUID(), target: first, text: 'Errands' };
  const link = { source: second.source, id: second.id, url: 'https://app.fastmail.com/mail/created-pending',
    title: 'Generated pending mail', operationId: noteOperationId() };
  const outcome = () => f.rpc('mutationOutcome', { requestId: action.requestId }, f.inbox);
  const inspect = (id = link.id) => f.rpc('inspectReviewCorrespondence',
    { source: link.source, id, url: link.url, operationId: link.operationId }, f.inbox);

  f.controls.loseSaveReply = true;
  assert.equal(await f.rpc('addAction', action, f.inbox), 'accepted');
  await f.drain();
  const saved = f.attempts.at(-1)!.input;
  assert.equal(saved.path, firstPath);
  assert.ok(f.receipts.has(saved.operationId));
  assert.equal(await outcome(), 'pending');
  assert.equal(await f.rpc('mutationCommitState', { requestId: action.requestId }, f.inbox), 'committed');
  f.controls.loseSaveReply = false;
  f.controls.dropSavePath = secondPath;
  assert.equal((await f.rpc('addCorrespondence', link, f.inbox) as any).state, 'uncertain');
  const dropped = f.attempts.at(-1)!.input;
  assert.equal(dropped.path, secondPath);
  assert.equal(dropped.operationId, link.operationId);
  assert.equal(await inspect(), 'receipt_missing');
  assert.equal(await inspect(first.id), 'unavailable');
  assert.deepEqual(f.db.prepare("SELECT owner_id, save_id FROM gtd_cohort_requests WHERE state = 'pending' ORDER BY rowid").all(),
    [{ owner_id: first.id, save_id: saved.operationId }, { owner_id: second.id, save_id: dropped.operationId }]);
  assert.equal(await f.rpc('addAction', { ...action, target: second }, f.inbox), 'rejected');
  assert.equal((await f.rpc('addCorrespondence', { ...link, id: first.id }, f.inbox) as any).reason, 'changed');

  const { path: backup } = (await f.cli('cohort', 'backup')).value;
  const authority = f.db.name;
  const writes = f.attempts.length;
  await f.restore(backup);
  assert.equal((await f.cli('cohort', 'recovery-status')).value.pending, true);
  await assert.rejects(outcome(), { code: 'conflict' });
  await assert.rejects(inspect(), { code: 'conflict' });
  const evidence = (await f.cli('cohort', 'recover')).value;
  assert.deepEqual(evidence.createdProjects, [{ id: first.id, state: 'receipt_checked' }, { id: second.id, state: 'receipt_not_found' }]);
  assert.equal(evidence.vault, 'checkpoint_revisions_match');
  assert.equal(f.attempts.length, writes);

  await f.restore(authority);
  f.controls.dropSavePath = undefined;
  f.controls.refuseReplay = true;
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'receipt');
  await f.drain();
  assert.equal(await outcome(), 'applied');
  assert.equal(await inspect(), 'receipt_missing');
  assert.equal(f.attempts.filter(row => row.input.operationId === saved.operationId).length, 1);
  f.controls.refuseReplay = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.deepEqual(f.attempts.at(-1), { method: 'replayLocalMutation', input: { ...dropped, type: 'add_link' } });
  assert.equal(await inspect(), 'linked');
  assert.equal(await inspect(first.id), 'unavailable');
  assert.equal(f.count("gtd_cohort_requests WHERE state = 'pending'"), 0);
  assert.equal(f.db.prepare<[string], { n: number }>('SELECT count(*) AS n FROM gtd_action_journal JOIN gtd_action_requests USING (sequence) WHERE request_id = ?')
    .get('direct:' + generation + ':plugin:' + action.requestId)?.n, 1);
  assert.equal(f.db.prepare<[string], { n: number }>('SELECT count(*) AS n FROM gtd_cohort_owned_changes WHERE request_id = ?')
    .get('correspondence:' + link.operationId)?.n, 1);
  assert.equal(f.notes.get(firstPath)!.match(/\[ \] Errands/g)?.length, 1);
  assert.equal(f.notes.get(secondPath)!.split(link.url).length, 2);
  const lostReply = { ...link, url: 'https://app.fastmail.com/mail/created-lost-link-reply', operationId: noteOperationId() };
  const inspectLost = () => f.rpc('inspectReviewCorrespondence', {
    source: lostReply.source, id: lostReply.id, url: lostReply.url, operationId: lostReply.operationId,
  }, f.inbox);
  f.controls.loseSaveReply = true;
  assert.equal((await f.rpc('addCorrespondence', lostReply, f.inbox) as any).state, 'uncertain');
  assert.equal(await inspectLost(), 'receipt_uncertain');
  await f.open();
  f.controls.loseSaveReply = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(await inspectLost(), 'linked');
  assert.equal(f.attempts.filter(row => row.input.operationId === lostReply.operationId).length, 1);
  assert.deepEqual([f.notes.get(project), f.notes.get(area)], original);
});

test('created-owner writers hold pending, refused and ambiguous bindings without a legacy save', async t => {
  const f = await fixture(t, fullCohort);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const source = target.source;
  const input = { source, id: area, name: 'Mix colors', operationId: noteOperationId() };
  const path = 'Life/Projects/Mix colors.md';
  f.controls.loseSaveReply = true;
  assert.deepEqual(await f.rpc('createProject', input), { state: 'uncertain' });
  f.controls.loseSaveReply = false;
  const text = f.notes.get(path)!;
  const id = properties(text).id;
  const owner = { kind: 'project', source, id };
  const add = (id: string) => f.rpc('addAction', { requestId: randomUUID(), target: { ...owner, id }, text: 'Errands' }, f.inbox);
  assert.equal(await add(id), 'rejected');
  assert.equal(await add(path), 'rejected');
  assert.equal(f.count('gtd_cohort_owner_state'), 0);
  const receipt = f.receipts.get(input.operationId)!;
  f.receipts.set(input.operationId, { ...receipt, receiptPreviousHash: hash('unexpected predecessor') });
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'receipt');
  assert.equal(await add(id), 'rejected');
  f.receipts.set(input.operationId, receipt);
  assert.deepEqual(await f.rpc('createProject', input), { state: 'created', id: path });

  f.controls.refuseCreation = true;
  assert.deepEqual(await f.rpc('createProject', { ...input, name: 'Refused', operationId: noteOperationId() }), { state: 'blocked' });
  f.controls.refuseCreation = false;
  const refused = f.attempts.at(-1)!.input;
  assert.equal(await add(properties(refused.text).id), 'rejected');
  assert.equal(await add(refused.path), 'rejected');
  const writes = f.attempts.length;
  const state = await f.tool('gtd_list_relationships', owner);
  const link = { source, id, url: 'https://app.fastmail.com/mail/held-owner', title: 'Generated', operationId: noteOperationId() };
  const role = { ...owner, version: state.version, operationId: noteOperationId(), changes: [{ operation: 'set', person, role: 'Painter' }] };
  f.notes.set(path, text.replace(id, 'project-' + randomUUID()));
  assert.equal((await f.tool('gtd_add_action', { ...owner, text: 'Errands' })).outcome, 'not_saved');
  assert.equal((await f.tool('gtd_update_relationships', role)).outcome, 'not_saved');
  assert.equal(await f.rpc('inspectReviewCorrespondence', { source, id, url: link.url, operationId: link.operationId }, f.inbox), 'unavailable');
  f.notes.set(path, text);

  const duplicatePath = 'Life/Projects/Support/Duplicate.md';
  f.supportFolders.add('Life/Projects/Support');
  f.notes.set(duplicatePath, text);
  assert.equal((await f.tool('gtd_add_action', { ...owner, text: 'Errands' })).outcome, 'not_saved');
  f.notes.delete(duplicatePath);
  f.controls.mixedSectionPath = path;
  assert.equal((await f.tool('gtd_update_relationships', role)).outcome, 'not_saved');
  assert.notEqual((await f.rpc('addCorrespondence', link, f.inbox) as any).state, 'added');
  f.controls.mixedSectionPath = undefined;
  assert.equal(f.attempts.length, writes);
  assert.equal(f.notes.get(path), text);
  assert.equal((await f.tool('gtd_add_action', { ...owner, text: 'Errands' })).outcome, 'saved_locally_pending_sync');
  assert.equal((await f.tool('gtd_change_project', { source, id, status: 'done' })).state, 'blocked');
  assert.equal(await f.rpc('requestProjectCreation', { area: { source, id: area }, name: 'Inbox project',
    projectId: 'Life/Projects/Inbox project.md', requestId: randomUUID() }, f.inbox), 'rejected');
  const arbitrary = 'Life/Projects/Arbitrary.md';
  assert.equal((await f.tool('gtd_create_project_note', { source, id: arbitrary,
    text: '## TODO\n\n- [ ] Arbitrary action\n', operationId: noteOperationId() })).state, 'blocked');
  assert.equal(f.notes.has(arbitrary), false);
  assert.equal(f.attempts.length, writes + 1);
});

function usePreSliceLedger(f: Awaited<ReturnType<typeof fixture>>, createdIds: string[] = []) {
  f.db.exec(`
    DROP TABLE gtd_cohort_owner_state;
    DROP INDEX gtd_cohort_pending_owner;
    ALTER TABLE gtd_cohort_requests DROP COLUMN owner_id;
    CREATE UNIQUE INDEX gtd_cohort_pending_owner ON gtd_cohort_requests(owner_kind) WHERE state = 'pending';
  `);
  for (const id of createdIds) {
    f.db.prepare('DELETE FROM gtd_action_owners WHERE id = ?').run(id);
    f.db.prepare('DELETE FROM gtd_action_requests WHERE owner_id = ?').run(id);
    f.db.prepare('DELETE FROM gtd_cohort_values WHERE id = ?').run(id);
  }
}

test('a pre-slice ledger opens checked historical creations after their receipts expire', async t => {
  const f = await fixture(t, fullCohort);
  const { first, second, firstPath, secondPath } = await createTwoProjects(f);
  const approved = { requestId: randomUUID(), target, text: 'Previously approved' };
  assert.equal(await f.rpc('addAction', approved, f.inbox), 'accepted');
  await f.drain();
  const priorRole = await f.tool('gtd_list_relationships', { kind: 'area', source: target.source, id: area });
  assert.equal((await f.tool('gtd_update_relationships', { kind: 'area', source: target.source, id: area,
    operationId: noteOperationId(), version: priorRole.version, changes: [{ operation: 'set', person, role: 'Historical role' }],
  })).outcome, 'saved_locally_pending_sync');
  const read = () => f.db.prepare('SELECT id, digest, state, action_id, effect, save_id, owner_kind FROM gtd_cohort_requests ORDER BY rowid').all();
  const oldRows = read();
  usePreSliceLedger(f, [first.id, second.id]);
  for (const { input } of f.attempts.filter(row => row.method === 'createNote')) f.receipts.delete(input.operationId);
  f.notes.set(firstPath, section(f.notes.get(firstPath)!, 'TODO')!.replace('- [ ] Observed after creation'));
  const secondTemplate = f.notes.get(secondPath)!;
  f.notes.set(secondPath, secondTemplate.replace(`area: ${areaId}\n`, '').replace('## relationships', '## Notes'));
  const writes = f.attempts.length;
  await f.open();
  assert.deepEqual(read(), oldRows);
  assert.deepEqual(f.db.prepare('SELECT owner_id FROM gtd_cohort_requests ORDER BY rowid').all(), [{ owner_id: projectId }, { owner_id: areaId }]);
  assert.equal(await f.rpc('mutationOutcome', { requestId: approved.requestId }, f.inbox), 'applied');
  f.calls.length = 0;
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'ready');
  assert.ok(!f.calls.includes('noteSaveReceipt'));
  assert.equal((await f.tool('gtd_list_actions', first)).actions[0].text, 'Observed after creation');
  const inventory = await f.tool('gtd_list_projects', {});
  assert.equal(inventory.coverage, 'complete');
  assert.equal(inventory.projects.find((row: { id: string }) => row.id === secondPath).areaId, undefined);
  assert.equal(await f.rpc('addAction', { requestId: randomUUID(), target: second, text: 'Held until proof' }, f.inbox), 'rejected');
  await assert.rejects(f.rpc('readRelationships', second), /Could not load relationships/);
  await assert.rejects(f.rpc('readCorrespondence', { source: second.source, id: second.id }));
  assert.equal(f.attempts.length, writes);
  assert.equal((await f.tool('gtd_add_action', { ...first, text: 'First Project stays writable' })).outcome, 'saved_locally_pending_sync');
  f.notes.set(secondPath, secondTemplate);
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'ready');
  assert.equal((await f.tool('gtd_list_projects', {})).projects.find((row: { id: string }) => row.id === secondPath).areaId, area);
  assert.equal((await f.tool('gtd_add_action', { ...second, text: 'Second Project now writable' })).outcome, 'saved_locally_pending_sync');
});

test('a confirmed creation survives an intervening edit or invalid writer observation', async t => {
  const f = await fixture(t, fullCohort);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const source = target.source;
  const input = { source, id: area, name: 'Edited after creation', operationId: noteOperationId() };
  const path = 'Life/Projects/Edited after creation.md';
  f.controls.afterSave = () => {
    f.notes.set(path, section(f.notes.get(path)!, 'TODO')!.replace('- [ ] Added by hand'));
    f.controls.mixedSectionPath = path;
  };
  const created = { state: 'created', id: path };
  assert.deepEqual(await f.rpc('createProject', input), created);
  f.controls.afterSave = undefined;
  const newProject = { kind: 'project', source, id: properties(f.notes.get(path)!).id };
  assert.equal(f.count('gtd_cohort_owner_state'), 0);
  assert.equal((await f.cli('cohort', 'sync')).value.pending, false);
  assert.equal((await f.tool('gtd_add_action', { ...newProject, text: 'Held' })).outcome, 'not_saved');
  const edited = f.notes.get(path)!;
  f.controls.mixedSectionPath = undefined;
  f.notes.set(path, section(edited, 'relationships')!.replace('Invalid table'));
  f.receipts.delete(input.operationId);
  await f.open();
  assert.deepEqual(await f.rpc('createProject', input), created);
  assert.equal(f.count('gtd_cohort_owner_state'), 0);
  assert.equal(f.attempts.length, 1);
  f.notes.set(path, edited);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal((await f.tool('gtd_list_actions', newProject)).actions[0].text, 'Added by hand');
  assert.equal((await f.tool('gtd_add_action', { ...newProject, text: 'Added by GTD' })).outcome, 'saved_locally_pending_sync');
  assert.equal(f.attempts.filter(row => row.method === 'createNote').length, 1);
});

test('a sealed pre-slice ledger retains its digest until normal authority reopens', async t => {
  const f = await fixture(t, fullCohort);
  const original = f.db.name;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const operationId = noteOperationId();
  assert.equal((await f.tool('gtd_add_action', { ...target, operationId, text: 'Existing action' })).outcome, 'saved_locally_pending_sync');
  const creation = { source: target.source, id: area, name: 'Old catalog Project', operationId: noteOperationId() };
  const created = await f.rpc('createProject', creation) as { state: string; id: string };
  assert.equal(created.state, 'created');
  const template = f.notes.get(created.id)!;
  const stableId = properties(template).id;
  f.receipts.delete(creation.operationId);
  assert.equal((await f.cli('cohort', 'seal')).code, 0);
  usePreSliceLedger(f, [stableId]);
  await f.open();
  const final = (await f.cli('cohort', 'final-backup')).value;
  assert.equal(final.resume, 'candidate');
  const successor = join(dirname(original), 'pre-slice-successor.db');
  await copyFile(final.path, successor);
  await f.restore(successor);
  assert.equal(f.db.prepare("SELECT name FROM pragma_table_info('gtd_cohort_requests') WHERE name = 'owner_id'").get(), undefined);
  const resume = () => f.cli('cohort', 'resume', '--original', original);
  f.notes.set(created.id, template + '\n## Notes\n\nLater edit.\n');
  assert.equal((await resume()).value.vault, 'newer_or_unconfirmed_revision');
  f.notes.set(created.id, template.replace(stableId, 'project-' + randomUUID()));
  assert.equal((await resume()).value.vault, 'binding');
  f.notes.set(created.id, template);
  assert.deepEqual((await f.cli('cohort', 'recover')).value.createdProjects, [{ id: stableId, state: 'creation_revision_match' }]);
  assert.equal((await resume()).value.state, 'reload_required');
  await f.open();
  assert.equal(f.db.prepare<[string], { owner_id: string }>('SELECT owner_id FROM gtd_cohort_requests WHERE id = ?')
    .get(operationId)?.owner_id, projectId);
  assert.equal((await f.tool('gtd_inspect_action_save', { operationId })).status, 'confirmed_local_save');
  assert.equal(f.count('gtd_cohort_owner_state'), 0);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(f.count('gtd_cohort_owner_state'), 1);
  assert.equal(f.attempts.filter(row => row.method === 'createNote').length, 1);
});

test('normal reopen repairs unambiguous empty owner keys and refuses ambiguous Project keys', async t => {
  const f = await fixture(t, fullCohort);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const primaryOp = noteOperationId(), areaOp = noteOperationId(), createdOp = noteOperationId();
  assert.equal((await f.tool('gtd_add_action', { ...target, operationId: primaryOp, text: 'Primary action' })).outcome, 'saved_locally_pending_sync');
  assert.equal((await f.tool('gtd_add_action', { ...target, kind: 'area', id: area, operationId: areaOp, text: 'Area action' })).outcome,
    'saved_locally_pending_sync');
  const blank = (id: string) => f.db.prepare("UPDATE gtd_cohort_requests SET owner_id = '' WHERE id = ?").run(id);
  const key = (id: string) => f.db.prepare('SELECT owner_id FROM gtd_cohort_requests WHERE id = ?').pluck().get(id);
  blank(primaryOp);
  blank(areaOp);
  await f.open();
  assert.deepEqual([key(primaryOp), key(areaOp)], [projectId, areaId]);
  const { first } = await createTwoProjects(f);
  assert.equal((await f.tool('gtd_add_action', { ...first, operationId: createdOp, text: 'Created Project action' })).outcome,
    'saved_locally_pending_sync');
  blank(areaOp);
  await f.open();
  assert.deepEqual([key(primaryOp), key(areaOp), key(createdOp)], [projectId, areaId, first.id]);
  blank(createdOp);
  await assert.rejects(f.open(), /ambiguous owner keys/);
  assert.deepEqual([key(primaryOp), key(areaOp), key(createdOp)], [projectId, areaId, '']);
});

test('a ledger from before Area authority retains its original Project save', async t => {
  const f = await fixture(t);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const operationId = noteOperationId();
  assert.equal((await f.tool('gtd_add_action', { ...target, operationId, text: 'Older action' })).outcome, 'saved_locally_pending_sync');
  const query = 'SELECT digest, state, action_id, effect, save_id FROM gtd_cohort_requests WHERE id = ?';
  const before = f.db.prepare(query).get(operationId);
  usePreSliceLedger(f);
  f.db.exec(`DROP INDEX gtd_cohort_pending_owner;
    ALTER TABLE gtd_cohort_requests DROP COLUMN owner_kind;
    CREATE UNIQUE INDEX gtd_cohort_one_pending ON gtd_cohort_requests(state) WHERE state = 'pending'`);
  await f.open();
  assert.deepEqual(f.db.prepare(query).get(operationId), before);
  assert.deepEqual(f.db.prepare('SELECT owner_kind, owner_id FROM gtd_cohort_requests WHERE id = ?').get(operationId),
    { owner_kind: 'project', owner_id: projectId });
  assert.equal((await f.tool('gtd_inspect_action_save', { operationId })).status, 'confirmed_local_save');
});

test('sealed successor validates both created Projects at their latest settled revisions', async t => {
  const f = await fixture(t, fullCohort);
  const original = f.db.name;
  const { first, second, firstPath, secondPath } = await createTwoProjects(f);
  assert.equal((await f.tool('gtd_add_action', { ...first, text: 'First saved action' })).outcome, 'saved_locally_pending_sync');
  const input = { source: second.source, id: second.id, title: 'Second saved link',
    url: 'https://app.fastmail.com/mail/created-handover', operationId: noteOperationId() };
  f.controls.dropSavePath = secondPath;
  assert.equal((await f.rpc('addCorrespondence', input, f.inbox) as any).state, 'uncertain');
  await f.cli('cohort', 'seal');
  await f.open();
  const held = (await f.cli('cohort', 'final-backup')).value;
  assert.equal(held.reason, 'cohort_evidence_held');
  await f.restore(held.path);
  const resume = () => f.cli('cohort', 'resume', '--original', original);
  assert.deepEqual((await resume()).value.createdProjects, [
    { id: first.id, state: 'settled' }, { id: second.id, state: 'receipt_not_found' },
  ]);
  await f.restore(original);
  assert.equal((await f.cli('cohort', 'unseal')).code, 0);
  await f.open();
  f.controls.dropSavePath = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  await f.cli('cohort', 'seal');
  await f.open();
  const final = (await f.cli('cohort', 'final-backup')).value;
  assert.equal(final.resume, 'candidate');
  const successor = join(dirname(original), 'created-successor.db');
  await copyFile(final.path, successor);
  const confirmed = f.notes.get(firstPath)!;
  f.notes.set(firstPath, confirmed + '\n## Notes\n\nLater edit.\n');
  const writes = f.attempts.length;
  await f.restore(successor);
  assert.equal((await resume()).value.vault, 'newer_or_unconfirmed_revision');
  f.notes.set(firstPath, confirmed);
  assert.equal((await resume()).value.state, 'reload_required');
  await f.open();
  assert.equal((await f.tool('gtd_list_actions', first)).actions[0].text, 'First saved action');
  assert.equal((await f.rpc('readCorrespondence', { source: second.source, id: second.id }) as any).active.links[0].url, input.url);
  assert.equal(f.attempts.length, writes);
});

// The recoveryId probe from 6ec077b:plugins/gtd/adapters/cohort-backup.ts.
// That server used this value alone to choose the fenced routes at startup.
function phase5RecoveryId(db: Database.Database): string | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gtd_cohort_recovery'").get())
    return;
  const row = db.prepare<[], { generation: string }>('SELECT generation FROM gtd_cohort_recovery WHERE singleton = 1').get();
  const id = z.uuidv4().safeParse(row?.generation);
  if (!id.success) throw new Error('GTD recovery fence is incomplete.');
  return id.data;
}

test('sealed handover proves the intact source and copy, then resumes only the claiming file', async t => {
  const f = await fixture(t, fullCohort);
  const original = f.db.name;
  const outcome = (requestId: string) => f.rpc('mutationOutcome', { requestId }, f.inbox);
  const add = (input: { requestId: string; target: typeof target; text: string }) => f.rpc('addAction', input, f.inbox);
  const resume = (source = original) => f.cli('cohort', 'resume', '--original', source);
  const request = { requestId: randomUUID(), target, text: 'Admitted before reload' };
  const fresh = { requestId: randomUUID(), target, text: 'Admitted on the successor' };
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const ordinary = (await f.cli('cohort', 'backup')).value.path;
  f.db.pragma('synchronous = NORMAL');
  const seal = (await f.cli('cohort', 'seal')).value;
  assert.deepEqual(seal, { sealId: seal.sealId, state: 'reload_required', admissionMayContinue: true });
  assert.equal(f.db.pragma('synchronous', { simple: true }), 1);
  assert.equal(phase5RecoveryId(f.db), seal.sealId);
  assert.notEqual((await f.cli('cohort', 'final-backup')).code, 0);
  assert.equal(await add(request), 'accepted');
  await f.drain();
  assert.equal(await outcome(request.requestId), 'applied');
  await f.open();
  assert.deepEqual((await f.cli('cohort', 'recovery-status')).value, { sealId: seal.sealId, state: 'fenced', pending: false });
  assert.deepEqual(f.host.harness.inspection.registrations.schedules, []);
  await assert.rejects(add(fresh), { code: 'conflict' });
  await assert.rejects(outcome(request.requestId), { code: 'conflict' });
  await assert.rejects(f.rpc('readCorrespondence', { source: target.source, id: target.id }, f.inbox), { code: 'conflict' });
  await assert.rejects(f.tool('gtd_add_action', request));
  assert.notEqual((await f.cli('cohort', 'sync')).code, 0);

  const final = await f.cli('cohort', 'final-backup');
  assert.equal(final.code, 0, JSON.stringify(final.value));
  assert.equal(final.value.resume, 'candidate');
  assert.equal(basename(final.value.path), 'final.db');
  const { path: backup, recoveryId } = final.value;
  const pathFor = (name: string) => join(dirname(original), name + '.db');
  const duplicate = pathFor('duplicate'), successor = pathFor('successor'), damaged = pathFor('damaged');
  for (const path of [duplicate, successor, damaged]) await copyFile(backup, path);
  const note = f.notes.get(project);
  const writes = f.attempts.length;

  await f.restore(ordinary);
  assert.deepEqual(await resume(), { code: 2, value: { state: 'held', reason: 'inspection_only' } });
  await assert.rejects(outcome(request.requestId), { code: 'conflict' });
  await f.restore(damaged);
  assert.equal(phase5RecoveryId(f.db), recoveryId);
  f.db.prepare('DELETE FROM gtd_cohort_requests WHERE id = ?').run('plugin:' + request.requestId);
  assert.equal((await resume()).value.reason, 'copy_changed');
  await assert.rejects(add(request), { code: 'conflict' });

  await f.restore(successor);
  f.controls.projectsFolder = 'Different Projects';
  await f.open();
  assert.equal((await resume()).value.reason, 'scope');
  f.controls.projectsFolder = 'Projects';
  await f.open(JSON.stringify({ ...f.manifest, generation: randomUUID() }));
  assert.equal((await resume()).value.reason, 'scope');
  await f.open();
  f.fingerprints.actual = hash('different vault');
  assert.equal((await resume()).value.vault, 'scope');
  f.fingerprints.actual = f.fingerprints.expected;
  f.notes.set(project, note!.replace('Preserve this paragraph.', 'Human edit during handover.'));
  assert.equal((await resume()).value.vault, 'newer_or_unconfirmed_revision');
  f.notes.set(project, note!);
  assert.equal((await resume(duplicate)).value.reason, 'file_identity');
  assert.equal((await resume(successor)).value.reason, 'file_identity');
  assert.equal((await resume(pathFor('absent'))).value.reason, 'file_identity');
  const alias = pathFor('hard-link');
  await link(successor, alias);
  assert.equal((await resume()).value.reason, 'file_identity');
  await rm(alias);

  const replacement = pathFor('replacement');
  await rename(original, replacement);
  await copyFile(replacement, original);
  assert.equal((await resume()).value.reason, 'file_identity');
  await rm(original);
  await rename(replacement, original);

  const source = new Database(original, { fileMustExist: true });
  try {
    source.pragma('wal_autocheckpoint = 0');
    f.db.pragma('busy_timeout = 0');
    source.exec('BEGIN IMMEDIATE');
    try {
      assert.equal((await resume()).value.reason, 'unavailable');
      assert.equal(JSON.parse(source.prepare<[], { state: string }>('SELECT state FROM gtd_cohort_handover').get()!.state).claim, null);
      await assert.rejects(add(fresh), { code: 'conflict' });
    } finally { source.exec('ROLLBACK'); }
    const row = source.prepare<[], { state: string }>('SELECT state FROM gtd_cohort_scope').get()!;
    const changeSource = source.prepare('UPDATE gtd_cohort_scope SET state = ?');
    changeSource.run(row.state + ' ');
    assert.ok((await stat(original + '-wal')).size > 0);
    assert.equal((await resume()).value.reason, 'source_changed');
    changeSource.run(row.state);

    // The original claim commits first. Fail the target's subsequent write
    // without changing the stored snapshot, as an interruption would.
    f.db.exec(`CREATE TEMP TRIGGER stop_reopening BEFORE UPDATE ON main.gtd_cohort_handover
      BEGIN SELECT RAISE(ABORT, 'sentinel-private interrupted reopen'); END`);
    assert.equal((await resume()).value.reason, 'unavailable');
    assert.match(JSON.stringify(f.host.harness.inspection.logEntries), /GTD cohort_resume held unavailable/);
    assert.doesNotMatch(JSON.stringify(f.host.harness.inspection.logEntries), /sentinel-private/);
    assert.equal((await f.cli('cohort', 'recovery-status')).value.state, 'fenced');
    await assert.rejects(add(fresh), { code: 'conflict' });
    const preparedCopy = pathFor('prepared-copy');
    await f.db.backup(preparedCopy);
    await f.restore(original);
    assert.equal((await f.cli('cohort', 'unseal')).value.reason, 'already_claimed');
    assert.equal((await f.cli('cohort', 'final-backup')).value.reason, 'already_claimed');
    await assert.rejects(add(fresh), { code: 'conflict' });
    await f.restore(duplicate);
    assert.equal((await resume()).value.reason, 'already_claimed');
    await f.restore(preparedCopy);
    assert.equal((await resume()).value.reason, 'already_claimed');
    await f.restore(successor);
    assert.deepEqual(await resume(), { code: 0, value: { recoveryId, state: 'reload_required' } });
    assert.equal((await resume()).code, 0);
    assert.equal(phase5RecoveryId(source), seal.sealId);
    assert.equal(phase5RecoveryId(f.db), recoveryId);
    await assert.rejects(add(fresh), { code: 'conflict' });

    const promotedCopy = pathFor('promoted-copy');
    await f.db.backup(promotedCopy);
    await f.restore(promotedCopy);
    await assert.rejects(add(fresh), { code: 'conflict' });
    assert.equal((await resume()).value.reason, 'file_identity');
    f.controls.projectsFolder = 'Different Projects';
    await f.restore(successor);
    assert.equal((await f.cli('cohort', 'recovery-status')).value.reason, 'scope');
    assert.deepEqual(f.host.harness.inspection.registrations.schedules, []);
    await assert.rejects(add(fresh), { code: 'conflict' });
    assert.equal(f.attempts.length, writes);
    f.controls.projectsFolder = 'Projects';
    // Simulate a claimed file written by the first handover build.
    f.db.exec('DROP TABLE gtd_cohort_recovery');
    await f.open();
    assert.equal(phase5RecoveryId(f.db), recoveryId);
    assert.equal(await add(request), 'accepted');
    assert.equal(await outcome(request.requestId), 'applied');
    assert.equal(f.notes.get(project), note);
    assert.equal(f.attempts.length, writes);
    assert.equal(await outcome(fresh.requestId), 'not_found');
    assert.equal(await add(fresh), 'accepted');
    await f.drain();
    assert.equal(await outcome(fresh.requestId), 'applied');
    assert.equal(await add(fresh), 'accepted');
    assert.equal(f.attempts.length, writes + 1);
    assert.equal(f.notes.get(project)!.split(fresh.text).length, 2);
    assert.equal((await f.cli('cohort', 'seal')).value.reason, 'already_resumed');
    const restartedCopy = pathFor('copy-after-restart');
    await f.db.backup(restartedCopy);
    const promotedBackup = (await f.cli('cohort', 'backup')).value;
    await f.restore(restartedCopy);
    assert.equal(phase5RecoveryId(f.db), recoveryId);
    assert.equal((await resume()).value.reason, 'file_identity');
    await assert.rejects(add(fresh), { code: 'conflict' });
    await f.restore(promotedBackup.path);
    assert.equal(phase5RecoveryId(f.db), promotedBackup.recoveryId);
    assert.equal((await resume()).value.reason, 'inspection_only');
  } finally { source.close(); }
});

test('a sealed handover holds unresolved legacy admissions and cancellation invalidates final copies', async t => {
  const f = await fixture(t, fullCohort);
  const original = f.db.name;
  const legacy = randomUUID();
  const insertLegacy = () => f.db.prepare(`INSERT INTO gtd_mutations
    (request_id, caller, command, scope, target, state, prepared)
    VALUES (?, 'fixture', '{}', 'scope', 'target', 'needs_attention', 'unresolved')`).run(legacy);
  const removeLegacy = () => f.db.prepare('DELETE FROM gtd_mutations WHERE request_id = ?').run(legacy);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  insertLegacy();
  assert.equal((await f.cli('cohort', 'seal')).value.reason, 'legacy_pending');
  removeLegacy();
  assert.equal((await f.cli('cohort', 'seal')).code, 0);
  const ordinary = (await f.cli('cohort', 'backup')).value;
  insertLegacy();
  await f.open();
  assert.equal((await f.cli('cohort', 'final-backup')).value.reason, 'legacy_pending');
  removeLegacy();
  const final = await f.cli('cohort', 'final-backup');
  assert.equal(final.code, 0, JSON.stringify(final.value));
  const { path } = final.value;
  assert.equal((await f.cli('cohort', 'unseal')).code, 0);
  assert.equal(phase5RecoveryId(f.db), undefined);
  await f.open();
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  await f.restore(path);
  assert.equal((await f.cli('cohort', 'resume', '--original', original)).value.reason, 'source_changed');
  await f.restore(ordinary.path);
  assert.equal(phase5RecoveryId(f.db), ordinary.recoveryId);
  assert.equal((await f.cli('cohort', 'resume', '--original', original)).value.reason, 'inspection_only');
});

test('a final backup preserves a never-prepared cohort admission without claiming the seal', async t => {
  const f = await fixture(t, fullCohort);
  const original = f.db.name;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const { sealId } = (await f.cli('cohort', 'seal')).value;
  // Keep the scheduled queue from preparing this genuine cohort admission before reload.
  f.db.exec(`CREATE TEMP TRIGGER delay_admissions AFTER INSERT ON main.gtd_mutations
    BEGIN UPDATE gtd_mutations SET retry_at = 9007199254740991 WHERE request_id = NEW.request_id; END`);
  const request = { requestId: randomUUID(), target, text: 'Admitted before the drain' };
  assert.equal(await f.rpc('addAction', request, f.inbox), 'accepted');
  await f.open();
  const final = await f.cli('cohort', 'final-backup');
  assert.equal(final.code, 0, JSON.stringify(final.value));
  assert.equal(final.value.resume, 'held');
  assert.equal(final.value.reason, 'admission_pending');
  await f.restore(final.value.path);
  assert.deepEqual(f.db.prepare('SELECT state, prepared FROM gtd_mutations WHERE request_id = ?').get(request.requestId),
    { state: 'pending', prepared: null });
  assert.equal((await f.cli('cohort', 'resume', '--original', original)).value.reason, 'admission_pending');
  await assert.rejects(f.rpc('mutationOutcome', { requestId: request.requestId }, f.inbox), { code: 'conflict' });
  assert.equal(f.attempts.length, 0);
  await f.restore(original);
  assert.equal(phase5RecoveryId(f.db), sealId);
  assert.equal((await f.cli('cohort', 'unseal')).code, 0);
});

test('a final backup with an ambiguous receipt stays fenced and retains Phase 5 inspection', async t => {
  const f = await fixture(t, fullCohort);
  const original = f.db.name;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const request = { requestId: randomUUID(), target, text: 'Save with lost reply' };
  f.controls.loseSaveReply = true;
  assert.equal(await f.rpc('addAction', request, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await f.rpc('mutationOutcome', { requestId: request.requestId }, f.inbox), 'pending');
  assert.equal((await f.cli('cohort', 'seal')).code, 0);
  await f.open();
  const final = await f.cli('cohort', 'final-backup');
  assert.equal(final.code, 0, JSON.stringify(final.value));
  assert.equal(final.value.resume, 'held');
  assert.equal(final.value.reason, 'cohort_evidence_held');
  const { path } = final.value;
  await f.restore(path);
  const resume = () => f.cli('cohort', 'resume', '--original', original);
  f.controls.unavailableReceiptPath = project;
  assert.equal((await resume()).value.project, 'unavailable');
  f.controls.unavailableReceiptPath = undefined;
  assert.equal((await resume()).value.project, 'receipt_confirmed_held');
  assert.equal((await f.cli('cohort', 'recover')).value.project, 'receipt_checked');
  assert.equal((await resume()).value.reason, 'copy_changed');
  await assert.rejects(f.rpc('mutationOutcome', { requestId: request.requestId }, f.inbox), { code: 'conflict' });
  assert.equal(f.attempts.length, 1);
});

test('reopens a save that never reached Obsidian and submits the exact persisted attempt for checked replay', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  f.controls.beforeSave = () => { throw new Error('sentinel-private before dispatch'); };
  const result = await f.tool('gtd_add_action', { ...target, text: 'Wash brushes' });
  assert.equal(result.outcome, 'uncertain');
  assert.equal(f.notes.get(project), initial);
  const [first] = f.attempts;
  await f.open();
  f.controls.beforeSave = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.deepEqual(f.attempts.slice(1), [{ method: 'replayLocalMutation', input: { ...first.input, type: 'section' } }]);
  assert.equal(f.receipts.size, 1);
  assert.equal((await f.listed()).actions.filter(row => row.text === 'Wash brushes').length, 1);
});

test('an intervening edit holds a missing save and a late receipt prevents replay from writing', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  f.controls.beforeSave = () => { throw new Error('sentinel-private before dispatch'); };
  await f.tool('gtd_add_action', { ...target, text: 'Wash brushes' });
  const [first] = f.attempts;
  const changed = initial.replace('Preserve this paragraph.', 'Human edit.');
  f.notes.set(project, changed);
  await f.open();
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'receipt');
  assert.equal(f.attempts.length, 1);
  assert.equal(f.notes.get(project), changed);
  f.notes.set(project, initial);
  f.receipts.set(first.input.operationId, { path: project, receiptHash: hash(initial), receiptPreviousHash: hash(changed), outcome: 'not_saved' });
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'receipt');
  assert.equal(f.attempts.length, 1);
  f.receipts.delete(first.input.operationId);
  f.controls.beforeSave = undefined;
  const saved = section(initial, 'TODO')!.replace(first.input.text);
  f.controls.beforeReplay = () => {
    f.notes.set(project, saved.replace('Preserve this paragraph.', 'Human edit after save.'));
    f.receipts.set(first.input.operationId, { path: project, receiptHash: hash(saved), receiptPreviousHash: hash(initial) });
  };
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'receipt');
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(f.attempts.length, 2);
  assert.match(f.notes.get(project)!, /Human edit after save/);
  assert.equal((await f.listed()).actions.filter(row => row.text === 'Wash brushes').length, 1);
});

test('reopens an undispatched move and checks both endpoints before replaying the same attempt', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  f.controls.dropMove = true;
  assert.equal((await f.cli('cohort', 'rename')).code, 2);
  const [first] = f.attempts;
  await f.open();
  const replacement = '# Occupied destination\n';
  f.notes.set(renamed, replacement);
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'move');
  assert.equal(f.notes.get(renamed), replacement);
  f.notes.delete(renamed);
  f.notes.set(project, initial + 'Human edit.\n');
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'move');
  assert.equal(f.attempts.length, 1);
  f.notes.set(project, initial);
  f.controls.dropMove = false;
  f.controls.loseMoveReply = true;
  assert.equal((await f.cli('cohort', 'rename')).code, 2);
  assert.deepEqual(f.attempts.slice(1), [{ method: 'replayLocalMutation', input: { ...first.input, type: 'move' } }]);
  await f.open();
  const receipt = f.moves.get(first.input.operationId);
  f.moves.set(first.input.operationId, { ...receipt, localExpectedHash: hash('Unrelated version') });
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'move');
  f.moves.set(first.input.operationId, receipt);
  f.notes.set(renamed, initial + 'Human edit after move.\n');
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'move');
  f.notes.set(renamed, initial);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.notes.has(project), false);
  assert.equal(f.notes.get(renamed), initial);
});

test('durable baseline admits a return to identical bytes and holds ambiguous and partial observations', async t => {
  const f = await fixture(t);
  const sync = () => f.cli('cohort', 'sync');
  await sync();
  const action = () => f.db.prepare('SELECT * FROM gtd_action_rows WHERE present = 1').get() as { id: string; title: string };
  const id = action().id;
  const changed = initial.replace('Buy paint', 'Buy a roller');
  f.notes.set(project, changed);
  assert.equal((await sync()).code, 0);
  assert.equal(action().title, 'Buy a roller');
  assert.equal(action().id, id);
  const after = f.count('gtd_action_requests');
  await f.open();
  await sync();
  assert.equal(f.count('gtd_action_requests'), after);
  f.notes.set(project, initial);
  await sync();
  assert.equal(action().title, 'Buy paint');
  assert.equal(f.count('gtd_action_requests'), after + 1);

  const ambiguous = changed.replace('\n\n## Notes', '\n- [ ] Clean brushes\n\n## Notes');
  f.notes.set(project, ambiguous);
  assert.equal((await sync()).value.state, 'observation');
  const held = f.count('gtd_action_requests');
  await sync();
  assert.equal(f.count('gtd_action_requests'), held);
  assert.equal(action().title, 'Buy paint');
  f.controls.conflict = true;
  assert.equal((await sync()).value.state, 'conflict');
  assert.equal(f.notes.get(project), ambiguous);
  f.controls.conflict = false;
  f.controls.partial = true;
  assert.equal((await sync()).value.state, 'partial');
  f.controls.partial = false;
  f.fingerprints.actual = hash('different root');
  assert.equal((await sync()).value.state, 'scope');
  assert.equal(f.receipts.size, 0);
  assert.ok(!JSON.stringify(f.host.harness.inspection.logEntries).includes('sentinel-private'));
});

test('recovers a commit and a lost save reply, then accepts the later human edit', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  const id = noteOperationId();
  const version = (await f.listed()).version;
  f.controls.stopAfterCommit = true;
  const result = await f.tool('gtd_edit_action', { ...target, operationId: id, line: 1, version, status: 'done' });
  assert.equal(result.outcome, 'uncertain');
  assert.equal(f.count('gtd_action_publications'), 0);
  assert.equal(f.receipts.size, 0);
  // Simulate a Phase 3 database with its duplicate intent still present.
  f.db.prepare(`INSERT INTO gtd_action_publications
    SELECT sequence FROM gtd_action_requests WHERE request_id = ?`).run(`direct:${generation}:${id}`);
  f.controls.stopAfterCommit = false;
  await f.open();
  assert.equal(f.count('gtd_action_publications'), 0);
  assert.equal((await f.listed()).actions[0].status, 'done');
  f.controls.loseSaveReply = true;
  f.controls.afterSave = () => f.notes.set(project, f.notes.get(project)!.replace('[x] Buy paint', '[/] Buy paint'));
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'unavailable');
  assert.equal(f.receipts.size, 1);
  await f.open();
  f.controls.loseSaveReply = false;
  f.controls.afterSave = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal((await f.listed()).actions[0].status, 'in_progress');
  assert.equal((await f.tool('gtd_inspect_action_save', { operationId: id })).status, 'confirmed_local_save');
  assert.equal(f.receipts.size, 1);
  assert.match(f.notes.get(project)!, /Preserve this paragraph/);
});

test('admits all reviewed action contexts and holds a changed dependency at its old path', async t => {
  const f = await fixture(t, { additionalContexts: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const change = await f.tool('gtd_add_action', {
    ...target, text: 'Call the shop', contexts: ['Calls', 'Errands'], operationId: noteOperationId(),
  });
  assert.equal(change.outcome, 'saved_locally_pending_sync');
  assert.match(f.notes.get(project)!, /Call the shop \[\[Contexts\/Calls\]\] \[\[Contexts\/Errands\]\]/u);
  await f.open();
  assert.match((await f.listed()).actions[0].text, /Contexts\/Calls/u);
  f.notes.set('Life/Contexts/Calls.md', '# Replaced context\n');
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'binding');
  assert.equal(f.receipts.size, 1);
});

test('activates both owners together and resumes separate checked note deliveries after restart', async t => {
  const f = await fixture(t, { areaActions: true });
  const areaTarget = { kind: 'area', source: target.source, id: areaId } as const;
  const original = f.notes.get(area)!;
  f.notes.set(area, original.replace('Sweep the studio', 'Clean the studio'));
  assert.equal((await f.cli('cohort', 'sync')).value.active, false);
  assert.equal(f.count('gtd_action_owners'), 0);
  f.notes.set(area, original);
  assert.equal((await f.cli('cohort', 'sync')).value.active, true);
  assert.equal(f.count('gtd_action_owners'), 2);
  const areaList = await f.tool('gtd_list_actions', areaTarget);
  assert.equal(areaList.actions[0].text, 'Sweep the studio');
  f.controls.dropSavePath = project;
  const projectId = noteOperationId();
  const pending = await f.tool('gtd_add_action', { ...target, text: 'Wash brushes', operationId: projectId });
  assert.equal(pending.outcome, 'uncertain');
  const prepared = f.attempts.at(-1)!.input;
  const areaCommand = noteOperationId();
  const saved = await f.tool('gtd_add_action', { ...areaTarget, text: 'Put tools away', operationId: areaCommand });
  assert.equal(saved.outcome, 'saved_locally_pending_sync');
  assert.match(f.notes.get(area)!, /Put tools away/);
  assert.match(f.notes.get(area)!, /Keep clean/);
  const areaSave = f.attempts.at(-1)!.input;
  assert.notEqual(areaSave.operationId, prepared.operationId);
  await f.open();
  f.controls.dropSavePath = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.match(f.notes.get(project)!, /Wash brushes/);
  assert.equal(f.receipts.size, 2);
  assert.deepEqual(f.attempts.at(-1)?.input, { ...prepared, type: 'section' });
  assert.equal(f.attempts.filter(row => row.input.operationId === areaSave.operationId).length, 1);
  const afterRestart = await f.tool('gtd_list_actions', areaTarget);
  assert.equal(afterRestart.actions[0].text, 'Put tools away');
  assert.deepEqual(f.db.prepare('SELECT owner_kind, state FROM gtd_cohort_requests ORDER BY owner_kind').all(),
    [{ owner_kind: 'area', state: 'applied' }, { owner_kind: 'project', state: 'applied' }]);
});

test('expanded authority waits for prepared legacy work without consuming its request', async t => {
  const f = await fixture(t, { oldPending: true, areaActions: true });
  const requestId = randomUUID();
  const command = { requestId, target: { ...target, id: project }, text: 'Legacy receipt gap' };
  assert.equal(await f.rpc('addAction', command, f.inbox), 'accepted');
  await f.drain();
  const before = f.db.prepare('SELECT request_id, scope, prepared FROM gtd_mutations WHERE request_id = ?').get(requestId);
  assert.ok((before as { prepared?: string }).prepared);
  await f.open();
  const result = await f.cli('cohort', 'sync');
  assert.equal(result.value.state, 'legacy_pending');
  assert.equal(result.value.active, false);
  assert.equal(f.count('gtd_action_owners'), 0);
  assert.deepEqual(f.db.prepare('SELECT request_id, scope, prepared FROM gtd_mutations WHERE request_id = ?').get(requestId), before);
  assert.equal(f.receipts.size, 0);
});

test('an active expanded database requires the same manifest on restart', async t => {
  const f = await fixture(t, { areaActions: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const before = (await f.listed()).actions;
  await assert.rejects(f.open(false), /manifest is required/u);
  await assert.rejects(f.open(JSON.stringify({ ...f.manifest, version: 99 })), /Invalid GTD disposable cohort manifest/u);
  await assert.rejects(f.open(JSON.stringify({ ...f.manifest, generation: randomUUID() })), /manifest changed/u);
  await f.open();
  assert.deepEqual((await f.listed()).actions, before);
});

test('role and People queries use owned rows while checked publication preserves aliases and exact receipts', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, additionalContexts: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  f.calls.length = 0;
  const relationships = await f.tool('gtd_list_relationships', target);
  assert.deepEqual(relationships.relationships, [{ person, name: 'Cat T.', role: 'Designer' }]);
  const directory = await f.tool('gtd_list_people', {});
  assert.deepEqual(directory.people, [{ id: person, name: 'Cat Example', organization: 'Fixture Studio' }]);
  assert.deepEqual((await f.rpc('listContexts', null) as { names: string[] }).names, ['Calls', 'Errands']);
  assert.ok(!f.calls.includes('vaultInventory'));
  assert.ok(!f.calls.includes('readNoteSection'));
  const op = noteOperationId();
  const input = { ...target, version: relationships.version, operationId: op,
    changes: [{ operation: 'set', person, role: 'Painter' }] };
  f.controls.dropSavePath = project;
  const uncertain = await f.tool('gtd_update_relationships', input);
  assert.equal(uncertain.outcome, 'uncertain');
  const attempt = f.attempts.at(-1)!.input;
  assert.equal(attempt.heading, 'relationships');
  assert.equal(uncertain.operationId, attempt.operationId);
  assert.match(f.notes.get(project)!, /Designer/);
  assert.equal((await f.tool('gtd_list_relationships', target)).relationships[0].role, 'Painter');
  await f.open();
  f.controls.dropSavePath = undefined;
  const retry = await f.tool('gtd_update_relationships', input);
  assert.equal(retry.outcome, 'saved_locally_pending_sync');
  assert.equal(retry.operationId, attempt.operationId);
  assert.match(f.notes.get(project)!, /\[\[People\/Cat\\\|Cat T\.\]\] \| Painter/u);
  assert.ok(f.notes.get(project)!.includes(extra));
  assert.equal(f.receipts.size, 1);
  f.notes.set(context, f.notes.get(context)!.replace('#AA2277', '#1177AA'));
  f.notes.set(person, f.notes.get(person)!.replace('Fixture Studio', 'Paint Studio'));
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.deepEqual((await f.rpc('listContexts', null) as { colors: object }).colors, { Errands: '#1177AA' });
  assert.equal((await f.tool('gtd_list_people', {})).people[0].organization, 'Paint Studio');
  assert.equal(f.count('gtd_cohort_reference_changes'), 2);
  f.notes.set(person, f.notes.get(person)!.replace(personId, randomUUID()));
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'binding');
  const unavailablePeople = await f.host.harness.behavior.callAgentTool('gtd_list_people', {});
  assert.match(JSON.stringify(unavailablePeople), /Could not load People/u);
  assert.equal(f.count('gtd_cohort_reference_changes'), 2);
});

test('correspondence commits independently of local save and Inbox Zero requires vault evidence', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, additionalContexts: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  f.calls.length = 0;
  const projects = await f.tool('gtd_list_projects', {});
  assert.equal(projects.coverage, 'complete');
  assert.deepEqual(projects.projects.map((row: { id: string; areaId: string }) => [row.id, row.areaId]), [[project, area]]);
  const areas = await f.tool('gtd_list_areas', {});
  assert.deepEqual(areas.areas, [{ id: area, title: 'Studio' }]);
  await f.host.harness.behavior.runSchedule('flow-history');
  const history = await f.tool('gtd_list_flow_areas', {});
  assert.deepEqual(history.areas, [{ id: area, title: 'Studio' }]);
  assert.ok(!f.calls.includes('vaultInventory'));
  const url = 'https://app.fastmail.com/mail/approved';
  const operationId = noteOperationId();
  const input = { source: target.source, id: target.id, url, title: 'Generated mail', operationId };
  f.controls.dropSavePath = project;
  assert.equal((await f.rpc('addCorrespondence', input, f.inbox) as { state: string }).state, 'uncertain');
  const committed = await f.tool('gtd_list_correspondence', { source: target.source, id: target.id });
  assert.deepEqual(committed.conversations.map((row: { title: string }) => row.title), ['Generated mail', 'Legacy']);
  const check = () => f.rpc('inspectReviewCorrespondence', { source: target.source, id: target.id, url, operationId }, f.inbox);
  assert.equal(await check(), 'receipt_missing');
  assert.equal((await f.rpc('addCorrespondence', input, f.inbox) as { state: string }).state, 'uncertain');
  const calls = f.calls.length;
  for (const change of [{ title: 'Other title' }, { url: legacyUrl }, { id: renamed }, { source: 'other' }, { status: 'archived' }]) {
    const reused = await f.rpc('addCorrespondence', { ...input, ...change }, f.inbox);
    assert.equal((reused as any).reason, 'changed', JSON.stringify({ change, reused }));
  }
  assert.equal((await f.rpc('addCorrespondence', input) as any).reason, 'changed');
  assert.equal((await f.rpc('addCorrespondence', { ...input, expectedHash: hash('old revision') }, f.inbox) as any).state, 'uncertain');
  assert.equal(f.calls.length, calls);
  await f.open();
  f.controls.dropSavePath = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(await check(), 'linked');
  assert.equal(f.receipts.size, 1);
  const attempt = f.attempts.at(-1)!;
  assert.equal(attempt.input.operationId, operationId);
  assert.equal(attempt.input.type, 'add_link');
  assert.equal((await f.rpc('addCorrespondence', input, f.inbox) as { state: string }).state, 'added');
  assert.equal(await f.rpc('inspectReviewCorrespondence', { source: input.source, id: input.id,
    url: legacyUrl, operationId }, f.inbox), 'unavailable');
  const correspondenceTarget = { source: target.source, id: target.id };
  assert.equal((await f.tool('gtd_snooze_correspondence', { ...correspondenceTarget,
    conversationId: hash(url), returnDate: '2099-01-01', operationId: noteOperationId() })).state, 'snoozed');
  assert.equal((await f.tool('gtd_unsnooze_correspondence', { ...correspondenceTarget,
    conversationId: hash(url), operationId: noteOperationId() })).state, 'unsnoozed');
  assert.equal((await f.tool('gtd_archive_correspondence', { ...correspondenceTarget,
    conversationId: hash(legacyUrl), operationId: noteOperationId() })).state, 'archived');
  assert.ok(f.notes.get(project)!.includes('Preserve this paragraph.'));
  assert.equal(f.receipts.size, 4);
  const standard = await f.rpc('readAreaStandard', { source: target.source, id: areaId }) as { hash: string };
  const standardSave = await f.rpc('saveAreaStandard', {
    source: target.source, id: areaId, expectedHash: standard.hash, text: 'Keep the floor clear.', operationId: noteOperationId(),
  }) as { outcome: string };
  assert.equal(standardSave.outcome, 'saved_locally_pending_sync');
  assert.match(f.notes.get(area)!, /Keep the floor clear\./);
  assert.match(f.notes.get(area)!, /Sweep the studio/);

  const renamedResult = await f.rpc('changeProject', { ...correspondenceTarget, change: { kind: 'rename', name: 'Paint the studio' } }) as { state: string };
  assert.equal(renamedResult.state, 'renamed');
  const renamedProjects = await f.tool('gtd_list_projects', {});
  assert.equal(renamedProjects.projects[0].id, renamed);
  assert.equal(renamedProjects.projects[0].areaId, area);
  assert.equal(await check(), 'linked');
  f.notes.set(renamed, f.notes.get(renamed)!.replace(projectId, 'project-' + randomUUID()));
  assert.equal(await check(), 'unavailable');
});

test('checked save reconciles a concurrent addition and fences a conflict without publishing over it', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  f.controls.beforeSave = () => {
    f.controls.beforeSave = undefined;
    f.notes.set(project, initial.replace('\n\n## Notes', '\n- [ ] Wash brushes\n\n## Notes'));
  };
  const version = (await f.listed()).version;
  const result = await f.tool('gtd_edit_action', { ...target, line: 1, version, status: 'done' });
  assert.equal(result.outcome, 'uncertain');
  f.controls.conflict = true;
  const competing = f.notes.get(project);
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'conflict');
  assert.equal(f.notes.get(project), competing);
  assert.equal(f.receipts.size, 0);
  f.controls.conflict = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.deepEqual((await f.listed()).actions.map(row => [row.status, row.text]), [['done', next], ['todo', 'Wash brushes']]);
  assert.match(f.notes.get(project)!, /\[x\] Buy paint/);
  assert.match(f.notes.get(project)!, /\[ \] Wash brushes/);
  assert.equal((await f.tool('gtd_edit_action', { ...target, line: 1, version, status: 'todo' })).reason, 'changed');
});

test('reviewed rename keeps aliases kind-scoped and does not adopt the replacement note', async t => {
  const f = await fixture(t);
  const { value } = await f.cli('cohort', 'sync');
  assert.equal(value.areaId, areaId);
  f.notes.set(renamed, '# Existing destination');
  await assert.rejects(f.rpc('listActions', { ...target, id: renamed }));
  assert.equal((await f.tool('gtd_add_action', { ...target, id: renamed, text: 'Wrong owner' })).outcome, 'not_saved');
  f.notes.delete(renamed);
  assert.equal((await f.cli('cohort', 'rename')).code, 0);
  const replacement = initial.replace(projectId, 'project-00000000-0000-4000-8000-000000000004').replace('Buy paint', 'Different owner');
  f.notes.set(project, replacement);
  await f.open();
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal((await f.cli('cohort', 'review')).value.path, renamed);
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: project }), { text: next });
  const add = await f.tool('gtd_add_action', { ...target, text: 'Protect trim' });
  assert.equal(add.outcome, 'saved_locally_pending_sync');
  assert.equal(f.notes.get(project), replacement);
  assert.match(f.notes.get(renamed)!, /Protect trim/);
  const browse = await f.rpc('browseActions', null) as { complete: boolean; actions: { id: string; text: string; line: number }[] };
  assert.equal(browse.complete, false);
  assert.ok(browse.actions.every(row => row.id !== project));
  const row = browse.actions.find(row => row.text === 'Protect trim')!;
  assert.equal(row.id, renamed);
  const list = await f.tool('gtd_list_actions', { ...target, id: row.id });
  assert.equal((await f.tool('gtd_edit_action', { ...target, id: row.id, line: row.line, version: list.version, status: 'done' }))
    .outcome, 'saved_locally_pending_sync');
  await f.host.harness.behavior.runSchedule('flow-history');
  const flow = await f.rpc('readFlow', { dataset: 'actions' }) as { state: string; samples: unknown[] };
  assert.equal(flow.state, 'unavailable');
  assert.deepEqual(flow.samples, []);
  f.notes.delete(project);
  await f.host.harness.behavior.runSchedule('flow-history');
  const recovered = await f.rpc('readFlow', { dataset: 'actions' }) as { samples: { counts: object }[] };
  assert.deepEqual(recovered.samples.map(sample => sample.counts), [{ todo: 1, in_progress: 0, done: 1 }]);
  f.notes.set(project, replacement);
  assert.equal(f.notes.get(project), replacement);
  await assert.rejects(f.rpc('listActions', { ...target, kind: 'area' }));
  const detail = await f.tool('gtd_resolve_detail_link', { kind: 'area', source: target.source, id: areaId });
  assert.equal(detail.title, 'Studio');
  assert.deepEqual(await f.rpc('readThreadLinks', { threadIds: ['thr_archived', 'thr_active', 'thr_wrong_kind'] }), {
    thr_archived: { project: { source: target.source, id: renamed } },
    thr_active: { project: { source: target.source, id: renamed }, area: { source: target.source, id: area } },
    thr_wrong_kind: { area: { source: target.source, id: project } },
  });
});

test('Inbox Zero sees domain commit while its existing archive gate holds and then sees applied on retry', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  const gate = (requestId: string) => f.rpc('mutationOutcome', { requestId }, f.inbox);
  const requestId = randomUUID();
  const command = { requestId, target, text: 'Reply to the supplier', contexts: ['Errands'] };
  f.controls.stopAfterCommit = true;
  assert.equal(await f.rpc('addAction', command, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await f.rpc('mutationCommitState', { requestId }, f.inbox), 'committed');
  assert.equal(await gate(requestId), 'pending');
  assert.equal(await f.rpc('addAction', command, f.inbox), 'accepted');
  assert.equal(await f.rpc('addAction', { ...command, text: 'Other text' }, f.inbox), 'rejected');
  assert.equal(f.receipts.size, 0);
  await f.open();
  f.controls.stopAfterCommit = false;
  await f.drain();
  assert.equal(await gate(requestId), 'applied');
  assert.equal(f.receipts.size, 1);
  const update = { requestId: randomUUID(), action: { addedBy: requestId }, status: 'in_progress' };
  assert.equal(await f.rpc('changeAction', update, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await gate(update.requestId), 'applied');
  assert.equal(f.receipts.size, 2);
  assert.equal(await f.rpc('changeAction', update, f.inbox), 'accepted');
  await f.drain();
  assert.equal(f.receipts.size, 2);
});

test('default legacy mode leaves authority untouched and cutover fences an old admitted request', async t => {
  const f = await fixture(t, { oldPending: true });
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: project }), { text: next });
  assert.equal(f.count('sqlite_master WHERE name = \'gtd_cohort_scope\''), 0);
  const requestId = randomUUID();
  const command = { requestId, target: { source: target.source, id: project, kind: target.kind }, text: 'Old pending work' };
  f.db.prepare(`INSERT INTO gtd_mutations (request_id, caller, command, scope, target, state)
    VALUES (?, 'inbox-zero', ?, ?, ?, 'pending')`).run(requestId, JSON.stringify({ ...command, kind: 'add_action' }),
    JSON.stringify(['obsidian', 'fixture/Life', 'Projects', 'Areas', false]), JSON.stringify(['fixture', project]));
  await f.open();
  f.controls.legacyPending = true;
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'legacy_pending');
  f.controls.legacyPending = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  await f.drain();
  assert.equal(await f.rpc('mutationOutcome', { requestId }, f.inbox), 'needs_attention');
  assert.equal(await f.rpc('addAction', command, f.inbox), 'accepted');
  assert.equal(f.receipts.size, 0);
  assert.equal(f.notes.get(project), initial);
});

test('rejects a creation prerequisite admitted before the cohort generation', async t => {
  const f = await fixture(t, { oldPending: true });
  const requestId = randomUUID();
  const command = { kind: 'project', requestId, projectId: project, name: 'Paint', area: { source: target.source, id: area } };
  f.db.prepare(`INSERT INTO gtd_mutations (request_id, caller, command, scope, target, state)
    VALUES (?, 'inbox-zero', ?, ?, ?, 'pending')`).run(requestId, JSON.stringify(command),
    JSON.stringify(['obsidian', 'fixture/Life', 'Projects', 'Areas', false]), JSON.stringify(['fixture', project]));
  await f.open();
  assert.equal(await f.rpc('addAction', { requestId: randomUUID(), target: { ...target, id: project },
    text: 'Wait for creation', afterProject: requestId }, f.inbox), 'rejected');
  assert.equal(f.count('gtd_mutations'), 1);
});

test('the disposable fence refuses unfamiliar write targets without forwarding them', async t => {
  const f = await fixture(t);
  const { value: { manifest } } = await f.cli('cohort', 'review');
  const calls: string[] = [];
  const host = createFakePluginHost({ pluginId: 'gtd', sdk: { plugins: { async callRpc({ method }: any) {
    calls.push(method);
    return null;
  } } } });
  t.after(() => host.harness.lifecycle.dispose());
  const { guardedSdk } = cohortVault(host.bb.sdk, manifest, async () => ({ projectsFolder: 'Projects', areasFolder: 'Areas' }));
  const call = (method: string, input: Parameters<typeof guardedSdk.plugins.callRpc>[0]['input']) =>
    guardedSdk.plugins.callRpc({ pluginId: 'obsidian', method, input, outputSchema: z.unknown() });
  assert.throws(() => call('futureWrite', { vaultId: 'other', nested: { vaultId: target.source, path: project } }), /invalid source/);
  assert.throws(() => call('writeNoteSection', { nested: { vaultId: target.source, path: project } }), /invalid source/);
  assert.throws(() => call('applyNoteChange', { change: { vaultId: target.source, path: area } }), /invalid source/);
  assert.throws(() => call('movePath', { vaultId: target.source, path: 'Unrelated.md' }), /invalid source/);
  await call('writeNoteSection', { vaultId: 'other', path: project });
  await call('writeNoteSection', { vaultId: target.source, path: 'Unrelated.md' });
  assert.deepEqual(calls, ['writeNoteSection', 'writeNoteSection']);
});

test('fences legacy sections on the cohort while an unrelated project keeps its ordinary action writer', async t => {
  const f = await fixture(t);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const p = { ...target, id: project };
  const reply = await f.rpc('saveAreaStandard', { source: target.source, id: area, text: 'Replace Standard',
    expectedHash: hash(f.notes.get(area)!), operationId: randomUUID() });
  assert.equal((reply as { outcome: string }).outcome, 'not_saved');
  const status = await f.rpc('changeProject', { source: p.source, id: p.id, change: { kind: 'done' } });
  assert.equal((status as { state: string }).state, 'blocked');
  const converted = await f.rpc('createProjectFromAction', { ...p, line: 1, version: (await f.listed()).version, name: 'Conversion' });
  assert.equal((converted as { state: string }).state, 'blocked');
  assert.equal(f.receipts.size, 0);
  const path = 'Life/Projects/Unrelated.md';
  f.notes.set(path, initial.replace(projectId, 'project-00000000-0000-4000-8000-000000000004'));
  const outside = await f.tool('gtd_add_action', { ...target, id: path, text: 'Ordinary legacy action' });
  assert.equal(outside.outcome, 'saved_locally_pending_sync');
  assert.match(f.notes.get(path)!, /Ordinary legacy action/);
  assert.equal(f.notes.get(project), initial);
  assert.equal((await f.listed()).actions.length, 1);
});

for (const mode of ['refused', 'later edit', 'wrong saved hash'] as const) {
  test('link publication and restart with ' + mode, async t => {
    const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
    assert.equal((await f.cli('cohort', 'sync')).code, 0);
    const { source, id } = target;
    const url = 'https://app.fastmail.com/mail/generated-publication';
    const operationId = noteOperationId();
    const input = { source, id, url, title: 'Prepared title', operationId };
    const appendEdit = () => f.notes.set(project, f.notes.get(project)!.replace('[Legacy]', '[Human title]'));
    if (mode === 'refused') f.controls.beforeSave = () => {
      f.controls.beforeSave = undefined;
      appendEdit();
    };
    if (mode === 'later edit') {
      f.controls.loseSaveReply = true;
      f.controls.afterSave = appendEdit;
    }
    f.controls.corruptLinkSave = mode === 'wrong saved hash';
    const lookup = () => f.rpc('inspectReviewCorrespondence', { source, id, url, operationId }, f.inbox);
    const add = () => f.rpc('addCorrespondence', input, f.inbox) as Promise<{ state: string }>;
    assert.equal((await add()).state, 'uncertain');
    assert.equal(await lookup(), mode === 'refused' ? 'receipt_missing' : 'receipt_uncertain');
    const journal = f.count('gtd_cohort_owned_changes');
    const list = () => f.tool('gtd_list_correspondence', { source, id });
    assert.equal((await list()).conversations[0].title, 'Prepared title');
    await f.open();
    assert.equal((await add()).state, 'uncertain');
    assert.equal((await f.cli('cohort', 'sync')).value.state, mode === 'wrong saved hash' ? 'receipt' : 'ready');
    assert.equal(f.receipts.size, 1);
    if (mode === 'wrong saved hash') {
      assert.equal(f.attempts.length, 1);
      assert.equal(await lookup(), 'receipt_uncertain');
      assert.equal(f.count('gtd_cohort_owned_changes'), journal);
    } else {
      assert.equal((await add()).state, 'added');
      assert.equal(await lookup(), 'linked');
      assert.equal(f.receipts.has(operationId), mode === 'later edit');
      assert.equal((await list()).conversations[1].title, 'Human title');
      assert.equal(f.count('gtd_cohort_owned_changes'), journal + 1);
    }
  });
}

test('a refused role save keeps the committed value and projects with an independent role after restart', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, secondPerson: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const input = { ...target, operationId: noteOperationId(), version: (await f.tool('gtd_list_relationships', target)).version,
    changes: [{ operation: 'set', person, role: 'Painter' }] };
  f.controls.beforeSave = () => {
    f.controls.beforeSave = undefined;
    f.notes.set(project, f.notes.get(project)!.replace('Cat T.', 'Human alias') + '| [[People/Alex]] | Reviewer |\n');
  };
  const refused = await f.tool('gtd_update_relationships', input);
  assert.equal(refused.outcome, 'uncertain');
  assert.equal((await f.tool('gtd_list_relationships', target)).relationships[0].role, 'Painter');
  assert.match(f.notes.get(project)!, /Designer/);
  const journal = f.count('gtd_cohort_owned_changes');
  await f.open();
  const retry = await f.tool('gtd_update_relationships', input);
  assert.equal(retry.outcome, 'saved_locally_pending_sync');
  assert.notEqual(retry.operationId, refused.operationId);
  assert.equal(f.count('gtd_cohort_owned_changes'), journal + 1);
  assert.deepEqual((await f.tool('gtd_list_relationships', target)).relationships,
    [{ person, name: 'Human alias', role: 'Painter' }, { person: secondPerson, name: 'Alex', role: 'Reviewer' }]);
});

test('held references report partial coverage and inventory fetches status without scanning', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const initial = await f.tool('gtd_list_projects', {});
  f.controls.phase = 'failed';
  f.calls.length = 0;
  const inventory = await f.tool('gtd_list_projects', {});
  assert.equal(inventory.source.sync.phase, 'failed');
  assert.equal(inventory.source.sync.failure, 'fixture_failure');
  assert.equal(inventory.source.observedAt, initial.source.observedAt);
  assert.equal(f.calls.includes('vaultInventory'), false);
  f.controls.partial = true;
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'partial');
  assert.equal((await f.tool('gtd_list_projects', {})).coverage, 'partial');
  assert.equal((await f.tool('gtd_list_people', {})).complete, false);
  assert.equal((await f.rpc('listContexts', null) as any).complete, false);
  f.notes.set(context, f.notes.get(context)!.replace('#AA2277', '#1177AA'));
  f.controls.partial = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  await f.open();
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.deepEqual((await f.rpc('listContexts', null) as { colors: object }).colors, { Errands: '#1177AA' });
  const journal = f.db.prepare(`SELECT source, before_value, after_value FROM gtd_cohort_catalog_journal
    WHERE kind = 'context' AND id = ? ORDER BY sequence`).all(contextId);
  assert.deepEqual(journal, [
    { source: 'obsidian', before_value: null, after_value: '{"name":"Errands","color":"#AA2277"}' },
    { source: 'obsidian', before_value: '{"name":"Errands","color":"#AA2277"}', after_value: '{"name":"Errands","color":"#1177AA"}' },
  ]);
});

test('owned assignment survives a refused save and reconciles a later independent task edit', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  f.controls.refuseFields = true;
  const original = f.notes.get(project);
  const command = { source: target.source, id: project, areaPaths: [] };
  const changed = await f.tool('gtd_change_project', command);
  assert.equal(changed.state, 'pending');
  assert.equal(f.notes.get(project), original);
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].areaId, undefined);
  const entry = f.db.prepare("SELECT source, before_value, after_value FROM gtd_cohort_catalog_journal WHERE request = ?")
    .get('catalog:' + changed.planId) as { source: string; before_value: string; after_value: string };
  assert.equal(entry.source, 'gtd');
  assert.deepEqual(JSON.parse(entry.before_value).areaIds, [areaId]);
  assert.deepEqual(JSON.parse(entry.after_value).areaIds, []);
  assert.deepEqual(Object.keys(JSON.parse(entry.after_value)).sort(), ['areaIds', 'deferUntil', 'status', 'title']);
  const attempts = f.attempts.length;
  assert.equal((await f.tool('gtd_check_project_change', { planId: changed.planId })).state, 'pending');
  assert.equal(f.attempts.length, attempts);

  await f.open();
  f.controls.refuseFields = false;
  f.controls.loseSaveReply = true;
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'unavailable');
  assert.equal(properties(f.notes.get(project)!).area, undefined);
  f.notes.set(project, f.notes.get(project)!.replace('- [ ] Buy paint', '- [x] Buy paint'));
  await f.open();
  f.controls.loseSaveReply = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal((await f.tool('gtd_check_project_change', { planId: changed.planId })).state, 'applied');
  assert.equal((await f.listed()).actions[0].status, 'done');
  assert.equal(f.attempts.length, attempts + 1);
  assert.notEqual(f.attempts[0].input.operationId, f.attempts[1].input.operationId);
  assert.equal((await f.tool('gtd_change_project', { ...command, areaPaths: [area] })).state, 'applied');
  assert.equal(properties(f.notes.get(project)!).area, areaId);
  assert.equal(f.count('gtd_mutations'), 0);
});

test('paired Project retains the original note receipt and replays only a prepared folder after restart', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const from = project.slice(0, -3), destination = 'Life/Projects/Done/Paint.md', to = destination.slice(0, -3);
  const memo = 'Life/Memo.md';
  f.notes.set(memo, '# Before');
  f.supportFolders.add(from);
  f.notes.set(from + '/Notes.md', '# Support');
  f.supportFolders.add(to.toUpperCase());
  const change = { source: target.source, id: project, status: 'done' };
  const preview = () => f.tool('gtd_prepare_project_change', { ...change, expectedHash: hash(f.notes.get(project)!) });
  assert.equal((await preview()).state, 'blocked');
  f.supportFolders.delete(to.toUpperCase());
  f.controls.incompleteMoveEvidence = true;
  assert.equal((await preview()).state, 'blocked');
  assert.equal(f.attempts.length, 0);
  f.controls.incompleteMoveEvidence = false;
  const plan = await preview();
  assert.equal(plan.state, 'prepared');
  await assert.rejects(f.rpc('inboxZeroPrepareStatus', { ...change, expectedHash: hash(f.notes.get(project)!) }, f.inbox));
  const apply = () => f.tool('gtd_apply_project_change', { planId: plan.planId });
  const check = (finishLinks?: true) => f.tool('gtd_check_project_change', { planId: plan.planId, finishLinks });
  f.controls.loseMoveReply = true;
  assert.equal((await apply()).state, 'pending');
  assert.equal(f.notes.has(project), false);
  assert.equal(f.notes.has(destination), true);
  assert.equal(f.supportFolders.has(from), true);
  assert.equal(f.attempts.length, 1);
  await f.open();
  const originalMove = f.moves.get(f.attempts[0].input.operationId);
  f.moves.set(originalMove.operationId, { ...originalMove, outcome: 'uncertain' });
  assert.equal((await check(true)).state, 'pending');
  assert.equal(f.attempts.length, 1);
  f.moves.set(originalMove.operationId, originalMove);
  f.controls.badLinkEvidence = true;
  assert.equal((await check(true)).state, 'pending');
  assert.equal(f.attempts.length, 1, 'physical note receipt cannot advance incomplete links');
  const progress = (await check()).moveProgress;
  assert.equal(progress.state, 'needs_attention');
  assert.equal(progress.reason, 'affected_evidence_changed');
  assert.equal(progress.note.state, 'confirmed');
  assert.equal(progress.note.operationId, originalMove.operationId);
  assert.equal(progress.folder.state, 'not_started');
  f.controls.badLinkEvidence = false;
  f.notes.set(memo, '# An independent edit while the note was pending');
  f.notes.set(person, f.notes.get(person)!.replace('Fixture Studio', 'Another studio'));
  f.controls.dropFolder = true;
  assert.equal((await check(true)).state, 'pending');
  assert.equal(f.attempts.length, 2);
  const folder = f.attempts[1].input;
  assert.equal(folder.kind, 'folder');
  await f.open();
  assert.equal((await check()).state, 'pending');
  assert.equal(f.attempts.length, 2);
  f.controls.dropFolder = false;
  f.controls.creationReference = { source: target.source, id: destination };
  assert.equal((await check(true)).state, 'pending');
  assert.equal(f.attempts.length, 2, 'the saved attempt must recheck the destination thread references');
  f.controls.creationReference = undefined;
  f.controls.refuseReplay = true;
  assert.equal((await check(true)).state, 'pending');
  assert.equal(f.supportFolders.has(from), true);
  f.controls.refuseReplay = false;
  f.notes.set(memo, '# A further edit after the folder attempt was prepared');
  const staleReplay = await check(true);
  assert.equal(staleReplay.state, 'pending');
  assert.equal(staleReplay.moveProgress.folder.state, 'refused');
  assert.equal(staleReplay.moveProgress.folder.operationId, folder.operationId);
  await f.host.harness.behavior.runSchedule('sync-disposable-action-cohort');
  assert.equal((await check()).state, 'applied', JSON.stringify({
    attempts: f.attempts, calls: f.calls.slice(-20), logs: f.host.harness.inspection.logEntries,
  }));
  assert.deepEqual(f.attempts.slice(2, 4), [
    { method: 'replayLocalMutation', input: { ...folder, type: 'checked_move' } },
    { method: 'replayLocalMutation', input: { ...folder, type: 'checked_move' } },
  ]);
  assert.equal(f.attempts[4].method, 'movePath');
  assert.notEqual(f.attempts[4].input.operationId, folder.operationId);
  assert.notEqual(f.attempts[4].input.expectedTree, folder.expectedTree);
  assert.equal(f.notes.get(memo), '# A further edit after the folder attempt was prepared');
  assert.match(f.notes.get(person)!, /Another studio/);
  assert.equal(f.notes.get(to + '/Notes.md'), '# Support');
  assert.equal(f.supportFolders.has(from), false);
  assert.equal((await apply()).state, 'applied');
  assert.equal(f.attempts.length, 5);
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].id, destination);
  const threadLinks = () => f.rpc('readThreadLinks', { threadIds: ['thr_archived', 'thr_active'] }) as
    Promise<Record<string, { project?: { id: string } }>>;
  assert.equal((await threadLinks()).thr_archived.project?.id, destination);
  f.notes.set(project, initial.replace(projectId, 'project-' + randomUUID()));
  const reused = await threadLinks();
  assert.equal(reused.thr_archived.project, undefined);
  assert.equal(reused.thr_active.project?.id, destination);
  assert.equal((await f.rpc('readNextAction', { source: target.source, id: projectId }) as { text: string }).text, next);
  assert.doesNotMatch(JSON.stringify(f.host.harness.inspection.logEntries), /sentinel-private/);
});

test('an old paired checkpoint holds a lost mirror-prefixed backlink after the note has moved', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const folder = project.slice(0, -3);
  f.supportFolders.add(folder);
  f.notes.set(folder + '/Notes.md', '# Support');
  const backlink = '[[Life/Projects/Paint]]';
  f.notes.set('Life/Reference.md', backlink);
  f.controls.loseMoveReply = true;
  const result = await f.tool('gtd_change_project', { source: target.source, id: project, status: 'done' });
  assert.equal(result.state, 'pending');
  assert.equal(f.notes.has(project), false);
  assert.equal(f.notes.has('Life/Projects/Done/Paint.md'), true);
  assert.equal(f.notes.get('Life/Reference.md'), backlink);
  // The old provider projected this spelling as missing both before and
  // after the rename. Its saved hashes therefore match the broken backlink.
  f.db.prepare("UPDATE gtd_cohort_requests SET effect = json_remove(effect, '$.pair') WHERE id = ?")
    .run('catalog:' + result.planId);
  const checkpoint = () => f.db.prepare('SELECT state FROM gtd_cohort_scope').get();
  const before = checkpoint();
  await f.open();
  const finish = () => f.tool('gtd_check_project_change', { planId: result.planId, finishLinks: true });
  const held = await finish();
  assert.equal(held.state, 'pending');
  assert.equal(held.moveProgress.reason, 'missing_reviewed_links');
  assert.equal(held.moveProgress.note.state, 'confirmed');
  assert.equal(held.moveProgress.note.operationId, f.attempts[0].input.operationId);
  assert.deepEqual(checkpoint(), before);
  assert.equal(f.attempts.length, 1);
  assert.equal(f.supportFolders.has(folder), true);
});

test('the generated cohort rename command moves its support folder', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const folder = project.slice(0, -3);
  f.supportFolders.add(folder);
  f.notes.set(folder + '/Notes.md', '# Support');
  assert.equal((await f.cli('cohort', 'rename')).code, 0);
  assert.deepEqual(f.attempts.map(row => row.input.kind), ['note', 'folder']);
  assert.equal(f.notes.get(renamed.slice(0, -3) + '/Notes.md'), '# Support');
});

test('a reviewed pair rejects a replacement support folder with identical contents', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const folder = project.slice(0, -3);
  f.supportFolders.add(folder);
  f.notes.set(folder + '/Notes.md', '# Support');
  const plan = await f.tool('gtd_prepare_project_change', {
    source: target.source, id: project, status: 'done', expectedHash: hash(f.notes.get(project)!),
  });
  assert.equal(plan.state, 'prepared');
  f.supportIdentities.set(folder, 'replacement directory');
  assert.equal((await f.tool('gtd_apply_project_change', { planId: plan.planId })).state, 'blocked');
  assert.equal(f.attempts.length, 0);
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].status, 'active');
});

test('paired deferral verifies the exact saved date and refuses an intervening folder replacement', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const folder = project.slice(0, -3);
  f.supportFolders.add(folder);
  f.notes.set(folder + '/Notes.md', '# Support');
  f.controls.dropSavePath = project;
  const proposed = await f.tool('gtd_defer_project', { id: project, deferUntil: '2099-04-05' });
  assert.equal(proposed.state, 'pending');
  await f.open();
  const finish = () => f.tool('gtd_check_project_change', { planId: proposed.planId, finishLinks: true });
  f.controls.dropSavePath = undefined;
  f.supportIdentities.set(folder, 'replacement directory');
  assert.equal((await finish()).state, 'pending');
  assert.deepEqual(f.attempts.map(attempt => attempt.method), ['writeOwnedProjectFields']);
  assert.equal(properties(f.notes.get(project)!)['defer-until'], undefined);
  f.supportIdentities.delete(folder);
  f.controls.afterSave = () => f.supportIdentities.set(folder, 'replacement after date save');
  f.controls.loseSaveReply = true;
  assert.equal((await finish()).state, 'pending');
  assert.equal(properties(f.notes.get(project)!)['defer-until'], '2099-04-05');
  assert.equal(f.attempts[0].input.expectedNoteIdentity, hash(projectId));
  assert.deepEqual(f.attempts[1].input, { ...f.attempts[0].input, type: 'project_fields' });
  await f.open();
  assert.equal((await finish()).state, 'pending');
  assert.deepEqual(f.attempts.map(attempt => attempt.method), ['writeOwnedProjectFields', 'replayLocalMutation']);
  f.supportIdentities.delete(folder);
  f.notes.set('Life/Memo.md', '# Independent edit after the date save');
  assert.equal((await finish()).state, 'applied');
  assert.deepEqual(f.attempts.map(attempt => attempt.method), ['writeOwnedProjectFields', 'replayLocalMutation', 'movePath', 'movePath']);
});

test('paired move retries only a correlated refusal and settles the request with the checkpoint after final proof', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const from = project.slice(0, -3), destination = 'Life/Projects/Done/Paint.md', to = destination.slice(0, -3);
  f.supportFolders.add(from);
  f.notes.set(from + '/Notes.md', '# Support');
  f.controls.refuseMoveKind = 'note';
  const pending = await f.tool('gtd_change_project', { source: target.source, id: project, status: 'done' });
  assert.equal(pending.state, 'pending');
  const finish = () => f.tool('gtd_check_project_change', { planId: pending.planId, finishLinks: true });
  f.controls.refuseMoveKind = 'folder';
  assert.equal((await finish()).state, 'pending');
  assert.deepEqual(f.attempts.map(row => row.input.kind), ['note', 'note', 'folder']);
  const refused = f.moves.get(f.attempts[2].input.operationId);
  f.moves.set(refused.operationId, { ...refused, localExpectedTree: hash('unrelated tree') });
  assert.equal((await finish()).state, 'pending');
  assert.equal(f.attempts.length, 3);
  f.moves.set(refused.operationId, refused);
  f.controls.refuseMoveKind = undefined;
  f.controls.afterThreadScan = () => {
    if (f.supportFolders.has(to)) f.notes.set(to + '/Notes.md', '# Changed during final thread scan');
  };
  const held = await finish();
  assert.equal(held.state, 'pending');
  assert.equal(held.moveProgress.note.state, 'confirmed');
  assert.equal(held.moveProgress.note.originalOperationId, f.attempts[0].input.operationId);
  assert.equal(held.moveProgress.folder.state, 'confirmed');
  assert.equal(held.moveProgress.folder.originalOperationId, refused.operationId);
  assert.deepEqual(f.attempts.map(row => row.input.kind), ['note', 'note', 'folder', 'folder']);
  assert.equal(new Set(f.attempts.map(row => row.input.operationId)).size, 4);
  f.controls.afterThreadScan = undefined;
  f.notes.set(to + '/Notes.md', '# Support');

  f.db.exec(`CREATE TRIGGER interrupt_settlement BEFORE UPDATE OF state ON gtd_cohort_requests
    WHEN OLD.state = 'pending' AND NEW.state = 'applied'
    BEGIN SELECT RAISE(ABORT, 'sentinel-private settlement interrupted'); END`);
  assert.equal((await finish()).state, 'pending');
  const checkpoint = () => JSON.parse((f.db.prepare('SELECT state FROM gtd_cohort_scope').get() as { state: string }).state);
  assert.equal(checkpoint().path, project);
  assert.equal(checkpoint().aliases, undefined);
  assert.equal(checkpoint().move.paired.folder.operationId, f.attempts[3].input.operationId);
  await f.open();
  f.db.exec('DROP TRIGGER interrupt_settlement');
  f.notes.set(to + '/Notes.md', '# Changed across restart');
  assert.equal((await finish()).state, 'pending');
  assert.equal(checkpoint().path, project);
  f.notes.set(to + '/Notes.md', '# Support');
  f.calls.length = 0;
  assert.equal((await finish()).state, 'applied');
  assert.equal(f.calls.at(-1), 'projectMoveEvidence');
  assert.equal(f.attempts.length, 4);
  assert.equal(checkpoint().path, destination);
  assert.deepEqual(checkpoint().aliases, [project]);
  assert.equal(checkpoint().move, undefined);
  assert.doesNotMatch(JSON.stringify(f.host.harness.inspection.logEntries), /sentinel-private/);
});

test('deferral recovers after the date saves and the move reply is lost, then the scheduled writer reactivates it', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  await f.cli('cohort', 'sync');
  const deferred = 'Life/Projects/Deferred/Paint.md';
  const defer = () => f.tool('gtd_defer_project', { id: project, deferUntil: '2020-01-02' });
  f.controls.loseMoveReply = true;
  assert.equal((await defer()).state, 'pending');
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].status, 'deferred');
  assert.equal(properties(f.notes.get(deferred)!)['defer-until'], '2020-01-02');
  f.notes.set(deferred, f.notes.get(deferred)!.replace('- [ ] Buy paint', '- [x] Buy paint'));
  await f.open();
  f.controls.loseMoveReply = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(f.attempts.length, 2);
  assert.equal((await f.listed()).actions[0].status, 'done');
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].id, deferred);
  f.controls.automaticReactivation = true;
  await f.open();
  const support = deferred.slice(0, -3);
  f.supportFolders.add(support);
  f.notes.set(support + '/Notes.md', '# Support');
  const before = f.attempts.length;
  await f.host.harness.behavior.runSchedule('project-reactivation');
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].status, 'deferred');
  assert.equal(f.attempts.length, before);
  f.notes.delete(support + '/Notes.md');
  f.supportFolders.delete(support);
  await f.host.harness.behavior.runSchedule('project-reactivation');
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].status, 'active');
  assert.equal(properties(f.notes.get(project)!)['defer-until'], undefined);
  assert.equal(f.notes.has(deferred), false);
  const activeSupport = project.slice(0, -3);
  f.supportFolders.add(activeSupport);
  f.notes.set(activeSupport + '/Notes.md', '# Support');
  assert.equal((await f.rpc('changeProject', { source: target.source, id: projectId, change: { kind: 'done' } }) as { state: string }).state, 'blocked');
  assert.deepEqual([...f.archivedThreads], ['thr_archived']);
  f.notes.delete(activeSupport + '/Notes.md');
  f.supportFolders.delete(activeSupport);
  assert.equal((await f.tool('gtd_change_project', { source: target.source, id: project, status: 'done' })).state, 'applied');
  assert.equal((await f.tool('gtd_list_projects', {})).projects[0].status, 'done');
  assert.equal(f.count('gtd_mutations'), 0);
  assert.equal((await f.rpc('changeProject', { source: target.source, id: projectId, change: { kind: 'done' } }) as { state: string }).state, 'done');
  assert.deepEqual([...f.archivedThreads], ['thr_archived', 'thr_active']);
});

test('project creation and bio keep independent delivery evidence across restart and an expired replay gate', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true, researchBio: true });
  await f.cli('cohort', 'sync');
  const input = { source: target.source, id: area, name: 'Build shelves', operationId: noteOperationId() };
  const path = 'Life/Projects/Build shelves.md';
  f.controls.dropSavePath = path;
  assert.deepEqual(await f.rpc('createProject', input), { state: 'uncertain' });
  assert.ok((await f.tool('gtd_list_projects', {})).projects.some((row: { id: string }) => row.id === path));
  assert.equal(f.notes.has(path), false);
  const ref = { source: target.source, id: person };
  const draft = await f.rpc('draftPersonBio', ref) as { outcome: string; draftId: string };
  assert.equal(draft.outcome, 'draft');
  f.controls.loseSaveReply = true;
  const bio = { ...ref, draftId: draft.draftId, operationId: noteOperationId(), text: 'A painter in the generated studio.' };
  assert.equal((await f.rpc('savePersonBio', bio) as { outcome: string }).outcome, 'uncertain');
  assert.equal((await f.rpc('readPerson', ref) as { bio: string }).bio, bio.text);
  f.notes.set(person, f.notes.get(person)!.replace('Cat Example', 'Cat Renamed'));
  await f.open();
  f.controls.loseSaveReply = false;
  f.controls.dropSavePath = undefined;
  f.controls.refuseReplay = true;
  assert.equal((await f.cli('cohort', 'sync')).code, 2);
  assert.equal(f.notes.has(path), false);
  assert.deepEqual(await f.rpc('createProject', { ...input, operationId: noteOperationId() }), { state: 'exists' });
  assert.equal(f.attempts.filter(row => row.input.operationId === bio.operationId).length, 1);
  const saved = await f.rpc('readPerson', ref) as { name: string; bio: string };
  assert.deepEqual([saved.name, saved.bio], ['Cat Renamed', bio.text]);
  assert.equal((await f.rpc('savePersonBio', bio) as { outcome: string }).outcome, 'saved_locally_pending_sync');
  assert.equal((await f.rpc('savePersonBio', { ...bio, text: 'Different intent.' }) as { outcome: string }).outcome, 'not_saved');
  f.controls.refuseReplay = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.match(properties(f.notes.get(path)!).id, /^project-[a-f0-9-]{36}$/u);
  assert.deepEqual(await f.rpc('createProject', input), { state: 'created', id: path });
  assert.equal(f.count('gtd_mutations'), 0);
  assert.equal(f.attempts.filter(row => row.method === 'createNote').length, 1);
  const ordinary = await f.tool('gtd_create_project_in_area', { source: target.source, id: area, name: 'Mix colors' });
  assert.equal(ordinary.state, 'created');
  assert.match(ordinary.operationId, /^[a-f0-9]{8}-[a-f0-9]{4}-7/u);

  const reviewedBio = 'A painter and workshop instructor.';
  const saves = f.attempts.length;
  const approval = f.tool('gtd_draft_person_bio', ref);
  for (let retry = 0; retry < 100 && !f.host.harness.inspection.pendingInteractions.length; retry++)
    await new Promise(resolve => setTimeout(resolve, 5));
  const [form] = f.host.harness.inspection.pendingInteractions;
  assert.ok(form, 'Expected the owned bio approval form');
  assert.equal(f.attempts.length, saves);
  f.host.harness.behavior.submitInteraction(form.id, reviewedBio);
  assert.equal((await approval).outcome, 'saved_locally_pending_sync');
  assert.equal(f.attempts.length, saves + 1);
  assert.equal((await f.rpc('readPerson', ref) as { bio: string }).bio, reviewedBio);
});

function restorePreFixBioState(f: Awaited<ReturnType<typeof fixture>>, operationId: string, bio: string) {
  f.db.prepare('DELETE FROM gtd_cohort_catalog_journal WHERE request = ?').run('bio:' + operationId + ':refused');
  f.db.prepare("UPDATE gtd_cohort_catalog SET value = json_set(value, '$.bio', ?) WHERE kind = 'person' AND id = ?").run(bio, personId);
}

for (const lostReply of [false, true]) {
  test('a terminal bio refusal restores the prior bio once across restart (lost reply: ' + lostReply + ')', async t => {
    const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true, researchBio: true, initialBio: 'Prior bio.' });
    assert.equal((await f.cli('cohort', 'sync')).code, 0);
    const ref = { source: target.source, id: person };
    const draft = await f.rpc('draftPersonBio', ref) as { draftId: string };
    const input = { ...ref, draftId: draft.draftId, operationId: noteOperationId(), text: 'Rejected bio.' };
    const save = () => f.rpc('savePersonBio', input);
    const read = async () => (await f.rpc('readPerson', ref) as { bio: string }).bio;
    f.controls.refuseFields = true;
    f.controls.loseSaveReply = lostReply;
    assert.deepEqual(await save(), { operationId: input.operationId, outcome: lostReply ? 'uncertain' : 'not_saved' });
    assert.equal(await read(), lostReply ? input.text : 'Prior bio.');
    assert.match(f.notes.get(person)!, /Prior bio\./);
    await f.open();
    assert.equal((await f.cli('cohort', 'sync')).code, 0);
    assert.equal(await read(), 'Prior bio.');
    f.notes.set(person, f.notes.get(person)!.replace('Prior bio.', 'Later valid bio.'));
    assert.equal((await f.cli('cohort', 'sync')).code, 0);
    assert.deepEqual(await save(), { operationId: input.operationId, outcome: 'not_saved' });
    assert.equal(await read(), 'Later valid bio.');
    assert.equal(f.attempts.length, 1);
    const journal = f.db.prepare(`SELECT request, source, before_value, after_value FROM gtd_cohort_catalog_journal
      WHERE kind = 'person' AND id = ? ORDER BY sequence`).all(personId) as { request: string; source: string; before_value: string; after_value: string }[];
    assert.deepEqual(journal.slice(1).map(row => [row.source, JSON.parse(row.before_value).bio, JSON.parse(row.after_value).bio]), [
      ['gtd', 'Prior bio.', input.text], ['gtd', input.text, 'Prior bio.'], ['obsidian', 'Prior bio.', 'Later valid bio.'],
    ]);
    assert.equal(journal[2].request, 'bio:' + input.operationId + ':refused');
  });

  test('a terminal creation refusal frees the title and keeps the exact outcome (lost reply: ' + lostReply + ')', async t => {
    const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
    assert.equal((await f.cli('cohort', 'sync')).code, 0);
    const path = 'Life/Projects/Paint fence.md';
    const input = { source: target.source, id: area, name: 'Paint fence', operationId: noteOperationId() };
    const create = (request = input) => f.rpc('createProject', request);
    f.controls.refuseCreation = true;
    f.controls.loseSaveReply = lostReply;
    assert.deepEqual(await create(), { state: lostReply ? 'uncertain' : 'blocked' });
    const refusedId = properties(f.attempts[0].input.text).id;
    assert.equal(f.notes.has(path), false);
    await f.open();
    if (lostReply) {
      const receipt = f.receipts.get(input.operationId)!;
      f.receipts.set(input.operationId, { ...receipt, receiptHash: hash('Different create intent') });
      assert.equal((await f.cli('cohort', 'sync')).value.state, 'receipt');
      assert.deepEqual(await create({ ...input, operationId: noteOperationId() }), { state: 'exists' });
      assert.equal(f.attempts.length, 1);
      f.receipts.set(input.operationId, receipt);
    }
    assert.equal((await f.cli('cohort', 'sync')).code, 0);
    const inventory = await f.tool('gtd_list_projects', {});
    assert.equal(inventory.coverage, 'complete');
    assert.deepEqual(inventory.projects.map((row: { id: string }) => row.id), [project]);
    assert.equal(f.db.prepare("SELECT id FROM gtd_cohort_catalog WHERE kind = 'project' AND id = ?").get(refusedId), undefined);
    assert.deepEqual(await create(), { state: 'blocked' });
    assert.equal(f.attempts.length, 1);
    f.controls.refuseCreation = f.controls.loseSaveReply = false;
    f.controls.creationReference = { source: target.source, id: path.toUpperCase() };
    const fresh = { ...input, operationId: noteOperationId() };
    assert.deepEqual(await create(fresh), { state: 'exists' });
    f.controls.creationReference = undefined;
    assert.deepEqual(await create(fresh), { state: 'created', id: path });
    assert.notEqual(properties(f.notes.get(path)!).id, refusedId);
    await f.open();
    assert.deepEqual(await create(), { state: 'blocked' });
    assert.deepEqual(await create(fresh), { state: 'created', id: path });
    assert.equal(f.attempts.length, 2);
  });
}

test('reopening an older checkpoint compensates only a refused bio that still needs compensation', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true, researchBio: true, initialBio: 'Prior bio.' });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const ref = { source: target.source, id: person };
  const refuse = async (bio: string) => {
    const draft = await f.rpc('draftPersonBio', ref) as { draftId: string };
    const operationId = noteOperationId();
    assert.deepEqual(await f.rpc('savePersonBio', { ...ref, draftId: draft.draftId, operationId, text: bio }),
      { operationId, outcome: 'not_saved' });
    restorePreFixBioState(f, operationId, bio);
  };
  const read = async () => (await f.rpc('readPerson', ref) as { bio: string }).bio;
  f.controls.refuseFields = true;
  await refuse('Refused bio.');
  assert.equal(await read(), 'Refused bio.');
  await f.open();
  assert.equal(await read(), 'Prior bio.');
  await refuse('Eventually valid bio.');
  f.notes.set(person, f.notes.get(person)!.replace('Prior bio.', 'Eventually valid bio.'));
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  await f.open();
  assert.equal(await read(), 'Eventually valid bio.');
  assert.equal(f.attempts.length, 2);
});

test('project creation rechecks thread paths and resolves new thread links only by stable identity', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const path = 'Life/Projects/Orphan.md';
  const input = { source: target.source, id: area, name: 'Orphan', operationId: noteOperationId() };
  const create = () => f.rpc('createProject', input);
  const links = () => f.rpc('readThreadLinks', { threadIds: ['thr_wrong_kind'] });
  const stale = { source: target.source, id: path };
  const emptyProjectLink = { thr_wrong_kind: { area: { source: target.source, id: project } } };
  f.controls.creationReference = stale;
  assert.deepEqual(await links(), emptyProjectLink);
  assert.deepEqual(await create(), { state: 'exists' });
  f.controls.creationReference = { source: target.source, path };
  assert.deepEqual(await create(), { state: 'blocked' });
  assert.equal(f.attempts.length, 0);
  f.controls.creationReference = undefined;
  f.controls.afterThreadScan = () => { f.controls.creationReference = { ...stale, id: path.toUpperCase() }; };
  assert.deepEqual(await create(), { state: 'uncertain' });
  assert.equal(f.attempts.length, 0);
  f.controls.afterThreadScan = undefined;
  await f.open();
  assert.equal((await f.cli('cohort', 'sync')).code, 2);
  assert.equal(f.attempts.length, 0);
  f.controls.creationReference = undefined;
  f.controls.afterSave = () => { f.controls.creationReference = stale; };
  assert.deepEqual(await create(), { state: 'uncertain' });
  assert.deepEqual(await links(), emptyProjectLink);
  assert.equal(f.attempts.length, 1);
  await f.open();
  assert.deepEqual(await create(), { state: 'uncertain' });
  f.controls.creationReference = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.deepEqual(await create(), { state: 'created', id: path });
  for (const id of [path, path.toUpperCase()]) {
    f.controls.creationReference = { ...stale, id };
    assert.deepEqual(await links(), emptyProjectLink);
  }
  f.controls.creationReference = { ...stale, id: properties(f.notes.get(path)!).id };
  assert.deepEqual(await links(), { thr_wrong_kind: { ...emptyProjectLink.thr_wrong_kind, project: stale } });
  assert.equal(f.attempts.length, 1);
});

test('reviewed assignment binds the checked version and idempotent apply survives restart', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  await f.cli('cohort', 'sync');
  const plan = () => f.tool('gtd_prepare_project_change',
    { source: target.source, id: project, areaPaths: [], expectedHash: hash(f.notes.get(project)!) });
  const first = await plan();
  assert.equal(first.state, 'prepared');
  assert.equal((await f.tool('gtd_check_project_change', { planId: first.planId })).state, 'prepared');
  assert.equal(f.attempts.length, 0);
  f.notes.set(project, f.notes.get(project)!.replace('Preserve this paragraph.', 'Preserve this paragraph. Later text.'));
  const apply = (planId: string) => f.tool('gtd_apply_project_change', { planId });
  assert.equal((await apply(first.planId)).state, 'blocked');
  assert.equal(f.attempts.length, 0);
  const second = await plan();
  assert.equal((await apply(second.planId)).state, 'applied');
  await f.open();
  assert.equal((await apply(second.planId)).state, 'applied');
  assert.equal(f.attempts.length, 1);
  assert.match(f.notes.get(project)!, /Later text/);
});

test('a reused destination reference and configuration drift fence writes before dispatch', async t => {
  const f = await fixture(t, { areaActions: true, roles: true, correspondence: true, ownedInventory: true });
  await f.cli('cohort', 'sync');
  const rename = () => f.rpc('changeProject', { source: target.source, id: project,
    change: { kind: 'rename', name: 'Paint the studio' } }) as Promise<{ state: string }>;
  f.controls.destinationThread = true;
  assert.equal((await rename()).state, 'blocked');
  assert.equal(f.attempts.length, 0);
  f.controls.destinationThread = false;
  f.controls.projectsFolder = 'Other projects';
  await f.open();
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'scope');
  assert.deepEqual(await f.rpc('createProject', { source: target.source, id: area, name: 'Other task', operationId: noteOperationId() }),
    { state: 'blocked' });
  assert.equal(f.attempts.length, 0);
  assert.equal(f.count('gtd_mutations'), 0);
  f.controls.projectsFolder = 'Projects';
  await f.open();
  assert.equal((await rename()).state, 'renamed');
});
