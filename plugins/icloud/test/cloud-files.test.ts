import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createFakePluginHost, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { CloudError } from '../core/ports.ts';
import type { Mirror } from '../core/ports.ts';
import { CLOUD_FILE_MAX_BYTES } from '../core/cloud-files.ts';
import type { CloudDownload, CloudEntry, CloudFileSource } from '../core/cloud-files.ts';
import { FakeCloudProvider, MemoryState } from './fakes.ts';

const sentinel = 'SYNTHETIC_PRIVATE_SENTINEL';
const runId = '22222222-2222-4222-8222-222222222222';
const receipt = Buffer.from('%PDF-1.7 synthetic receipt bytes\n');
const modTime = '2026-12-05T18:04:05.000Z';
const mirror = (id: string, state: Partial<Mirror> = {}): Mirror => ({
  id, folder: { id: sentinel, name: 'Inbox Files', ancestors: [] },
  initialized: true, enabled: false, phase: 'paused', failure: null, blocker: null, lastSuccess: null, ...state,
});

class FakeSource implements CloudFileSource {
  calls: string[] = [];
  verifyError: Error | null = null;
  listError: Error | null = null;
  dirs = new Map<string, CloudEntry[]>([['', [
    { name: 'receipt-1234.pdf', isDir: false, size: receipt.length, modTime },
    { name: 'notes.txt', isDir: false, size: 5, modTime: '2026-12-01T00:00:00.000Z' },
    { name: 'Scans', isDir: true, size: 0, modTime: '2026-11-01T00:00:00.000Z' },
  ]], ['Scans', [{ name: `${sentinel}.pdf`, isDir: false, size: 3, modTime }]]]);
  bytes = new Map<string, Buffer>([['receipt-1234.pdf', receipt], ['notes.txt', Buffer.from('hello')], [`Scans/${sentinel}.pdf`, Buffer.from('abc')]]);
  afterOpen: (() => void) | null = null;
  async verify(target: Mirror) { this.calls.push(`verify:${target.id}`); if (this.verifyError) throw this.verifyError; }
  async list(_target: Mirror, directory: string[]) {
    this.calls.push(`list:${directory.join('/')}`);
    if (this.listError) throw this.listError;
    const entries = this.dirs.get(directory.join('/'));
    if (!entries) throw new CloudError('sync_failed');
    return { entries: structuredClone(entries), complete: true };
  }
  async open(_target: Mirror, path: string[]): Promise<CloudDownload> {
    this.calls.push(`open:${path.join('/')}`);
    const bytes = this.bytes.get(path.join('/'))!;
    this.afterOpen?.();
    return { stream: Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]), length: bytes.length };
  }
}

async function fixture(mirrors: Mirror[], connected = true) {
  const host = createFakePluginHost({ pluginId: 'icloud', agentSkillIds: ['icloud-maintenance'] });
  const provider = new FakeCloudProvider();
  const repository = new MemoryState();
  repository.value.connected = connected;
  repository.value.mirrors = mirrors;
  const source = new FakeSource();
  const storage = await mkdtemp('/tmp/icloud-cloud-files-');
  await plugin(host.bb, { provider, repository, cloudFiles: source, threadStorageRoot: async threadId => { assert.equal(threadId, 'test-thread'); return storage; } });
  for (let attempt = 0; connected && attempt < 20; attempt++) {
    if ((await host.harness.behavior.callRpc('status', null) as { connectionCheck: string }).connectionCheck === 'verified') break;
    await new Promise(resolve => setImmediate(resolve));
  }
  const tool = (name: string) => {
    const registered = host.harness.inspection.registrations.agentTools.find(tool => tool.name === name);
    assert.ok(registered);
    return registered;
  };
  const call = async (name: string, input: Record<string, unknown>, signal = new AbortController().signal) => {
    const parsed = tool(name).parse(input);
    if (!parsed.ok) return { schemaRejected: true };
    const response = await tool(name).execute(parsed.value, { threadId: 'test-thread', projectId: 'test-project', signal });
    assert.ok(typeof response === 'object' && response.content[0].type === 'text');
    const value = JSON.parse(response.content[0].text);
    assert.equal(response.isError, !value.ok);
    return value;
  };
  const logs = () => JSON.stringify(host.harness.inspection.logEntries);
  const files = async () => (await readdir(storage, { recursive: true })).sort();
  return { host, repository, provider, source, storage, call, logs, files,
    close: async () => { await host.harness.lifecycle.dispose(); await rm(storage, { recursive: true, force: true }); } };
}

