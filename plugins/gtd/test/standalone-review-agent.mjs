// Local ACP fixture. Executes the explicit synthetic commands through BB's MCP bridge.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let bridge;
async function invoke(name, args) {
  const child = spawn(bridge.command, bridge.args, {
    env: { ...process.env, ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const call = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const receive = async id => {
    for (;;) {
      const next = await lines.next();
      if (next.done) throw new Error('MCP bridge returned no result');
      const message = JSON.parse(next.value);
      if (message.id !== id) continue;
      if (message.error) throw new Error(message.error.message);
      return message.result;
    }
  };
  try {
    call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'standalone-rehearsal', version: '1' } }, 1);
    await receive(1);
    call('notifications/initialized');
    call('tools/call', { name, arguments: args }, 2);
    const result = await receive(2);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  } finally { child.kill(); }
}
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line);
  if (id === undefined) continue;
  try {
    let result = {};
    if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} };
    if (method === 'session/new') {
      bridge = params.mcpServers.find(server => server.name === 'bb-bridge');
      result = { sessionId: randomUUID() };
    }
    if (method === 'session/prompt') {
      const prompt = params.prompt.map(block => block.text ?? '').join('\n');
      const request = /Run generated standalone rehearsal (\S+)/.exec(prompt);
      if (request) {
        const { name, args, file } = JSON.parse(Buffer.from(request[1], 'base64url').toString());
        try { await writeFile(file, JSON.stringify({ result: await invoke(name, args) })); }
        catch (error) { await writeFile(file, JSON.stringify({ error: String(error) })); }
      }
      send({ method: 'session/update', params: { sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Generated rehearsal step finished.' } } } });
      result = { stopReason: 'end_turn' };
    }
    send({ id, result });
  } catch (error) { send({ id, error: { code: -32603, message: String(error) } }); }
}
