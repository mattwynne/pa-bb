import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createFakePluginHost, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import { grainSettingsFile, groupSettingsFile } from '../grain-settings.ts';
import { registerPhotos } from '../dist/server.js';

const endpoint = 'https://photos.example.test/mcp';
const token = 'synthetic-private-grain-token';
const privateText = 'SYNTHETIC_PRIVATE_CONTENT';
const caller = { experimental_caller: { kind: 'client' } };

function mockGrain() {
  const calls = [];
  let mode = 'good';
  const fetcher = async (input, init) => {
    const request = JSON.parse(init.body ?? 'null');
    calls.push(request?.method);
    assert.equal(String(input), endpoint);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${token}`);
    if (mode === 'bad-auth') return new Response(`${privateText} ${token}`, { status: 401 });
    if (!request) return new Response(null, { status: 405 });
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result;
    if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Grain fixture', version: '1' } };
    else if (request.method === 'tools/list') result = !request.params?.cursor ? { tools: [tool('list_galleries')], nextCursor: 'next' } : { tools: [tool('get_photo')] };
    else if (request.method === 'tools/call') {
      assert.equal(request.params.name, 'get_photo');
      result = mode === 'tool-failure' ? { isError: true, content: [{ type: 'text', text: `${privateText} ${token}` }] }
        : mode === 'echo-token' ? { content: [{ type: 'text', text: token }] }
          : { content: [{ type: 'text', text: 'Fixture photo' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }] };
    } else assert.fail(`Unexpected request ${request.method}`);
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  };
  return { fetcher, calls, setMode(value) { mode = value; } };
}
function tool(name) { return { name, inputSchema: { type: 'object', properties: {} } }; }

async function withHost(run) {
  let available = false;
  const host = createFakePluginHost({ pluginId: 'photos', agentSkillIds: ['photos'], sdk: { plugins: {
    callRpc({ pluginId, method }) {
      assert.equal(pluginId, 'icloud');
      if (!available) throw new Error(privateText);
      if (method === 'photosStatus') return 'shared';
      assert.equal(method, 'photosBrowse');
      return { ok: false, error: 'Open the album again.' };
    },
  } } });
  const grain = mockGrain();
  const temp = await mkdtemp('/tmp/photos-settings-test-');
  const grainStorage = grainSettingsFile(join(temp, 'grain'));
  const groupStorage = groupSettingsFile(join(temp, 'grain'));
  await registerPhotos(host.bb, { grainStorage, groupStorage, grainFetch: grain.fetcher });
  try {
    const { behavior } = host.harness;
    const post = async (path, json) => (await behavior.fetchHttp("POST", `/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(json),
    })).json();
    const rpc = (name, input) => behavior.callRpc(name, input, caller);
    await run({ host, grain, grainStorage, groupStorage, temp, post, rpc, connect: () => { available = true; } });
  } finally { await host.harness.lifecycle.dispose(); await rm(temp, { recursive: true, force: true }); }
}

test('Photos delegates library access to iCloud and offers recovery if the capability is unavailable', async () => {
  await withHost(async ({ host, rpc, connect }) => {
    assert.deepEqual(await rpc('status', null), { apple: 'unavailable', grain: null, group: null, grainSignIn: { state: 'signed_out' } });
    const failure = await rpc('browse', { parent: null });
    assert.equal(failure.ok, false);
    assert.doesNotMatch(JSON.stringify([failure, host.harness.inspection.logEntries]), new RegExp(privateText));
    connect();
    assert.deepEqual(await rpc('status', null), { apple: 'shared', grain: null, group: null, grainSignIn: { state: 'signed_out' } });
    assert.equal((await rpc('browse', { parent: null })).error, 'Open the album again.');
    assert.equal(host.harness.inspection.registrations.httpRoutes.some(route => route.path.includes('apple')), false);
  });
});

