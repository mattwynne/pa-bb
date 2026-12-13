import assert from 'node:assert/strict';
import { createConnection } from '../connection.ts';
import type { Fetch } from '../local-tool.ts';

// Synthetic plan data only. The HTTP layer is mocked; nothing reaches YNAB.
export const token = 'synthetic-token-and-private-account-data';

type Reply = { status?: number; body?: unknown } | Error;
type Sent = { method: string; path: string; body?: unknown; authorization?: string };

/** A mocked YNAB REST API. Unrouted requests fail the test. */
export function api(routes: Record<string, Reply | ((body: unknown) => Reply)>) {
  const sent: Sent[] = [];
  const fetch: Fetch = async (url, init) => {
    const { pathname } = new URL(url);
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    sent.push({ method, path: pathname, body, authorization: new Headers(init.headers).get('authorization') ?? undefined });
    const route = routes[`${method} ${pathname}`];
    assert.ok(route, `unexpected request ${method} ${pathname}`);
    const reply = typeof route === 'function' ? route(body) : route;
    if (reply instanceof Error) throw reply;
    return new Response(reply.body === undefined ? 'not json' : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  return { fetch, sent, writes: () => sent.filter(request => request.method !== 'GET') };
}

export function connect(fetch: Fetch, allowWrites = true) {
  const logs: string[] = [];
  const connection = createConnection({ token, allowWrites }, entry => logs.push(entry), () => {
    throw new Error('The community server is not used by local REST tools.');
  }, { fetch });
  return { connection, logs };
}

export function result(output: string) {
  const parsed = JSON.parse(output) as { content: { text: string }[] };
  return JSON.parse(parsed.content[0]!.text);
}
