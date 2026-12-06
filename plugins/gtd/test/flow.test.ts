import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { registerFlow, flowStorage } from '../core/flow.ts';
import { flowDay, flowDayMs, flowRpc, type FlowResponse } from '../flow-contract.ts';
import type { Area, AreaSnapshot, Project, ProjectSnapshot } from '../core/model.ts';
import { plugin } from '../server.ts';

const today = Date.parse('2026-12-01T16:00:00Z');
const home = { id: 'Areas/Home.md', title: 'Home' };
const work = { id: 'Areas/Work.md', title: 'Work' };
const paper = { id: 'Areas/Paper/', title: 'Paper' };
const source = { backend: 'obsidian', id: 'sample', name: 'Synthetic', scope: 'Projects',
  observedAt: 'now', lastSuccessfulSync: null, sync: null };
const shared = { id: 'Projects/Build.md', title: 'Build', areaIds: [home.id, work.id, work.id], status: 'active' } as const;
const other = { id: 'Projects/Done/Fix.md', title: 'Fix', status: 'done' } as const;
const section = ['- [/] Synthetic progress', '- [x] Synthetic done'].join('\n');

test('background flow counts the GTD populations once and retains historic assignments and observed zeroes', async () => {
  const host = createFakePluginHost({ pluginId: 'gtd' });
  const { bb, harness } = host;
  let now = today, scope: string | null = 'one', inventoryReads = 0;
  let areas: Area[] = [home, work, paper];
  let projects: Project[] = [{ ...shared, areaIds: [...shared.areaIds] }, other];
  const notesRead: string[] = [];
  registerFlow(bb, async () => scope ? { scope, backend: {
    async readBoth() {
      inventoryReads++;
      return {
        projects: { source, projects, complete: true, warnings: [] } satisfies ProjectSnapshot,
        areas: { source, areas, complete: true, warnings: [] } satisfies AreaSnapshot,
      };
    },
    async readActions({ id }) {
      notesRead.push(id);
      return { text: id === shared.id ? section : id === home.id || id === other.id ? '- [ ] Synthetic task' : '' };
    },
  } } : null, () => now);
  const rpc = (options = {}) => harness.behavior.callRpc('readFlow', options) as Promise<FlowResponse>;
  const tool = async (name: string, options: Record<string, unknown>) => {
    const result = await harness.behavior.callAgentTool(name, options);
    assert.ok(typeof result !== 'string' && !result.isError);
    const block = result.content[0];
    assert.equal(block.type, 'text');
    return JSON.parse(block.text);
  };
  try {
    assert.equal((await rpc()).state, 'awaiting');
    assert.equal(inventoryReads, 0, 'Reading history does not collect');
    await harness.behavior.runSchedule('flow-history');
    const first = { capturedAt: today, counts: { todo: 2, in_progress: 1, done: 1 } };
    assert.deepEqual((await rpc()).samples, [first]);
    assert.deepEqual((await rpc({ dataset: 'projects' })).samples[0].counts, { active: 1, deferred: 0, someday: 0, done: 1 });
    assert.deepEqual(notesRead.sort(), [home.id, work.id, shared.id, other.id].sort());
    for (const [areaId, todo] of [[home.id, 1], [work.id, 0]]) {
      assert.deepEqual((await rpc({ areaId })).samples[0].counts, { todo, in_progress: 1, done: 1 });
      assert.deepEqual((await rpc({ areaId, dataset: 'projects' })).samples[0].counts, { active: 1, deferred: 0, someday: 0, done: 0 });
    }
    assert.deepEqual((await rpc({ areaId: paper.id })).samples[0].counts, { todo: 0, in_progress: 0, done: 0 });
    await harness.behavior.runSchedule('flow-history');
    assert.equal(inventoryReads, 2, 'A completed day is not collected again');
    now += 2 * flowDayMs;
    projects = [{ ...shared, areaId: home.id, areaIds: undefined, status: 'deferred' }];
    areas = [home, paper];
    await harness.behavior.runSchedule('flow-history');
    assert.deepEqual((await rpc({ areaId: work.id })).samples, [{ capturedAt: today, counts: { todo: 0, in_progress: 1, done: 1 } }]);
    assert.deepEqual((await rpc({ dataset: 'projects', areaId: home.id })).samples[1].counts,
      { active: 0, deferred: 1, someday: 0, done: 0 });
    assert.deepEqual((await rpc()).samples.map(sample => sample.capturedAt), [today, now]);
    const options = { areaId: work.id, dataset: 'projects', days: 90 };
    assert.deepEqual(await tool('gtd_read_flow', options), await rpc(options));
    const catalog = await harness.behavior.callRpc('listFlowAreas', {});
    assert.deepEqual(catalog, { scope: 'one', areas: [home, paper, work], nextOffset: null });
    assert.deepEqual(await tool('gtd_list_flow_areas', {}), catalog);

    scope = 'different-root-or-folders';
    assert.deepEqual((await rpc()).samples, []);
    assert.deepEqual(await harness.behavior.callRpc('listFlowAreas', {}), { scope, areas: [], nextOffset: null });
    await assert.rejects(harness.behavior.callRpc('listFlowAreas', { offset: 100, scope: 'one' }),
      /Could not load Areas/);
    await harness.behavior.runSchedule('flow-history');
    assert.deepEqual((await rpc({ areaId: work.id })).samples, []);
    scope = 'one';
    assert.deepEqual((await rpc()).samples[0], first);
    scope = null;
    assert.equal((await rpc()).state, 'unconfigured');
    assert.deepEqual((await rpc()).samples, []);
  } finally { await harness.lifecycle.dispose(); }
});

