import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { category, fail, failureAt } from '../diagnostic.mjs';

// Each client may validate a background request alongside a POST. Leave room
// in the server's eight-worker pool for validation that outlasts cancellation.
const MAX_ACTIVE_CALLS = 3;
const MAX_WAITING_CALLS = 24;

// Implements the core's MCP port. SDK/HTTP details stay outside the application.
export function createMcpAdapter({ endpoint, fetchImpl = fetch, closeRuntime = async () => {},
  diagnose = /** @type {(stage: string, error: unknown) => void} */ (() => {}) }) {
  const clients = new Set();
  const shutdown = new AbortController();
  const waiting = [];
  let active = 0;

  async function using(token, options, action) {
    const signal = options.signal ? AbortSignal.any([options.signal, shutdown.signal]) : shutdown.signal;
    signal.throwIfAborted();
    if (active === MAX_ACTIVE_CALLS) {
      if (waiting.length >= MAX_WAITING_CALLS) fail('mcp_busy');
      await new Promise((resolve, reject) => {
        const resume = () => {
          signal.removeEventListener('abort', cancel);
          resolve(undefined);
        };
        const cancel = () => {
          waiting.splice(waiting.indexOf(resume), 1);
          reject(signal.reason);
        };
        waiting.push(resume);
        signal.addEventListener('abort', cancel, { once: true });
      });
    } else {
      active++;
    }
    try {
      signal.throwIfAborted();
      return await request(token, signal, action);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function request(token, signal, action) {
    let url;
    try { url = await endpoint(); }
    catch (error) { throw failureAt('workspace_runtime', error); }
    signal.throwIfAborted();
    let boundary = 'mcp_connect', postStatus;
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${token}` } }, onInsufficientScope: 'throw',
      async fetch(input, init) {
        const requestBoundary = boundary;
        const method = init?.method;
        if (method === 'POST') postStatus = undefined;
        const response = await fetchImpl(input, { ...init, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(60_000), signal, ...[init?.signal].filter(Boolean)]) });
        if (method === 'POST' && requestBoundary === boundary && response.status >= 400)
          postStatus = response.status;
        if (method === 'GET' && [401, 403, 503].includes(response.status))
          diagnose('mcp_background', failureAt('mcp_background', { status: response.status }));
        return response;
      },
    });
    const client = new Client({ name: 'bb-google-workspace', version: '0.1.0' });
    clients.add(client);
    try {
      await client.connect(transport, { timeout: 15_000, signal });
      boundary = 'mcp_tool';
      postStatus = undefined;
      return await action(client, signal);
    } catch (error) {
      const status = postStatus ?? error?.status;
      const failure = category(error) === 'unavailable' && postStatus ? { status } : error;
      throw failureAt(boundary, failure, { status });
    } finally { clients.delete(client); await client.close().catch(() => {}); }
  }
  return {
    listTools(token, options = {}) {
      return using(token, options, async (client, signal) => {
        const tools = []; let cursor;
        for (let page = 0; page < 8; page++) {
          const result = await client.request({ method: 'tools/list', ...(cursor ? { params: { cursor } } : {}) }, { signal });
          tools.push(...result.tools);
          if (tools.length > 256 || JSON.stringify(tools).length > 4 * 1024 * 1024) throw new Error('MCP catalogue too large');
          if (!result.nextCursor) return tools;
          if (result.nextCursor === cursor) throw new Error('Repeated MCP catalogue cursor');
          cursor = result.nextCursor;
        }
        throw new Error('MCP catalogue paging limit');
      });
    },
    callTool(token, call, options = {}) {
      // One execution, no retry policy. A failed write may already have happened.
      return using(token, options, (client, signal) => client.callTool(call, { signal, timeout: 60_000 }));
    },
    async close() {
      shutdown.abort();
      await Promise.all([...clients].map(client => client.close().catch(() => {})));
      await closeRuntime();
    },
  };
}
