// ACP fixture for the disposable BB review.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

let bridge;
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

async function setMode(device) {
  const child = spawn(bridge.command, bridge.args, {
    env: { ...process.env, ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (method, params, id) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  async function receive(id) {
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error('The synthetic MCP bridge did not reply');
      const response = JSON.parse(line.value);
      if (response.id !== id) continue;
      if (response.error || response.result.isError) throw new Error('The synthetic MCP call failed');
      return response.result;
    }
  }
  try {
    send('initialize', { protocolVersion: '2024-11-05', capabilities: {},
      clientInfo: { name: 'pa-mode-review', version: '1' } }, 1);
    await receive(1);
    send('notifications/initialized');
    send('tools/call', { name: 'pa_mode_list_devices', arguments: { diagnostics: true } }, 2);
    const listing = JSON.parse((await receive(2)).content[0].text);
    if (!listing.some(item => item.id === device && item.mode === 'builder' && Array.isArray(item.diagnostics?.failed))) throw new Error('Synthetic device missing');
    send('tools/call', { name: 'pa_mode_set_device_mode', arguments: { device, mode: 'simple' } }, 3);
    const change = JSON.parse((await receive(3)).content[0].text);
    if (change.status !== 'saved' || change.device.id !== device) throw new Error('Synthetic change failed');
  } finally {
    child.kill();
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  try {
    if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} };
    if (method === 'session/new') {
      bridge = params.mcpServers.find(server => server.name === 'bb-bridge');
      result = { sessionId: 'synthetic', models: {
        currentModelId: 'synthetic-model',
        availableModels: [{ modelId: 'synthetic-model', name: 'Synthetic model' }],
      } };
    }
    if (method === 'session/prompt') {
      const text = params.prompt.map(block => block.text ?? '').join('\n');
      const device = /PA_MODE_REVIEW_DEVICE=([0-9a-f-]{36})/.exec(text)?.[1];
      if (device) await setMode(device);
      result = { stopReason: 'end_turn' };
    }
    write({ id, result });
  } catch {
    write({ id, error: { code: -32603, message: 'Synthetic PA Mode review failed' } });
  }
}
