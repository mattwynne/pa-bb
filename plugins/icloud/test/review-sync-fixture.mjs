import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin as gtdPlugin } from '../../gtd/server.ts';
import { plugin as icloudPlugin } from '../server.ts';
import { plugin as obsidianPlugin } from '../../obsidian/server.ts';
import { emptyState } from '../core/ports.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { syncArguments } from '../adapters/rclone-cloud-provider.ts';

export async function reviewSyncFixture(t, project, emailUrl, { mode, rejectBeforeWrite = false, areaId }) {
  assert.ok(mode === 'direct' || mode === 'legacy');
  const scanningFilesystem = mode === 'direct' ? 'ready' : 'guarded';
  const directory = await mkdtemp('/tmp/pa-review-sync-');
  const remote = join(directory, 'replica/Vault');
  // GTD imports its catalog from the vault once; each Project note carries its stable ID.
  const note = `---\nid: project-${randomUUID()}\n---\n\n# Synthetic project\n`;
  const hosts = new Map();
  const saves = [];
  const commits = [];
  const changes = [];
  const hooks = {};
  let scan, releaseScan;
  const rpc = (caller, destination, method, input, signal) => hosts.get(destination).harness.behavior.callRpc(method, input, {
    experimental_caller: { kind: 'plugin', pluginId: caller },
    signal,
  });
  const host = (id, settings) => {
    const instance = createFakePluginHost({ pluginId: id, settings, sdk: { plugins: {
      list: async () => ({ plugins: [...hosts.keys()].map(id => ({ id, enabled: true, status: 'running' })) }),
      async callRpc(request) {
        const { pluginId, method, input, signal, outputSchema } = request;
        if (pluginId === 'fastmail') {
          assert.equal(method, 'fastmailConversationStatus');
          assert.deepEqual(input, { url: emailUrl });
          return outputSchema.parse({ status: 'ok', unread: 0, sender: null, latestAt: null });
        }
        if (id === 'obsidian' && pluginId === 'icloud' && mode === 'legacy') {
          // Keep the old file RPC path before the scan so a preparatory read
          // cannot promote the mirror to direct access. During the scan use
          // iCloud's actual guarded status, not a fabricated busy response.
          assert.ok(method !== 'mirrorDirectory' && method !== 'mirrorDirectoryGrant', 'legacy fixture requested a direct handoff');
          if (method === 'status') {
            const catalog = await status();
            return outputSchema.parse(catalog.mirrors[0].filesystem === 'ready'
              ? { ...catalog, mirrorAccessVersion: undefined } : catalog);
          }
        }
        if (method === 'addSectionLink') {
          saves.push(input);
          await hooks.beforeLinkSave?.(input);
          if (rejectBeforeWrite) await writeFile(join(local, project.id), note + 'Concurrent edit.\n');
        }
        if (method === 'fileCommit') commits.push(input);
        if (method === 'applyNoteChange') {
          changes.push(input);
          await hooks.beforeNoteChange?.(input);
        }
        if (id === 'gtd') await hooks.beforeGtdCall?.(method, input);
        if (id === 'gtd' && method === 'writeNoteSection') await hooks.beforeSectionWrite?.(input);
        if (id === 'gtd' && method === 'replayLocalMutation') await hooks.beforeLocalReplay?.(input);
        // Provide ready-state inventory metadata without Desktop, from the mirror's files. Guarded
        // inventory and all note mutations/receipts use the actual adapters.
        if (method === 'vaultInventory' && (await status()).mirrors[0].filesystem === 'ready')
          return outputSchema.parse({ source: { vaultId: project.source, name: 'Synthetic', cloudConnected: true,
            enabled: true, phase: 'ready', lastSuccess: null, failure: null }, ...await inventory(input), incomplete: false });
        return outputSchema.parse(await rpc(id, pluginId, method, input, signal));
      },
    } } });
    hosts.set(id, instance);
    return instance;
  };
  const cloud = host('icloud');
  const root = join(dirname(cloud.bb.storage.database().name), 'sync');
  const local = join(root, 'mirrors', project.source);
  const baseline = join(root, 'baselines', project.source);
  const worker = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY);
  t.after(async () => {
    releaseScan?.();
    try { await scan; } finally {
      for (const { harness } of [...hosts.values()].reverse()) await harness.lifecycle.dispose();
      await worker.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  /** Notes and folders below the requested folders, with the requested frontmatter fields, as Desktop reports them. */
  async function inventory({ root, folders = [root], fields = [] }) {
    const entries = (await readdir(join(local, 'Life'), { recursive: true, withFileTypes: true }))
      .map(entry => ({ path: relative(local, join(entry.parentPath, entry.name)), folder: entry.isDirectory() }))
      .filter(({ path }) => !path.includes('/.') && folders.some(folder => path.startsWith(folder + '/')));
    const notes = [];
    for (const { path } of entries.filter(entry => !entry.folder && entry.path.endsWith('.md'))) {
      const front = /^---\n([\s\S]*?)\n---\n/.exec(await readFile(join(local, path), 'utf8'))?.[1] ?? '';
      const properties = Object.fromEntries(front.split('\n').map(line => line.split(': ')).filter(([key]) => fields.includes(key))
        .map(([key, ...value]) => { try { return [key, JSON.parse(value.join(': '))]; } catch { return [key, value.join(': ')]; } }));
      notes.push({ path, properties, malformed: false });
    }
    return { notes, folders: [...folders, ...entries.filter(entry => entry.folder).map(entry => entry.path)] };
  }
  for (const folder of [local, baseline, join(remote, 'Life/Projects'), join(remote, 'Life/Areas'), join(remote, 'Life/.obsidian')])
    await mkdir(folder, { recursive: true });
  await writeFile(join(remote, 'Life/.obsidian/app.json'), '{}');
  await writeFile(join(remote, project.id), note);
  if (areaId) {
    await mkdir(dirname(join(remote, areaId)), { recursive: true });
    await writeFile(join(remote, areaId), '# Synthetic Area\n');
  }
  const initial = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY);
  try {
    await initial.ensure();
    await initial.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: join(directory, 'replica') }, opt: { nonInteractive: true } });
    await initial.run([...syncArguments('icloud:Vault', local, baseline, false), '--resync']);
    await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
  } finally { await initial.stop(); }

  const obsidian = host('obsidian', { desktopBinary: '/unused' });
  const gtd = host('gtd', { vaultId: project.source + '/Life' });
  let cloudState = { ...emptyState(), connected: true, mirrors: [{
    id: project.source, folder: { id: 'VmF1bHQ', name: 'Vault', ancestors: [] }, enabled: true,
    initialized: true, phase: 'ready', failure: null, blocker: null, lastSuccess: null,
  }] };
  await icloudPlugin(cloud.bb, {
    worker, repository: { load: async () => cloudState, save: async value => { cloudState = value; } },
  });
  let config = { revision: 1, vaultIds: [project.source], names: { [project.source]: 'Vault' } };
  await obsidianPlugin(obsidian.bb, { repository: { load: async () => config, save: async value => { config = value; } } });
  function status() { return cloud.harness.behavior.callRpc('status', null); }
  await gtdPlugin(gtd.bb);
  assert.equal((await status()).mirrors[0].filesystem, 'ready');
  if (mode === 'direct') {
    const grant = await rpc('obsidian', 'icloud', 'mirrorDirectoryGrant', { mirrorId: project.source, revision: 1 });
    assert.equal(grant.directory, local);
  }
  // The first start imports GTD's Projects, then its Areas, and changes nothing in the vault.
  const catalog = async () => JSON.parse((await gtd.harness.behavior.runCli(['catalog', 'status'])).stdout);
  gtd.harness.behavior.runService('project-catalog-import');
  let imported = await catalog();
  for (let attempt = 0; attempt < 600 && !(imported.state === 'waiting' || imported.areas?.state === 'imported' || imported.areas?.state === 'waiting'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    imported = await catalog();
  }
  assert.equal(imported.areas?.state, 'imported', JSON.stringify([imported, gtd.harness.inspection.logEntries, obsidian.harness.inspection.logEntries]));
  /** Let GTD bring Obsidian up to date: project the catalog, then deliver Action lists. */
  const catchUp = async () => {
    await gtd.harness.behavior.runSchedule('production-action-delivery');
    for (let attempt = 0; attempt < 600 && (await catalog()).awaitingObsidian; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
  };
  await catchUp();
  return {
    note, saves, commits, changes, hooks, status, scanningFilesystem,
    writeReplica: body => writeFile(join(remote, project.id), body),
    readReplica: (path = project.id) => readFile(join(remote, path), 'utf8'),
    writeConflict: body => writeFile(join(local, project.id + '.icloud-conflict1'), body),
    readConflict: () => readFile(join(local, project.id + '.icloud-conflict1'), 'utf8'),
    gtd: (method, input, signal) => rpc('inbox-zero', 'gtd', method, input, signal),
    catalog, catchUp,
    drain: () => gtd.harness.behavior.runSchedule('deliver-mutations'),
    retry: () => gtd.bb.storage.database().prepare('UPDATE gtd_mutations SET retry_at = 0').run(),
    operationId: requestId => obsidian.bb.storage.database().prepare('SELECT operation_id FROM note_change_requests WHERE request_id = ?').get(requestId)?.operation_id,
    releaseScan: async () => { releaseScan?.(); await scan; },
    scanAgain: () => cloud.harness.behavior.runSchedule('selected-folder-sync'),
    evidence: (operationId, path = project.id) => rpc('gtd', 'obsidian', 'noteEvidence',
      { vaultId: project.source, path, operationId, includeReceiptHash: true }),
    logs: () => JSON.stringify(obsidian.harness.inspection.logEntries),
    canonical: (path = project.id) => readFile(join(local, path), 'utf8'),
    async logical(path = project.id) {
      if (mode === 'direct') return this.canonical(path);
      const read = await rpc('obsidian', 'icloud', 'fileRead',
        { version: 1, revision: 1, mirrorId: project.source, path });
      assert.ok(read.ok, JSON.stringify(read));
      return Buffer.from(read.value.base64, 'base64').toString('utf8');
    },
    async holdScan() {
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      releaseScan = release.resolve;
      const run = worker.run.bind(worker);
      worker.run = async (...args) => {
        if (args[0][0] === 'bisync') {
          assert.ok(!args[0].includes('--resync'));
          started.resolve();
          await release.promise;
        }
        return run(...args);
      };
      scan = cloud.harness.behavior.runSchedule('selected-folder-sync');
      await Promise.race([started.promise, scan.then(() => assert.fail('Ordinary scan exited before the barrier'))]);
      const mirror = (await status()).mirrors[0];
      assert.equal(mirror.phase, 'running');
      assert.equal(mirror.filesystem, scanningFilesystem);
    },
  };
}
