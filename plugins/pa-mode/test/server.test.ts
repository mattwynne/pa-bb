import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono, type Handler } from 'hono';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import activate from '../server.ts';
import { reportLifetimeMs, sharedMode } from '../shared-mode.ts';

const windowId = '1'.repeat(32);
const otherWindow = '2'.repeat(32);
const diagnostics = { hidden: ['project', 'permission'], failed: [], surface: 'new_thread', visibility: 'visible' } as const;

async function host(data = new Map<string, unknown>()) {
  const logs: string[] = [];
  const routes = new Hono();
  const tools = new Map<string, (input: unknown) => Promise<{ content: [{ text: string }] }>>();
  let command!: Parameters<BbPluginApi['cli']['register']>[0];
  const failures = { read: false, write: false };
  await activate({
    settings: { define: () => ({ get: async () => ({ draftOnlyAgentEmail: false }), onChange: () => {} }) },
    rpc: { register: () => {} },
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
      delete: async (key: string) => { data.delete(key); },
    } },
  } as unknown as BbPluginApi);
  return {
    logs, failures, data,
    observe: (body: unknown, path = '/mode') => routes.request(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    cli: (...args: string[]) => command.run(args, { cwd: '/synthetic', signal: AbortSignal.timeout(1000) }),
    toolNames: [...tools.keys()],
    tool: async (tool: string, input: unknown) => {
      const result = await tools.get(`pa_mode_${tool}`)!(input);
      return JSON.parse(result.content[0].text);
    },
  };
}

test('retire old storage, default to Simple, and share mode across HTTP, CLI, agents and restart', async () => {
  const app = await host(new Map([['devices-v1', { rows: [{ mode: 'builder' }] }]]));
  assert.equal(app.data.has('devices-v1'), false);
  assert.deepEqual(app.toolNames, ['pa_mode_get', 'pa_mode_set', 'pa_agent_email_policy']);
  assert.deepEqual(JSON.parse((await app.cli('get')).stdout!), { mode: 'simple' });
  assert.equal((await app.observe({}, '/device')).status, 404);
  assert.equal((await app.cli('set', 'invalid')).exitCode, 2);
  const observe = async (windowId: string, mode?: string) => (await app.observe({ windowId, diagnostics, mode })).json();
  assert.deepEqual(await observe(windowId), { mode: 'simple' });
  assert.deepEqual(await observe(windowId, 'builder'), { mode: 'builder' });
  assert.deepEqual(await observe(otherWindow), { mode: 'builder' });
  assert.deepEqual(await app.tool('get', {}), { mode: 'builder' });
  assert.equal((await app.cli('set', 'simple')).exitCode, 0);
  assert.deepEqual(await observe(windowId), { mode: 'simple' });
  assert.deepEqual(await app.tool('set', { mode: 'builder' }), { mode: 'builder' });
  assert.deepEqual([...app.data], [['mode-v1', 'builder']]);
  const restarted = await host(app.data);
  assert.deepEqual(await restarted.tool('get', { diagnostics: true }), { mode: 'builder', diagnostics: {} });
});

test('read, write and corrupt mode failures produce bounded diagnostics', async () => {
  const app = await host();
  app.failures.write = true;
  await assert.rejects(app.tool('set', { mode: 'builder' }), /could not access the shared setting/i);
  app.failures.read = true;
  await assert.rejects(app.tool('get', {}), /could not access the shared setting/i);
  app.failures.read = false;
  app.data.set('mode-v1', { private: 'synthetic private content' });
  const input = { windowId, diagnostics };
  const unavailable = await app.observe(input);
  assert.equal(unavailable.status, 503);
  assert.equal((await app.observe(input)).status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'mode_unavailable' });
  assert.deepEqual(app.logs, [
    'PA Mode set_mode failed (storage_unavailable)',
    'PA Mode get_mode failed (storage_unavailable)',
    'PA Mode get_mode failed (invalid_mode)',
  ]);
});

test('reports are bounded, keyed by open windows, and available through CLI and agent', async () => {
  const app = await host();
  const read = async () => JSON.parse((await app.cli('get', '--diagnostics')).stdout!);
  const report = { ...diagnostics, failed: ['environment_picker_unrecognized'] };
  await app.observe({ windowId, diagnostics: report });
  await app.observe({ windowId, diagnostics: report });
  await app.observe({ windowId: otherWindow, diagnostics });
  const listed = await read();
  assert.deepEqual(listed, await app.tool('get', { diagnostics: true }));
  assert.deepEqual(Object.keys(listed.diagnostics), [windowId, otherWindow]);
  const { observedAt, ...observations } = listed.diagnostics[windowId];
  assert.ok(Number.isFinite(Date.parse(observedAt)));
  assert.deepEqual(observations, report);
  assert.deepEqual([...app.data], []);
  assert.deepEqual(app.logs, ['PA Mode inspect_controls failed (environment_picker_unrecognized)']);
  const secret = 'synthetic account content';
  assert.equal((await app.observe({ windowId, diagnostics: { ...report, page: secret } })).status, 400);
  assert.equal((await app.observe({ windowId, diagnostics: { ...report, failed: [secret] } })).status, 400);
  assert.ok(!JSON.stringify([await read(), app.logs]).includes(secret));
  assert.equal((await app.observe({ windowId, closed: true })).status, 204);
  assert.deepEqual(Object.keys((await read()).diagnostics), [otherWindow]);
});

test('inactive reports expire independently when a window cannot notify on close', () => {
  let time = 0;
  const state = sharedMode({ get: async () => undefined, set: async () => {}, delete: async () => {} },
    () => {}, () => {}, () => time);
  const report = { hidden: [], failed: [], surface: 'no_composer', visibility: 'hidden' } as const;
  state.observe(windowId, { ...report, hidden: [], failed: [] });
  time = reportLifetimeMs - 1;
  state.observe(otherWindow, { ...report, hidden: [], failed: [] });
  time += 1;
  assert.deepEqual(Object.keys(state.diagnostics()), [otherWindow]);
});
