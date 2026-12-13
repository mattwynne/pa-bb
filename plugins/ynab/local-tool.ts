import { z } from 'zod';

const baseUrl = 'https://api.ynab.com/v1';
const detailLimit = 500;

export class Failure extends Error {
  readonly category: string;
  readonly status?: number;

  constructor(category: string, message: string, status?: number) {
    super(message);
    this.category = category;
    if (Number.isInteger(status) && status! >= 100 && status! <= 599) this.status = status;
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Method = 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';

function providerDetail(payload: unknown) {
  const error = typeof payload === 'object' && payload && 'error' in payload ? payload.error : undefined;
  const fields = typeof error === 'object' && error ? error as Record<string, unknown> : {};
  const text = typeof fields.detail === 'string' ? fields.detail : typeof fields.name === 'string' ? fields.name : '';
  return text.replace(/\s+/g, ' ').trim().slice(0, detailLimit);
}

export function createApi(token: string, signal: AbortSignal, fetchImpl: Fetch, readBack: string) {
  return async function request(method: Method, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const write = method !== 'GET';
    const unconfirmed = (status?: number) => new Failure('write_unconfirmed', `YNAB did not confirm the change. ${readBack}`, status);
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch {
      if (write) throw unconfirmed();
      throw new Failure('read_unreachable', 'BB could not reach YNAB. No change was made.');
    }
    let payload: unknown;
    try { payload = await response.json(); }
    catch { payload = undefined; }
    if (!response.ok) {
      const { status } = response;
      const detail = providerDetail(payload);
      const reason = detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
      if (write && status >= 500) {
        throw new Failure('write_unconfirmed', `YNAB returned an error (${reason}). The change may or may not have been applied. ${readBack}`, status);
      }
      throw new Failure('provider_rejected', `YNAB rejected the ${write ? 'change' : 'read'} (${reason}). No change was made.`, status);
    }
    const data = typeof payload === 'object' && payload && 'data' in payload ? payload.data : undefined;
    if (typeof data !== 'object' || !data) {
      if (write) throw unconfirmed(response.status);
      throw new Failure('unexpected_response', 'YNAB returned an unexpected response. No change was made.');
    }
    return data as Record<string, unknown>;
  };
}

export type Request = ReturnType<typeof createApi>;

export const segment = (value: string) => encodeURIComponent(value);

type Annotations = { destructiveHint: boolean; idempotentHint: boolean };
export type LocalTool = {
  name: string;
  title: string;
  description: string;
  stage: string;
  readBack: string;
  input: z.ZodObject;
  annotations: Annotations;
  execute(input: unknown, request: Request): Promise<unknown>;
};

export function define<S extends z.ZodObject>(tool: Omit<LocalTool, 'input' | 'execute'> & {
  input: S;
  execute(input: z.infer<S>, request: Request): Promise<unknown>;
}): LocalTool {
  return tool as LocalTool;
}

/** The catalog entry, in the same form as the community server's tools. */
export function descriptor(tool: LocalTool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.input, { io: 'input' }),
    annotations: { title: tool.title, readOnlyHint: false, ...tool.annotations, openWorldHint: true },
  };
}

/** Validates agent arguments. Null optional values count as omitted, as in the community server. */
export function parseInput(tool: LocalTool, args: Record<string, unknown>) {
  const present = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
  const parsed = tool.input.safeParse(present);
  if (!parsed.success) throw new Failure('invalid_arguments', `Invalid arguments. No change was made.\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