test('both libraries share a saved filter, chronological pages, and date offsets across UI and agent reads', async () => {
  const libraries = [
    { id: 'PrimarySync', name: 'Personal Library', kind: 'personal' },
    { id: 'SharedSync-A', name: 'Shared Library', kind: 'shared' },
  ];
  const asset = (id, created) => ({ id, created, added: null, width: null, height: null, kind: 'photo',
    favorite: false, filename: null, duration: null, versions: {} });
  const january = '2026-01-01T00:00:00.000Z', february = '2026-02-01T00:00:00.000Z';
  const personal = [asset('z', february), asset('same', january), asset('a', january), asset('undated', null)];
  const shared = [asset('y', february), asset('same', january), asset('b', january)];
  let sharedAvailable = true;
  let sharedFailed = false;
  const host = createFakePluginHost({ pluginId: 'photos', sdk: { plugins: { callRpc({ method, input }) {
    if (method === 'photoLibraries') return { ok: true, libraries: sharedAvailable ? libraries : libraries.slice(0, 1) };
    assert.ok(libraries.some(library => library.id === input.library));
    const first = input.library === libraries[0].id;
    const source = first ? personal : shared;
    if (method === 'photoIndexStatus') return !first && sharedFailed
      ? { ok: false, error: privateText }
      : { ok: true, state: 'ready', indexed: source.length, total: source.length, updatedAt: february, error: null };
    const rows = input.order === 'newest' ? source : [...source].reverse();
    if (method === 'photoAssets') return { ok: true, total: rows.length, assets: rows.slice(input.offset, input.offset + input.limit) };
    if (method === 'photoMonths') return { ok: true, months: rows.flatMap((row, offset) => {
      const month = row.created?.slice(0, 7);
      if (!month || rows[offset - 1]?.created?.slice(0, 7) === month) return [];
      return [{ month, offset, count: rows.filter(item => item.created?.startsWith(month)).length }];
    }) };
    assert.fail(method);
  } } } });
  await registerPhotos(host.bb);
  const { behavior } = host.harness;
  const rpc = (method, input) => behavior.callRpc(method, input, caller);
  const tool = async (name, input) => JSON.parse((await behavior.callAgentTool(name, input)).content[0].text);
  const scope = { library: 'both', album: null, order: 'newest' };
  const pair = ({ id, sourceLibrary }) => [id, sourceLibrary === 'PrimarySync' ? 'personal' : 'shared'];
  try {
    assert.equal((await rpc('photoLibraries', null)).selected, 'PrimarySync');
    assert.equal((await tool('photos_journal_library', { library: 'both' })).ok, true);
    assert.equal((await rpc('photoLibraries', null)).selected, 'both');
    assert.equal((await rpc('photoIndexStatus', { library: 'both' })).indexed, 7);
    for (const [order, expected] of [
      ['newest', [['z', 'personal'], ['y', 'shared'], ['same', 'personal'], ['same', 'shared'], ['b', 'shared'], ['a', 'personal'], ['undated', 'personal']]],
      ['oldest', [['undated', 'personal'], ['a', 'personal'], ['b', 'shared'], ['same', 'personal'], ['same', 'shared'], ['y', 'shared'], ['z', 'personal']]],
    ]) {
      for (let offset = 0; offset <= expected.length; offset++) {
        const result = await rpc('photoAssets', { ...scope, order, offset, limit: 3 });
        assert.equal(result.total, 7);
        assert.deepEqual(result.assets.map(pair), expected.slice(offset, offset + 3));
      }
    }
    assert.deepEqual((await rpc('photoMonths', { ...scope, order: 'oldest' })).months,
      [{ month: '2026-01', offset: 1, count: 4 }, { month: '2026-02', offset: 5, count: 2 }]);
    const recent = await tool('photos_list_recent', { library: 'both', limit: 2 });
    assert.deepEqual(recent.assets.map(({ id, library }) => [id, library]), [['z', 'PrimarySync'], ['y', 'SharedSync-A']]);
    assert.equal(recent.incomplete, false);
    sharedFailed = true;
    const partial = await tool('photos_list_recent', { library: 'both', limit: 2 });
    assert.equal(partial.incomplete, true);
    assert.ok(partial.assets.every(row => row.library === 'PrimarySync'));
    assert.doesNotMatch(JSON.stringify([partial, host.harness.inspection.logEntries]), new RegExp(privateText));
    sharedAvailable = false;
    assert.equal((await tool('photos_journal_library', {})).selected, 'PrimarySync');
    assert.equal((await rpc('saveJournalLibrary', { library: 'both' })).ok, false);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test('Grain verifies before saving and exposes paginated tools with safe failure diagnostics', async () => {
  await withHost(async ({ host, grain, grainStorage, post, rpc }) => {
    const behavior = host.harness.behavior;
    const resolve = () => behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
    assert.deepEqual((await resolve()).tools.map(tool => tool.name).sort(), [
      'photos_gallery_locations', 'photos_grain_settings', 'photos_journal_library', 'photos_list_destinations', 'photos_list_recent', 'photos_review_gallery', 'photos_saved_from_apps', 'photos_saved_from_months', 'photos_share_gallery', 'photos_share_receipts', 'photos_view',
    ]);
    assert.equal((await post('grain-connect', { endpoint: 'http://photos.example.test/mcp', token })).ok, false);
    assert.equal(grain.calls.length, 0);
    assert.equal((await post('grain-connect', { endpoint, token })).status.grain, endpoint);
    assert.deepEqual(await grainStorage.get(), { endpoint, token });
    assert.equal((await resolve()).tools.length, 13);
    assert.deepEqual(await rpc('checkGrain', null), { ok: true });
    const list = await behavior.callAgentTool('grain_list_tools', {});
    assert.deepEqual(JSON.parse(list.content[0].text).map(item => item.name), ['list_galleries', 'get_photo']);
    const call = name => behavior.callAgentTool('grain_call_tool', { name });
    assert.equal((await call('get_photo')).content[1].type, 'image');
    assert.equal((await call('absent')).isError, true);
    assert.equal(grain.calls.filter(method => method === 'tools/call').length, 1);
    grain.setMode('echo-token');
    const echo = await call('get_photo');
    grain.setMode('tool-failure');
    const toolError = await call('get_photo');
    grain.setMode('bad-auth');
    const denied = await post('grain-connect', { endpoint, token });
    assert.equal(denied.ok, false);
    assert.equal((await rpc('status', null)).grain, endpoint);
    assert.equal(echo.isError, true);
    assert.equal(toolError.isError, true);
    const logs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(logs, /Grain tool_call grain_tool/);
    assert.match(logs, /Grain handshake grain_auth/);
    assert.doesNotMatch(logs + JSON.stringify([echo, toolError, denied]), new RegExp(`${token}|${privateText}`));
    assert.equal((await post('grain-disconnect', {})).status.grain, null);
    assert.deepEqual((await resolve()).tools.map(tool => tool.name).sort(), [
      'photos_gallery_locations', 'photos_grain_settings', 'photos_journal_library', 'photos_list_destinations', 'photos_list_recent', 'photos_review_gallery', 'photos_saved_from_apps', 'photos_saved_from_months', 'photos_share_gallery', 'photos_share_receipts', 'photos_view',
    ]);
  });
});

test('Journal sharing group is validated, stored privately and cleared', async () => {
  await withHost(async ({ host, groupStorage, temp, post, rpc }) => {
    const group = { handle: 'family.example.test', did: 'did:plc:abcdefghijklmnopqrstuvwx' };
    for (const bad of [{ handle: 'not a handle', did: null }, { handle: 'family.example.test', did: 'did:plc:short' },
      { handle: 'family.example.test' }, { ...group, extra: privateText }]) {
      const reply = await post('group-save', bad);
      assert.equal(reply.ok, false);
      assert.doesNotMatch(JSON.stringify(reply), new RegExp(privateText));
    }
    assert.equal(await groupStorage.get(), null);
    assert.deepEqual((await post('group-save', { handle: ' Family.Example.Test ', did: null })).status.group, { handle: 'family.example.test', did: null });
    assert.deepEqual((await post('group-save', group)).status.group, group);
    assert.deepEqual((await rpc('status', null)).group, group);
    const info = await stat(join(temp, 'grain', 'group.json'));
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal((await post('group-clear', {})).status.group, null);
    assert.equal(await groupStorage.get(), null);
    assert.equal(host.harness.inspection.logEntries.length, 0);
  });
});

test('Journal keeps gallery text within Grain limits', async () => {
  const { clampBytes, byteLength, TITLE_LIMIT } = await import('../share.ts');
  assert.equal(byteLength(clampBytes('é'.repeat(80), TITLE_LIMIT)), 100);
  assert.equal(clampBytes('🌲'.repeat(30), TITLE_LIMIT), '🌲'.repeat(25));
  assert.equal(clampBytes('Short', TITLE_LIMIT), 'Short');
});
