import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { category, failureAt } from '../diagnostic.mjs';

// Implements the core's MCP port. SDK/HTTP details stay outside the application.
export function createMcpAdapter({ endpoint, fetchImpl = fetch, closeRuntime = async () => {},
  diagnose = /** @type {(stage: string, error: unknown) => void} */ (() => {}) }) {
  const clients = new Set();
  let closed = false;
  async function using(token, options, action) {
    options.signal?.throwIfAborted();
    if (closed) throw new Error('MCP connection closed');
    let url;
    try { url = await endpoint(); }
    catch (error) { throw failureAt('workspace_runtime', error); }
    options.signal?.throwIfAborted();
    let boundary = 'mcp_connect', postStatus;
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${token}` } }, onInsufficientScope: 'throw',
      async fetch(input, init) {
        const requestBoundary = boundary;
        const method = init?.method;
        if (method === 'POST') postStatus = undefined;
        const response = await fetchImpl(input, { ...init, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(60_000), ...[init?.signal, options.signal].filter(Boolean)]) });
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
      await client.connect(transport, { timeout: 15_000, signal: options.signal });
      boundary = 'mcp_tool';
      postStatus = undefined;
      return await action(client);
    } catch (error) {
      const status = postStatus ?? error?.status;
      const failure = category(error) === 'unavailable' && postStatus ? { status } : error;
      throw failureAt(boundary, failure, { status });
    } finally { clients.delete(client); await client.close().catch(() => {}); }
  }
  return {
    listTools(token, options = {}) {
      return using(token, options, async client => {
        const tools = []; let cursor;
        for (let page = 0; page < 8; page++) {
          const result = await client.request({ method: 'tools/list', ...(cursor ? { params: { cursor } } : {}) }, { signal: options.signal });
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
      return using(token, options, client => client.callTool(call, { signal: options.signal, timeout: 60_000 }));
    },
    async close() {
      closed = true;
      await Promise.all([...clients].map(client => client.close().catch(() => {})));
      await closeRuntime();
    },
  };
}