test('partial inventory and TODO failures omit counts and same-day recovery preserves a verified project sample', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd' });
  let now = today, mode = 'partial', inventoryReads = 0;
  const sentinel = 'sensitive@example.test synthetic provider body';
  registerFlow(bb, async () => ({ scope: 'synthetic', backend: {
    async readBoth() {
      inventoryReads++;
      const project = { ...shared, areaIds: [...shared.areaIds], status: mode === 'changed' && inventoryReads % 2 === 0 ? 'done' as const : 'active' as const };
      return { projects: { source, projects: [project], complete: mode !== 'partial', warnings: [] },
        areas: { source, areas: [home, work], complete: true, warnings: [] } };
    },
    async readActions() {
      if (mode === 'private-error') throw Object.assign(new Error(sentinel), { cause: sentinel });
      return { text: section };
    },
  } }), () => now);
  const collection = () => harness.behavior.runSchedule('flow-history');
  const read = (dataset: string) => harness.behavior.callRpc('readFlow', { dataset }) as Promise<FlowResponse>;
  try {
    await collection();
    assert.deepEqual(await read('projects'), { state: 'unavailable', scope: 'synthetic', lastAttemptAt: today, asOf: today, samples: [] });
    mode = 'private-error';
    now += 60 * 60 * 1000;
    await collection();
    assert.equal((await read('projects')).state, 'observed');
    assert.equal((await read('actions')).state, 'unavailable');
    assert.deepEqual((await read('actions')).samples, []);
    const projectSample = (await read('projects')).samples[0];
    mode = 'changed';
    inventoryReads = 0;
    await collection();
    assert.equal((await read('actions')).state, 'unavailable');
    mode = 'verified';
    now += 60 * 60 * 1000;
    await collection();
    assert.deepEqual((await read('projects')).samples, [projectSample]);
    const verified = (await read('actions')).samples[0];
    assert.deepEqual(verified.counts, { todo: 0, in_progress: 3, done: 3 });
    now += 2 * flowDayMs;
    mode = 'private-error';
    await collection();
    assert.equal((await read('actions')).state, 'unavailable');
    assert.deepEqual((await read('actions')).samples, [verified]);
    const logs = JSON.stringify(harness.inspection.logEntries);
    assert.match(logs, /GTD flow_inventory partial_or_invalid/);
    assert.match(logs, /GTD flow_actions unavailable/);
    assert.match(logs, /GTD flow_actions changed/);
    assert.ok(!logs.includes(sentinel));
  } finally { await harness.lifecycle.dispose(); }
});

