// A disposable Codex app server. Record only the execution choice.
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const model = 'gpt-6.2-sol';
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.176.0');
} else {
  const send = result => process.stdout.write(JSON.stringify(result) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    let result = {};
    if (method === 'model/list') result = { data: [{
      id: model, model, displayName: 'GPT-6.2-Sol', description: 'Synthetic Codex model', isDefault: true,
      defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
    }] };
    if (method === 'config/read') result = { config: { model } };
    if (method === 'skills/list') result = { data: [] };
    if (method === 'account/read') result = { account: null, requiresOpenaiAuth: false };
    if (method === 'thread/start') {
      appendFileSync(process.argv[2], JSON.stringify({ model: params.model }) + '\n');
      result = { thread: { id: randomUUID() } };
    }
    send({ id, result });
    if (method === 'turn/start') {
      const threadId = params.threadId;
      const turn = { id: randomUUID(), status: 'inProgress' };
      send({ method: 'turn/started', params: { threadId, turn } });
      send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    }
  }
}