for (const [label, state] of [
  ['paused after sync_failed', { enabled: false, phase: 'paused', failure: 'sync_failed', retry: { attempts: 3, after: 1 } }],
  ['failed at a deletion safety stop', { enabled: false, phase: 'failed', failure: 'deletion_guard', blocker: 'deletion_guard' }],
  ['ready', { enabled: true, phase: 'ready', lastSuccess: '2026-12-05T00:00:00.000Z' }],
] as const) {
  test(`lists and fetches one exact cloud file when the mirror is ${label}, leaving its state unchanged`, async () => {
    const f = await fixture([mirror('inbox', state as Partial<Mirror>), mirror('other', { enabled: true, phase: 'ready' })]);
    try {
      const before = structuredClone(f.repository.value);
      const listed = await f.call('icloud_list_cloud_files', { folderId: 'inbox', nameFilter: 'RECEIPT' });
      assert.equal(listed.ok, true);
      assert.equal(listed.matched, 1);
      assert.deepEqual(listed.entries, [{ name: 'receipt-1234.pdf', path: 'receipt-1234.pdf', kind: 'file', size: receipt.length, modTime }]);
      assert.equal(listed.folder.phase, before.mirrors[0].phase);

      const fetched = await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'receipt-1234.pdf', expectedSize: receipt.length, expectedModTime: modTime });
      assert.equal(fetched.ok, true);
      assert.equal(fetched.status, 'fetched');
      assert.equal(fetched.size, receipt.length);
      assert.equal(fetched.modTime, modTime);
      assert.equal(fetched.sha256, createHash('sha256').update(receipt).digest('hex'));
      assert.match(fetched.path, /^icloud-[0-9a-f-]+\/receipt-1234\.pdf$/);
      assert.deepEqual(await readFile(join(f.storage, fetched.path)), receipt);
      assert.equal((await stat(join(f.storage, fetched.path))).mode & 0o777, 0o600);
      const provenance = JSON.parse(await readFile(join(f.storage, fetched.path.split('/')[0], '.provenance.json'), 'utf8'));
      assert.equal(provenance.sha256, fetched.sha256);
      assert.equal(provenance.folderId, 'inbox');

      // Strictly read-only toward the mirror and its scheduling/recovery state.
      assert.deepEqual(f.repository.value, before);
      assert.equal(f.provider.synced + f.provider.prepared, 0);
      assert.equal(fetched.folder.phase, before.mirrors[0].phase);
      assert.equal(fetched.folder.enabled, before.mirrors[0].enabled);
      assert.equal(fetched.folder.failure, before.mirrors[0].failure);
      assert.deepEqual(f.source.calls, ['verify:inbox', 'list:', 'verify:inbox', 'list:', 'open:receipt-1234.pdf', 'list:']);
      assert.doesNotMatch(f.logs(), /receipt|cloud_file/i);
    } finally { await f.close(); }
  });
}

