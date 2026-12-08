import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import test from 'node:test';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { DesktopLinks } from '../adapters/desktop-links.ts';
import { digest } from '../adapters/local-notes.ts';
import { noteOperationId } from '../core/operation-id.ts';
import type { PathMoveReceipt } from '../core/ports.ts';
import { plugin } from '../server.ts';

test('managed Desktop checks and carries a paired move across a generated vault', {
  skip: process.env.PA_OBSIDIAN_TEST_MANAGED !== '1', timeout: 150_000,
}, async t => {
  const temp = await mkdtemp('/tmp/pa-paired-move-');
  let dispose: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await dispose?.(); }
    finally { await rm(temp, { recursive: true, force: true }); }
  });
  const root = join(temp, 'vault');
  const put = (path: string, text: string | Buffer) => writeFile(join(root, path), text);
  const vaultId = 'fixture';
  const path = 'Projects/Active/Plan Board.md', destination = 'Projects/Done/Plan Board.md';
  const support = path.slice(0, -3), targetSupport = destination.slice(0, -3);
  const details = support + '/Nested/Details';
  const note = { path, destination, kind: 'note' as const };
  const folder = { path: support, destination: targetSupport, kind: 'folder' as const };
  const pair = { path, destination };
  const noteText = `# Overview\n\n![[${details}#Scope|project details]]\n`;
  const guide = Buffer.alloc(64 * 1024, 42);
  const poster = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X8l1sAAAAASUVORK5CYII=', 'base64');
  const files = new Map<string, string | Buffer>([
    [path, noteText],
    [details + '.md', '# Scope\n\n[[Projects/Active/Plan Board]]\n'],
    [support + '/Log.md', '# Project log\n'],
    [support + '/Poster.png', poster],
    [support + '/Guide.pdf', guide],
    ['Memo.md', '# Independent memo\n'],
    ['References/Formats.md', `---\nrelated: "[[Projects/Active/Plan Board]]"\n---\n\n🌲 [plan](../Projects/Active/Plan%20Board.md#Overview) and ![[${support}/Poster.png]].\n`],
  ]);
  // Every project has some unrelated references as well as repeated distinct
  // source spans for the landing note and a child of its support directory.
  const refs = `- [[Projects/Active/Plan Board#Overview|plan]], ![[${details}#Scope]], [[Contexts/Studio]]\n`;
  for (let i = 1; i < 155; i++) {
    const name = 'Projects/Active/Project ' + String(i).padStart(3, '0');
    files.set(name + '.md', '# Project\n\n' + refs.repeat(7));
    if (i <= 75) {
      files.set(name + '/Notes.md', '# Support notes\n');
      files.set(name + '/Cover.png', poster);
    }
  }
  for (let i = 1; i <= 64; i++) files.set(`References/Thread ${i}.md`, refs.repeat(3));
  for (let i = 1; i <= 12; i++) files.set(`Areas/${i % 2 ? 'Home' : 'Studio'}/Area ${i}.md`, '# Area\n');
  for (let i = 1; i <= 5; i++) files.set(`People/Person ${i}.md`, '# Person\n');
  files.set('Contexts/Studio.md', '# Studio\n');
  const dirs = new Set(['Projects/Done']);
  for (const path of files.keys()) {
    for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) dirs.add(parent);
  }
  const visible = files.size + dirs.size;
  const occurrences = 154 * 7 * 3 + 64 * 3 * 3 + 5;
  assert.ok(visible >= 475 && visible <= 512, String(visible));
  await Promise.all([...dirs, '.obsidian'].map(dir => mkdir(join(root, dir), { recursive: true })));
  await Promise.all([...files, ['.obsidian/app.json', '{"alwaysUpdateLinks":true}'] as const]
    .map(([path, data]) => put(path, data)));

  const runner = DesktopLinks.prototype.run;
  const evidenceArgBytes: number[] = [];
  let dispatchGateMs = 0;
  let race: { kind: 'eval' | 'move'; phase: 'before_command' | 'after_close'; edit: () => Promise<void> } | undefined;
  t.mock.method(DesktopLinks.prototype, 'run', function (this: DesktopLinks, ...args: Parameters<DesktopLinks['run']>) {
    const [target, operation, check, ...rest] = args;
    if (operation.kind === 'eval' && operation.code.includes('const indexed = [];'))
      evidenceArgBytes.push(Buffer.byteLength('code=' + operation.code));
    return runner.call(this, target, operation, async (phase, request) => {
      if (race?.kind === operation.kind && race.phase === phase) {
        const { edit } = race;
        race = undefined;
        await edit();
      }
      const start = performance.now();
      await check(phase, request);
      if (operation.kind === 'move' && phase === 'before_command') dispatchGateMs = performance.now() - start;
    }, ...rest);
  });
  const { bb, harness } = createFakePluginHost({ pluginId: 'obsidian' });
  dispose = () => harness.lifecycle.dispose();
  const sdk = { ...bb.sdk, plugins: {
    async list() { return { plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }; },
    async callRpc({ method, input, outputSchema }: { method: string; input: { revision: number }; outputSchema: { parse(value: unknown): unknown } }) {
      const stat = await lstat(root, { bigint: true });
      const replies: Record<string, unknown> = {
        status: { mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, available: true, connected: false, challenge: null, mirrors: [
          { id: vaultId, folder: { name: 'Fixture' }, initialized: true, enabled: false, phase: 'paused',
            lastSuccess: null, failure: null, filesystem: 'ready',
            local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null } },
        ] },
        mirrorConfigure: { ok: true, value: { revision: input?.revision } },
        mirrorWriteCheck: { ok: true, value: null },
        mirrorDirectoryGrant: { directory: root, rootDev: String(stat.dev), rootIno: String(stat.ino) },
        mirrorDirectory: { directory: root },
        fileReceipts: { ok: true, value: [] },
        fileMoveReceipts: { ok: true, value: [] },
      };
      assert.ok(method in replies, method);
      return outputSchema.parse(replies[method]);
    },
  } } as unknown as BbPluginApi['sdk'];
  await plugin({ ...bb, sdk });
  const connected = await harness.behavior.callRpc('connect', { vaultId }) as { desktop: { mode: string } };
  assert.equal(connected.desktop.mode, 'managed');
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const call = (method: string, input: object) => harness.behavior.callRpc(method, { vaultId, ...input }, gtd);
  const proof = (subject: string, steps: Array<typeof note | typeof folder>) =>
    call('projectMoveEvidence', { path: subject, pair, steps }) as Promise<{
      revision: string; noteHash: string; noteIdentity: string; affected: true; current: string; projected: string[];
    }>;
  const move = (step: typeof note | typeof folder, revision: string, expectedHash?: string, replay = false) =>
    call(replay ? 'replayLocalMutation' : 'movePath', { ...step, operationId: noteOperationId(), expectedTree: revision, expectedHash,
      ...(replay && { type: 'checked_move' }) }) as Promise<PathMoveReceipt>;
  const receipt = (operationId: string) => call('moveReceipt', { operationId, includeLocalExpectedHash: true });
  const assertReceipt = async (result: PathMoveReceipt, revision: string, expectedHash = digest('')) => {
    assert.deepEqual(await receipt(result.operationId), {
      ...result, localExpectedHash: expectedHash, localExpectedTree: revision,
    });
  };

  const coldStarted = performance.now();
  const before = await proof(path, [note, folder]);
  const coldMs = performance.now() - coldStarted;
  assert.equal(before.affected, true);
  assert.equal(before.noteHash, digest(noteText));
  const warm: number[] = [];
  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    assert.deepEqual(await proof(path, [note, folder]), before);
    warm.push(performance.now() - start);
  }
  const movedNote = await move(note, before.revision, before.noteHash);
  assert.equal(movedNote.outcome, 'moved_locally_pending_sync');
  await assertReceipt(movedNote, before.revision, before.noteHash);
  const provisional = await proof(destination, [folder]);

  // Recover the remaining step from the exact note receipt and fingerprints.
  // The whole-tree revision must be refreshed even when the edit is unrelated.
  await put('Memo.md', '# Edited while the pair was incomplete\n');
  const stale = await move(folder, provisional.revision, undefined, true);
  assert.equal(stale.outcome, 'not_moved');
  await assertReceipt(stale, provisional.revision);
  const resumed = await proof(destination, [folder]);
  assert.notEqual(resumed.revision, provisional.revision);
  assert.equal(resumed.noteIdentity, before.noteIdentity);
  assert.equal(resumed.current, before.projected[0]);
  assert.deepEqual(resumed.projected, before.projected.slice(1));

  const source = 'References/Thread 1.md';
  const originalReferrer = await readFile(join(root, source), 'utf8');
  const racedText = originalReferrer + `\nSee [[${details}]].\n`;
  race = { kind: 'eval', phase: 'after_close', edit: () => put(source, racedText) };
  await assert.rejects(() => proof(destination, [folder]));
  assert.equal(race, undefined);
  assert.equal(await readFile(join(root, source), 'utf8'), racedText);
  const changed = await proof(destination, [folder]);
  assert.notEqual(changed.current, resumed.current);
  await put(source, originalReferrer);
  const ready = await proof(destination, [folder]);
  assert.equal(ready.current, resumed.current);

  race = { kind: 'move', phase: 'before_command', edit: () => put(source, racedText) };
  const held = await move(folder, ready.revision);
  assert.equal(race, undefined);
  assert.equal(held.outcome, 'not_moved');
  await assertReceipt(held, ready.revision);
  assert.equal((await lstat(join(root, support))).isDirectory(), true);
  await assert.rejects(lstat(join(root, targetSupport)), { code: 'ENOENT' });
  await put(source, originalReferrer);
  const fresh = await proof(destination, [folder]);
  assert.equal(fresh.current, resumed.current);
  const oldFolder = await lstat(join(root, support));
  const startMove = performance.now();
  const movedFolder = await move(folder, fresh.revision);
  const moveMs = performance.now() - startMove;
  assert.equal(movedFolder.outcome, 'moved_locally_pending_sync');
  await assertReceipt(movedFolder, fresh.revision);
  await assertReceipt(movedNote, before.revision, before.noteHash);
  const final = await proof(destination, []);
  assert.equal(final.current, before.projected[1]);
  assert.equal(final.noteIdentity, before.noteIdentity);
  assert.equal((await lstat(join(root, targetSupport))).ino, oldFolder.ino);
  assert.deepEqual(await readFile(join(root, targetSupport, 'Guide.pdf')), guide);
  assert.deepEqual(await readFile(join(root, targetSupport, 'Poster.png')), poster);
  assert.equal(await readFile(join(root, 'Memo.md'), 'utf8'), '# Edited while the pair was incomplete\n');
  await assert.rejects(lstat(join(root, path)), { code: 'ENOENT' });
  await assert.rejects(lstat(join(root, support)), { code: 'ENOENT' });

  for (const [path, content, category] of [
    ['.Hidden.md', '# An unrelated hidden note\n', 'conflict'],
    ['Other.canvas', '{"nodes":[],"edges":[]}', 'unsupported'],
    ['References/thread 1.md', '# A path case variant\n', 'conflict'],
    ['Reference definition.md', '[example]: Projects/Done/Plan%20Board.md\n', 'unsupported'],
  ]) {
    await put(path, content);
    await assert.rejects(() => proof(destination, []));
    assert.match(JSON.stringify(harness.inspection.logEntries.slice(-2)), new RegExp('Obsidian rpc ' + category));
    await rm(join(root, path));
  }
  await put('References/Studio.md', '# A second Studio\n');
  await put('Ambiguous.md', '[[Studio]]\n');
  await assert.rejects(() => proof(destination, []));
  assert.match(JSON.stringify(harness.inspection.logEntries.slice(-2)), /Obsidian rpc ambiguous_link/);
  assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /Plan Board|Thread 1|Edited while/);

  warm.sort((a, b) => a - b);
  const maxArg = Math.max(...evidenceArgBytes);
  assert.ok(maxArg > 0 && maxArg < 4096, String(maxArg));
  t.diagnostic(`${visible} visible paths, ${occurrences} internal occurrences, ${maxArg} argv bytes. ` +
    `Cold proof ${Math.round(coldMs)} ms, warm median ${Math.round((warm[4] + warm[5]) / 2)} ms, ` +
    `warm p95 ${Math.round(warm[9])} ms (10 samples), dispatch check ${Math.round(dispatchGateMs)} ms, ` +
    `checked folder move ${Math.round(moveMs)} ms.`);
});
