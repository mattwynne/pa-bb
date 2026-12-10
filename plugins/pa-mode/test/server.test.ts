import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono, type Handler } from 'hono';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import activate from '../server.ts';

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const name = 'Mac · Chrome';

function host() {
  const data = new Map();
  const logs: string[] = [];
  const routes = new Hono();
  const tools = new Map<string, (input: unknown) => Promise<{ content: [{ text: string }]; isError?: boolean }>>();
  let command!: Parameters<BbPluginApi['cli']['register']>[0];
  const failures = { read: false, write: false };
  activate({
    cli: { register: (registration: typeof command) => { command = registration; } },
    agents: {
      registerTool: (tool: { name: string; execute: typeof tools extends Map<string, infer T> ? T : never }) =>
        tools.set(tool.name, tool.execute),
      configure: () => {},
    },
    http: { route: (method: string, path: string, handler: Handler, options: { auth: string }) => {
      assert.equal(method, 'POST');
      assert.equal(options.auth, 'local');
      routes.post(path, handler);
    } },
    log: { warn: (line: string) => logs.push(line) },
    storage: { kv: {
      get: async (key: string) => {
        if (failures.read) throw Error('synthetic secret from read');
        return structuredClone(data.get(key));
      },
      set: async (key: string, value: unknown) => {
        if (failures.write) throw Error('synthetic secret from write');
        data.set(key, structuredClone(value));
      },
    } },
  } as unknown as BbPluginApi);
  return {
    logs, failures, data,
    observe: (body: unknown) => routes.request('/device', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    cli: (...args: string[]) => command.run(args, { cwd: '/synthetic', signal: AbortSignal.timeout(1000) }),
    tool: async (tool: string, input: unknown) => {
      const result = await tools.get(`pa_mode_${tool}`)!(input);
      return { error: result.isError ?? false, value: JSON.parse(result.content[0].text) };
    },
  };
}

test('window check-in, CLI and agent share a durable registry and explicit device targeting', async () => {
  const app = host();
  assert.deepEqual(JSON.parse((await app.cli('list-devices')).stdout!), []);
  const observation = { id, name, mode: 'simple' };
  assert.deepEqual(await (await app.observe(observation)).json(), { mode: 'simple' });
  const listed = JSON.parse((await app.cli('list-devices')).stdout!);
  assert.equal(listed[0].name, name);
  assert.equal(listed[0].mode, 'simple');
  assert.ok(Number.isFinite(Date.parse(listed[0].lastSeen)));
  assert.deepEqual((await app.tool('list_devices', {})).value, listed);
  assert.equal((await app.cli('set-mode', name, 'builder')).exitCode, 0);
  assert.deepEqual(await (await app.observe(observation)).json(), { mode: 'builder' });
  const updated = await app.tool('set_device_mode', { device: id, mode: 'simple' });
  assert.equal(updated.value.device.mode, 'simple');
  assert.deepEqual(await (await app.observe({ ...observation, mode: 'builder' })).json(), { mode: 'simple' });
  assert.deepEqual(await (await app.observe({ ...observation, mode: 'builder', set: true })).json(), { mode: 'builder' });
  await app.observe({ ...observation, id: other });
  assert.equal((await app.cli('set-mode', name, 'simple')).exitCode, 2);
  assert.equal((await app.tool('set_device_mode', { device: 'Unknown', mode: 'simple' })).value.status, 'unknown_device');
  assert.equal((await app.cli('set-mode', id, 'invalid')).exitCode, 2);
  assert.equal((await app.observe({ ...observation, name: '<bad>' })).status, 400);
});

test('simultaneous registrations retain both devices', async () => {
  const app = host();
  await Promise.all([id, other].map(id => app.observe({ id, name, mode: 'simple' })));
  assert.equal((await app.tool('list_devices', {})).value.length, 2);
});

test('read, write and corrupt data failures return a safe diagnostic', async () => {
  const app = host();
  await app.observe({ id, name, mode: 'simple' });
  app.failures.write = true;
  await assert.rejects(app.tool('set_device_mode', { device: id, mode: 'builder' }), /could not access the device registry/i);
  app.failures.read = true;
  await assert.rejects(app.tool('list_devices', {}), /could not access the device registry/i);
  app.failures.read = false;
  app.data.set('devices-v1', { private: 'synthetic private content' });
  const unavailable = await app.observe({ id, name, mode: 'simple' });
  assert.equal(unavailable.status, 503);
  assert.equal((await app.observe({ id, name, mode: 'simple' })).status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'registry_unavailable' });
  assert.deepEqual(app.logs, [
    'PA Mode set_mode failed (storage_unavailable)',
    'PA Mode list_devices failed (storage_unavailable)',
    'PA Mode observe_device failed (invalid_registry)',
  ]);
});

test('CLI and agent show the same bounded and read-only control report', async () => {
  const app = host();
  const input = { id, name, mode: 'simple' };
  await app.observe(input);
  const read = async () => JSON.parse((await app.cli('list-devices', '--diagnostics')).stdout!);
  assert.equal((await read())[0].diagnostics, null);

  const diagnostics = { hidden: ['project', 'branch'], failed: ['environment_picker_unrecognized'] };
  assert.equal((await app.observe({ ...input, diagnostics })).status, 200);
  const stored = structuredClone(app.data);
  const rows = await read();
  assert.deepEqual(rows, (await app.tool('list_devices', { diagnostics: true })).value);
  assert.deepEqual(app.data, stored);
  assert.equal(JSON.parse((await app.cli('list-devices')).stdout!)[0].diagnostics, undefined);
  const { observedAt, ...report } = rows[0].diagnostics;
  assert.ok(Date.parse(observedAt) >= Date.parse(rows[0].lastSeen));
  assert.deepEqual(report, { ...diagnostics, mode: 'simple' });
  await app.observe({ ...input, diagnostics });
  assert.deepEqual(app.logs, ['PA Mode inspect_controls failed (environment_picker_unrecognized)']);

  const secret = 'synthetic account content';
  assert.equal((await app.observe({ ...input, diagnostics: { ...diagnostics, page: secret } })).status, 400);
  assert.equal((await app.observe({ ...input, diagnostics: { ...diagnostics, failed: [secret] } })).status, 400);
  assert.ok(!JSON.stringify([await read(), app.logs, [...app.data]]).includes(secret));
});

test('forget removes the exact device and its report, including after restart and check-in', async () => {
  const app = host();
  const simple = { name, mode: 'simple', diagnostics: { hidden: ['permission'], failed: [], surface: 'existing_thread', visibility: 'visible' } };
  await app.observe({ id, ...simple });
  await app.observe({ id: other, ...simple });
  assert.equal((await app.cli('forget-device', name)).exitCode, 2);
  assert.equal((await app.cli('forget-device', id)).exitCode, 0);
  assert.equal((await app.observe({ id, ...simple })).status, 410);
  assert.equal((await app.tool('set_device_mode', { device: id, mode: 'builder' })).value.status, 'unknown_device');
  const report = (await app.tool('list_devices', { diagnostics: true })).value;
  assert.deepEqual(report.map((device: { id: string }) => device.id), [other]);
  assert.deepEqual(report[0].diagnostics.surface, 'existing_thread');
  assert.equal((await app.tool('forget_device', { device: other })).value.status, 'forgotten');
  assert.deepEqual((await app.tool('list_devices', { diagnostics: true })).value, []);
  const restarted = host();
  for (const [key, val] of app.data) restarted.data.set(key, val);
  assert.equal((await restarted.observe({ id, ...simple })).status, 410);
});