test('maintenance hold, exclusive mirror access and an active fetch refuse without reading', async () => {
  const f = await fixture([mirror('inbox')]);
  try {
    assert.equal((await f.host.harness.behavior.runCli(['maintenance', 'pause', '--run-id', runId, '--json'])).exitCode, 0);
    for (const [name, input] of [['icloud_list_cloud_files', { folderId: 'inbox' }], ['icloud_fetch_cloud_file', { folderId: 'inbox', path: 'receipt-1234.pdf' }]] as const) {
      const refused = await f.call(name, input);
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, 'busy');
    }
    assert.deepEqual(f.source.calls, []);
    assert.equal((await f.host.harness.behavior.runCli(['maintenance', 'restore', '--run-id', runId, '--json'])).exitCode, 0);

    f.source.verifyError = new CloudError('busy'); // the worker's exclusive file access
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'receipt-1234.pdf' })).error.code, 'busy');
    f.source.verifyError = null;

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = f.source.verify.bind(f.source);
    f.source.verify = async target => { await gate; return original(target); };
    const first = f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'receipt-1234.pdf' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'notes.txt' })).error.code, 'busy');
    release();
    assert.equal((await first).ok, true);
    assert.match(f.logs(), /iCloud cloud_file_(list|fetch) busy/);
  } finally { await f.close(); }
});

test('maintenance pause cancels an in-flight fetch and leaves no file', async () => {
  const f = await fixture([mirror('inbox')]);
  try {
    let opened!: () => void;
    const started = new Promise<void>(resolve => { opened = resolve; });
    f.source.open = async () => {
      opened();
      return { stream: Readable.from((async function* () { yield receipt.subarray(0, 4); await new Promise(resolve => setTimeout(resolve, 200)); yield receipt.subarray(4); })()), length: receipt.length };
    };
    const pending = f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'receipt-1234.pdf' });
    await started;
    const pause = f.host.harness.behavior.runCli(['maintenance', 'pause', '--run-id', runId, '--json']);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'cancelled');
    assert.equal((await pause).exitCode, 0);
    assert.deepEqual(await f.files(), []);
  } finally { await f.close(); }
});

test('oversize, traversal, missing, directory and ambiguous names are refused before any copy', async () => {
  const f = await fixture([mirror('inbox')]);
  try {
    f.source.dirs.get('')!.push({ name: 'huge.mov', isDir: false, size: CLOUD_FILE_MAX_BYTES + 1, modTime },
      { name: 'twice.pdf', isDir: false, size: 3, modTime }, { name: 'twice.pdf', isDir: false, size: 4, modTime });
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'huge.mov' })).error.code, 'too_large');
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'missing.pdf' })).error.code, 'not_found');
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'Scans' })).error.code, 'not_a_file');
    const ambiguous = await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'twice.pdf' });
    assert.equal(ambiguous.error.code, 'ambiguous');
    assert.equal((await f.call('icloud_list_cloud_files', { folderId: 'inbox', nameFilter: 'twice' })).matched, 2);
    assert.equal(f.source.calls.filter(call => call.startsWith('open:')).length, 0);

    const calls = f.source.calls.length;
    for (const path of ['../receipt-1234.pdf', 'Scans/../../x', '/etc/passwd', 'Scans//x', './receipt-1234.pdf', 'Scans/.', '.hidden',
      'a\\b', 'line\nbreak', 'trailing/', ' receipt-1234.pdf', 'receipt-1234.pdf.', Array(17).fill('d').join('/'), `${'x'.repeat(256)}`]) {
      const result = await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path });
      assert.equal(result.schemaRejected ?? result.error.code, result.schemaRejected ? true : 'invalid_path', path);
    }
    for (const directory of ['..', '/', 'Scans/..', 'Scans/']) {
      assert.equal((await f.call('icloud_list_cloud_files', { folderId: 'inbox', directory })).error.code, 'invalid_path');
    }
    assert.equal(f.source.calls.length, calls, 'invalid paths never reach the provider');

    const nested = await f.call('icloud_list_cloud_files', { folderId: 'inbox', directory: 'Scans' });
    assert.equal(nested.entries[0].path, `Scans/${sentinel}.pdf`);
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: `Scans/${sentinel}.pdf` })).ok, true);
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'receipt-1234.pdf', expectedSize: 1 })).error.code, 'source_changed');
    assert.equal((await f.call('icloud_list_cloud_files', { folderId: 'inbox', directory: 'Nope' })).error.code, 'unavailable');
    assert.equal((await f.files()).length, 3, 'only the fetched nested file, its directory and provenance remain');
    assert.doesNotMatch(f.logs(), new RegExp(`${sentinel}|twice|huge|passwd`));
    for (const expected of ['too_large', 'not_found', 'not_a_file', 'ambiguous', 'invalid_path', 'source_changed', 'unavailable'])
      assert.match(f.logs(), new RegExp(`iCloud cloud_file_(fetch|list) ${expected}`));
  } finally { await f.close(); }
});

