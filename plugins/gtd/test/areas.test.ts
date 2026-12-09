import test from 'node:test';
import assert from 'node:assert/strict';
import { Areas } from '../core/areas.ts';
import { areaFromNote } from '../adapters/obsidian.ts';
import type { AreaSnapshot } from '../core/model.ts';
import { Installation } from '../features/support/installation.ts';
const signal = () => new AbortController().signal;
const data = (): AreaSnapshot => ({ source: { backend: 'fake', id: 'one', name: 'Example', scope: 'Areas', observedAt: 'now', lastSuccessfulSync: null, sync: null }, areas: [{ id: 'Areas/Work.md', title: 'Work' }, { id: 'Areas/Family.md', title: 'Family' }], complete: true, warnings: [] });
test('top-level Area names come from filenames and stay within the exact scope', () => {
  assert.deepEqual(areaFromNote('Areas', 'Areas/Work/Clients.md'), null);
  assert.deepEqual(areaFromNote('Areas', 'Areas/🧰 Work.md'), { id: 'Areas/🧰 Work.md', title: '🧰 Work' });
  for (const path of ['Areas-copy/Work.md', 'Areas/../Work.md', 'Areas/Work.txt', 'Areas\\Work.md', 'Areas/.md'])
    assert.equal(areaFromNote('Areas', path), 'invalid');
});
test('area paging sorts, binds owners, checks access/settings and consumes cursors once', async () => {
  let key = 'one', reads = 0, now = 0, allowed = true;
  const service = new Areas(async () => ({ key, backend: { async readAreas() { reads++; return data(); }, async checkAccess() { if (!allowed) throw new Error('revoked'); } } }), () => now);
  const page = await service.list({ limit: 1 }, signal(), 'a');
  assert.equal(page.totalAreas, 2); assert.equal(page.areas[0].title, 'Family'); assert.ok(page.nextCursor);
  await assert.rejects(service.list({ cursor: page.nextCursor! }, signal(), 'b'), /cursor expired/);
  const last = await service.list({ cursor: page.nextCursor! }, signal(), 'a'); assert.equal(last.nextCursor, null); assert.equal(reads, 1);
  await assert.rejects(service.list({ cursor: page.nextCursor! }, signal(), 'a'), /cursor expired/);
  const next = await service.list({ limit: 1 }, signal(), 'a'); key = 'two';
  await assert.rejects(service.list({ cursor: next.nextCursor! }, signal(), 'a'), /cursor expired/);
  const expires = await service.list({ limit: 1 }, signal(), 'a'); now = 300001;
  await assert.rejects(service.list({ cursor: expires.nextCursor! }, signal(), 'a'), /cursor expired/);
  allowed = false; await assert.rejects(service.list({}, signal(), 'a'), /revoked/);
  service.stop(); await assert.rejects(service.list({}, signal(), 'a'), /cancelled/);
});
test('partial and duplicate inventories never confirm totals; capacity and output bounds hold', async () => {
  let snapshot = data();
  const service = new Areas(async () => ({ key: 'x', backend: { async readAreas() { return snapshot; }, async checkAccess() {} } }));
  snapshot.areas.push(snapshot.areas[0]);
  const duplicate = await service.list({}, signal(), 'a'); assert.equal(duplicate.coverage, 'partial'); assert.equal(duplicate.totalAreas, null); assert.deepEqual(duplicate.warnings, ['duplicate_id']);
  snapshot = data(); snapshot.complete = false; snapshot.warnings = ['source_partial'];
  assert.equal((await service.list({}, signal(), 'a')).totalAreas, null);
  snapshot = data(); snapshot.areas = Array.from({ length: 200 }, (_, i) => ({ id: `${i}${'a'.repeat(900)}`, title: 'b'.repeat(240) }));
  for (let i = 0; i < 4; i++) { const page = await service.list({}, signal(), 'a'); assert.ok(page.nextCursor); assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 48000); }
  await assert.rejects(service.list({}, signal(), 'a'), /capacity/);
  service.stop();
});
test('CLI, RPC and tool share Area contracts, and before the import say why they wait', async t => {
  let blocked = true;
  const installation = new Installation({ rpc: ({ method }) => {
    if (blocked && method === 'gtdOwnershipScope') throw Object.assign(new Error('sentinel-token private@example.test'), { cause: 'sentinel-cause' });
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  for (const title of ['Work', 'Family']) installation.notes.set(`Areas/${title}.md`, '## TODO\n\n');
  const { harness } = installation.host;
  await installation.startImport();
  // GTD serves no Areas until it has imported them, and the tools say so.
  const waiting = await harness.behavior.callAgentTool('gtd_list_areas', {});
  assert.ok(typeof waiting !== 'string' && waiting.isError);
  assert.match(JSON.stringify(waiting), /import_waiting/);
  // The minute schedule tries again.
  blocked = false;
  await harness.behavior.runSchedule('production-action-delivery');
  await installation.imported();
  const cli = await harness.behavior.runCli(['areas', '--json']); assert.equal(cli.exitCode, 0);
  const listed = JSON.parse(cli.stdout!);
  assert.equal(listed.totalAreas, 2);
  for (const area of listed.areas) assert.match(area.id, /^area-[0-9a-f-]{36}$/);
  assert.deepEqual(listed.areas.map((area: { notePath: string }) => area.notePath), ['Areas/Family.md', 'Areas/Work.md']);
  assert.match((await harness.behavior.runCli(['areas'])).stdout!, /Family/);
  assert.equal((await harness.behavior.runCli(['areas', '--help'])).exitCode, 0);
  for (const args of [['areas', '--status', 'active'], ['areas', '--limit', '201'], ['areas', '--cursor', 'bad']]) assert.notEqual((await harness.behavior.runCli(args)).exitCode, 0);
  assert.deepEqual((await harness.behavior.callRpc('listAreas', {}) as { areas: unknown[] }).areas, listed.areas);
  const tool = await harness.behavior.callAgentTool('gtd_list_areas', {}); assert.ok(typeof tool !== 'string' && !tool.isError);
  assert.deepEqual(JSON.parse((tool.content[0] as { text: string }).text).areas, listed.areas);
  assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries) + JSON.stringify(waiting), /sentinel|example.test/);
  await assert.rejects(harness.behavior.setSettings({ areasFolder: '../Areas' }));
});