test('flow keeps 365 Vancouver days and scopes historical catalog paging', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd' });
  try {
    const store = flowStorage(bb.storage);
    const counts = { active: 7, deferred: 0, someday: 0, done: 0 };
    const at = Date.parse('2026-12-01T07:00:00Z');
    assert.equal(flowDay(at - 1) + 1, flowDay(at));
    const observed = new Map([['projects' as const, { counts, areas: Array.from({ length: 102 }, (_, i) => ({
      id: `Areas/Synthetic-${i}.md`, title: `Synthetic-${i}`, counts,
    })) }]]);
    store.record('first', at - 365 * flowDayMs, observed);
    store.record('first', at - 364 * flowDayMs, observed);
    store.record('first', at, observed);
    const read = (days: number) => store.read('first', flowRpc.readFlow.input.parse({ dataset: 'projects', days }), at);
    assert.deepEqual(read(365).samples.map(row => row.capturedAt), [at - 364 * flowDayMs, at]);
    assert.deepEqual(read(30).samples.map(row => row.capturedAt), [at]);
    assert.equal(store.areas('first', 0, at).nextOffset, 100);
    assert.equal(store.areas('first', 100, at).areas.length, 2);
    assert.deepEqual(store.areas('different', 0, at).areas, []);
  } finally { await harness.lifecycle.dispose(); }
});

test('installed GTD flow selects the vault root and folders and reuses the Obsidian TODO read', async () => {
  let inventoryReads = 0;
  const calls: string[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'sample' }, sdk: { plugins: {
    async callRpc({ method, input }: any) {
      calls.push(method);
      if (method === 'vaultLocations') return { vaults: [
        { id: 'sample', root: '', name: 'Synthetic' }, { id: 'sample', root: 'Library', name: 'Synthetic nested vault' },
      ], incomplete: false };
      if (method === 'vaultInventory') {
        inventoryReads++;
        return { source: { vaultId: 'sample', name: 'Synthetic', cloudConnected: false, enabled: false,
          phase: 'paused', lastSuccess: null, failure: null }, incomplete: false,
        notes: [{ path: shared.id, properties: { area: shared.areaIds }, malformed: false },
          { path: home.id, properties: {}, malformed: false }, { path: work.id, properties: {}, malformed: false }],
        folders: ['Projects', 'Areas'] };
      }
      if (method === 'readNoteSection') {
        assert.equal(input.heading, 'TODO');
        return { hash: 'a'.repeat(64), text: input.path === shared.id ? section : '' };
      }
      throw new Error('Unexpected synthetic RPC');
    },
  } } });
  await plugin(bb);
  try {
    assert.equal(inventoryReads, 0);
    await harness.behavior.runSchedule('flow-history');
    assert.equal(inventoryReads, 2);
    assert.equal(calls.filter(method => method === 'readNoteSection').length, 3);
    const response = await harness.behavior.callRpc('readFlow', { areaId: work.id }) as FlowResponse;
    assert.deepEqual(response.samples[0].counts, { todo: 0, in_progress: 1, done: 1 });
    for (const setting of [{ areasFolder: 'Other Areas' }, { projectsFolder: 'Other Projects' }, { vaultId: 'sample/Library' }]) {
      await harness.behavior.setSettings({ areasFolder: 'Areas', projectsFolder: 'Projects', vaultId: 'sample', ...setting });
      const changed = await harness.behavior.callRpc('readFlow', { areaId: work.id }) as FlowResponse;
      assert.equal(changed.state, 'awaiting');
      assert.notEqual(changed.scope, response.scope);
      assert.deepEqual(changed.samples, []);
    }
    await harness.behavior.setSettings({ areasFolder: 'Areas', projectsFolder: 'Projects', vaultId: 'sample' });
    const restored = await harness.behavior.callRpc('readFlow', { areaId: work.id }) as FlowResponse;
    assert.deepEqual(restored.samples, response.samples);
  } finally { await harness.lifecycle.dispose(); }
});