test('changes during transfer and storage failures publish nothing', async () => {
  const f = await fixture([mirror('inbox')]);
  try {
    // More bytes than the listed version.
    f.source.bytes.set('notes.txt', Buffer.from('hello, longer'));
    f.source.open = async (_m, path) => ({ stream: Readable.from([f.source.bytes.get(path.join('/'))!]), length: null });
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'notes.txt' })).error.code, 'source_changed');
    // Fewer bytes than the listed version.
    f.source.bytes.set('notes.txt', Buffer.from('hey'));
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'notes.txt' })).error.code, 'source_changed');
    // The entry changed in iCloud after the bytes were read.
    f.source.bytes.set('notes.txt', Buffer.from('hello'));
    f.source.afterOpen = () => { f.source.dirs.get('')![1].modTime = '2026-12-06T00:00:00.000Z'; };
    delete (f.source as Partial<FakeSource>).open;
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'notes.txt' })).error.code, 'source_changed');
    // A failing provider stream is a transport failure.
    f.source.open = async () => ({ stream: Readable.from((async function* () { yield Buffer.from('he'); throw new Error(sentinel); })()), length: 5 });
    f.source.dirs.get('')![1].modTime = '2026-12-01T00:00:00.000Z';
    assert.equal((await f.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'notes.txt' })).error.code, 'unavailable');
    assert.deepEqual(await f.files(), []);
    assert.doesNotMatch(f.logs(), new RegExp(sentinel));
  } finally { await f.close(); }
});

test('exact folder selection, connection and account proof are required', async () => {
  const f = await fixture([mirror('inbox'), mirror('old', { phase: 'retained', replacementId: 'inbox' })]);
  try {
    const configuration = await f.host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
    assert.deepEqual(configuration.tools.map(tool => tool.name).slice(2), ['icloud_list_cloud_files', 'icloud_fetch_cloud_file']);
    assert.match(configuration.instructions ?? '', /never use the plugin’s private rclone control socket/);
    for (const folderId of ['Inbox', 'Inbox Files', 'old', sentinel]) {
      assert.equal((await f.call('icloud_list_cloud_files', { folderId })).error.code, 'invalid_selection');
    }
    f.source.verifyError = new CloudError('source_changed');
    assert.equal((await f.call('icloud_list_cloud_files', { folderId: 'inbox' })).error.code, 'source_changed');
    f.source.verifyError = new CloudError('authentication');
    assert.equal((await f.call('icloud_list_cloud_files', { folderId: 'inbox' })).error.code, 'authentication');
    f.source.verifyError = new Error(sentinel);
    const unknown = await f.call('icloud_list_cloud_files', { folderId: 'inbox' });
    assert.equal(unknown.error.code, 'unavailable');
    assert.doesNotMatch(JSON.stringify(unknown) + f.logs(), new RegExp(sentinel));
    assert.equal(f.source.calls.filter(call => !call.startsWith('verify')).length, 0);
  } finally { await f.close(); }
  const offline = await fixture([mirror('inbox')], false);
  try {
    assert.equal((await offline.call('icloud_fetch_cloud_file', { folderId: 'inbox', path: 'receipt-1234.pdf' })).error.code, 'authentication');
    assert.deepEqual(offline.source.calls, []);
  } finally { await offline.close(); }
});
