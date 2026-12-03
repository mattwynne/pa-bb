import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnostic, message } from '../diagnostic.mjs';
import { createMcpAdapter } from '../adapters/mcp.mjs';
import { MemoryMcp } from '../testing/memory-mcp.mjs';
import { tools, richResult, googleRpc } from './support/mcp-fixture.mjs';

// Same observable port contract, exercised with the in-memory double and real SDK/HTTP adapter.
for (const kind of ['memory', 'adapter']) {
  function setup(handler = () => richResult) {
    if (kind === 'memory') return { port: new MemoryMcp({ tools, handler }), requests: [] };
    const http = googleRpc({ handler });
    return { port: createMcpAdapter({ endpoint: async () => new URL('http://127.0.0.1:8765/mcp'), fetchImpl: http.fetch }), requests: http.requests };
  }
  test(`${kind}: discovers provider schemas without rewriting them`, async () => {
    const { port } = setup();
    try { assert.deepEqual(await port.listTools('synthetic-token'), tools); }
    finally { await port.close(); }
  });
  test(`${kind}: passes exact tool arguments and rich result; no approval protocol`, async () => {
    const observed = [], { port } = setup((call, token) => { observed.push({ call, token }); return richResult; });
    const call = { name: 'send_gmail_message', arguments: { to: 'recipient@example.test', body: 'Hello 😀' } };
    try {
      assert.deepEqual(await port.callTool('synthetic-token', call), richResult);
      assert.deepEqual(observed, [{ call, token: 'Bearer synthetic-token' }]);
    } finally { await port.close(); }
  });
  test(`${kind}: preserves an upstream error result instead of claiming success`, async () => {
    const errorResult = { content: [{ type: 'text', text: 'Invalid document' }], isError: true };
    const { port } = setup(() => errorResult);
    try { assert.deepEqual(await port.callTool('synthetic-token', { name: 'modify_doc_text', arguments: {} }), errorResult); }
    finally { await port.close(); }
  });
  test(`${kind}: propagates transport failure without replaying a write`, async () => {
    let calls = 0;
    const { port } = setup(() => { calls++; throw new Error('PRIVATE_PROVIDER_SENTINEL'); });
    try {
      await assert.rejects(port.callTool('synthetic-token', { name: 'send_gmail_message', arguments: {} }));
      assert.equal(calls, 1);
    } finally { await port.close(); }
  });
  test(`${kind}: already cancelled calls never reach the provider`, async () => {
    let calls = 0;
    const { port } = setup(() => { calls++; return richResult; });
    try {
      const signal = AbortSignal.abort();
      await assert.rejects(port.callTool('synthetic-token', { name: 'modify_doc_text', arguments: {} }, { signal }));
      assert.equal(calls, 0);
    } finally { await port.close(); }
  });
}

test('real adapter uses selected bearer token only on the fixed MCP endpoint', async () => {
  const http = googleRpc();
  const port = createMcpAdapter({ endpoint: async () => new URL('http://127.0.0.1:8765/mcp'), fetchImpl: http.fetch });
  try {
    await port.listTools('private-selected-account-token');
    assert.ok(http.requests.length >= 3);
    assert.ok(http.requests.every(r => r.url === 'http://127.0.0.1:8765/mcp' && r.token === 'Bearer private-selected-account-token'));
    assert.equal(http.requests.filter(r => r.body.method === 'tools/list').length, 2, 'catalogue paging exercised through the SDK');
  } finally { await port.close(); }
});

for (const [method, boundary] of [['initialize', 'mcp_connect'], ['tools/call', 'mcp_tool']]) {
  test(`real adapter reports an HTTP auth failure during ${method} without provider content`, async () => {
    const http = googleRpc();
    const port = createMcpAdapter({
      endpoint: async () => new URL('http://127.0.0.1:8765/mcp'),
      fetchImpl: async (url, init) => {
        if (init?.body && JSON.parse(init.body).method === method) {
          return new Response('PRIVATE_PROVIDER_SENTINEL', { status: 401 });
        }
        return http.fetch(url, init);
      },
    });
    try {
      const call = { name: 'get_events', arguments: { query: 'PRIVATE_QUERY' } };
      await assert.rejects(port.callTool('PRIVATE_TOKEN', call), error => {
        assert.equal(diagnostic(error), `authorization boundary=${boundary} http_status=401`);
        assert.doesNotMatch(JSON.stringify(error) + error.message, /PRIVATE_/);
        return true;
      });
    } finally { await port.close(); }
  });
}


test('a background GET authorization failure cannot classify a foreground write failure', async () => {
  const logs = [];
  const background = Promise.withResolvers();
  let toolCalls = 0;
  const http = googleRpc({ handler: async () => {
    toolCalls++;
    await background.promise;
    throw new Error('PRIVATE_WRITE_RESPONSE_FAILURE');
  } });
  const port = createMcpAdapter({
    endpoint: async () => new URL('http://127.0.0.1:8765/mcp'),
    diagnose(stage, error) { logs.push([stage, diagnostic(error)]); background.resolve(); },
    fetchImpl: async (url, init) => {
      if (init.method === 'GET') return new Response('PRIVATE_BACKGROUND', { status: 401 });
      return http.fetch(url, init);
    },
  });
  try {
    await assert.rejects(
      port.callTool('synthetic-token', { name: 'modify_doc_text', arguments: {} }),
      error => {
        assert.equal(diagnostic(error), 'unavailable boundary=mcp_tool');
        assert.match(message(error), /Check .* state before retrying a write/);
        return true;
      },
    );
    assert.equal(toolCalls, 1);
    assert.deepEqual(logs, [['mcp_background', 'authorization boundary=mcp_background http_status=401']]);
  } finally { await port.close(); }
});

test('foreground HTTP 503 reports temporary unavailability without replaying the call', async () => {
  let toolPosts = 0;
  const http = googleRpc();
  const port = createMcpAdapter({
    endpoint: async () => new URL('http://127.0.0.1:8765/mcp'),
    fetchImpl: async (url, init) => {
      if (init.body && JSON.parse(init.body).method === 'tools/call') {
        toolPosts++;
        return Response.json({ error: 'token_validation_overloaded' }, { status: 503 });
      }
      return http.fetch(url, init);
    },
  });
  try {
    await assert.rejects(
      port.callTool('synthetic-token', { name: 'get_events', arguments: {} }),
      error => {
        assert.equal(diagnostic(error), 'mcp_unavailable boundary=mcp_tool http_status=503');
        assert.match(message(error), /temporarily unavailable/);
        return true;
      },
    );
    assert.equal(toolPosts, 1);
  } finally { await port.close(); }
});

test('Workspace calls share a FIFO limit across accounts and queued cancellation never dispatches', { timeout: 3000 }, async () => {
  const reachedLimit = Promise.withResolvers();
  const release = Promise.withResolvers();
  const observed = [];
  let active = 0, peak = 0;
  const http = googleRpc({ handler: async (call, token) => {
    observed.push([call.arguments.label, token]);
    active++;
    peak = Math.max(peak, active);
    if (active === 3) reachedLimit.resolve();
    try { await release.promise; return richResult; }
    finally { active--; }
  } });
  const port = createMcpAdapter({ endpoint: async () => new URL('http://127.0.0.1:8765/mcp'), fetchImpl: http.fetch });
  const submit = (label, signal) => port.callTool(label % 2 ? 'synthetic-a' : 'synthetic-b',
    { name: 'get_events', arguments: { label } }, { signal });
  const controller = new AbortController();
  const calls = [submit(1), submit(2), submit(3), submit(4, controller.signal), submit(5)];
  try {
    await reachedLimit.promise;
    assert.equal(http.requests.filter(({ body }) => body.method === 'initialize').length, 3);
    const cancelled = assert.rejects(calls[3], { name: 'AbortError' });
    controller.abort();
    await cancelled;
    release.resolve();
    await Promise.all(calls.filter((_, i) => i !== 3));
    assert.equal(peak, 3);
    assert.deepEqual(observed, [
      [1, 'Bearer synthetic-a'], [2, 'Bearer synthetic-b'], [3, 'Bearer synthetic-a'], [5, 'Bearer synthetic-a'],
    ]);
  } finally {
    release.resolve();
    await port.close();
    await Promise.allSettled(calls);
  }
});

test('a full Workspace queue rejects before connection and shutdown clears its waiters', { timeout: 3000 }, async () => {
  const releaseEndpoint = Promise.withResolvers();
  let connections = 0;
  const port = createMcpAdapter({ endpoint: () => { connections++; return releaseEndpoint.promise; } });
  const submit = () => port.callTool('synthetic-token', { name: 'get_events', arguments: {} });
  const pending = Promise.allSettled(Array.from({ length: 27 }, submit));
  try {
    await assert.rejects(submit(), error => {
      assert.equal(diagnostic(error), 'mcp_busy');
      assert.match(message(error), /request queue is full/);
      return true;
    });
    assert.equal(connections, 3);
    await port.close();
    releaseEndpoint.resolve(new URL('http://127.0.0.1:8765/mcp'));
    assert.ok((await pending).every(result => result.status === 'rejected' && result.reason.name === 'AbortError'));
    assert.equal(connections, 3);
  } finally {
    releaseEndpoint.resolve(new URL('http://127.0.0.1:8765/mcp'));
    await port.close();
    await pending;
  }
});
