import { z } from 'zod';
import { resolveName } from 'ynab-mcp-server/dist/tools/match.js';
import { toDollars, toMilliunits } from 'ynab-mcp-server/dist/tools/money.js';

// Scheduled-transaction writes that the pinned community server does not provide.
// They call YNAB's REST API directly, with the same token and the same write switch.

const baseUrl = 'https://api.ynab.com/v1';
const detailLimit = 500;
const defaultDecimalDigits = 2;
export const readBack = 'Read the schedule back with ynab_list_scheduled_transactions before retrying.';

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
type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';

function providerDetail(payload: unknown) {
  const error = typeof payload === 'object' && payload && 'error' in payload ? payload.error : undefined;
  const fields = typeof error === 'object' && error ? error as Record<string, unknown> : {};
  const text = typeof fields.detail === 'string' ? fields.detail : typeof fields.name === 'string' ? fields.name : '';
  return text.replace(/\s+/g, ' ').trim().slice(0, detailLimit);
}

export function createApi(token: string, signal: AbortSignal, fetchImpl: Fetch) {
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

type Request = ReturnType<typeof createApi>;

type Schedule = {
  id: string;
  date_first: string;
  date_next: string;
  frequency: string;
  amount: number;
  memo?: string | null;
  flag_color?: string | null;
  account_id: string;
  account_name?: string;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  transfer_account_id?: string | null;
  deleted?: boolean;
  subtransactions?: { deleted?: boolean }[];
};

function schedule(data: Record<string, unknown>, write: boolean): Schedule {
  const value = data.scheduled_transaction as Partial<Schedule> | undefined;
  if (value && typeof value.id === 'string' && typeof value.account_id === 'string' && typeof value.amount === 'number') {
    return value as Schedule;
  }
  if (write) throw new Failure('write_unconfirmed', `YNAB did not confirm the change. ${readBack}`);
  throw new Failure('unexpected_response', 'YNAB returned an unexpected scheduled transaction. No change was made.');
}

/** The same fields ynab_list_scheduled_transactions returns. */
function shape(value: Schedule, decimalDigits: number) {
  return {
    id: value.id,
    date_first: value.date_first,
    date_next: value.date_next,
    frequency: value.frequency,
    amount: toDollars(value.amount, decimalDigits),
    memo: value.memo,
    flag_color: value.flag_color,
    account_id: value.account_id,
    account_name: value.account_name,
    payee_id: value.payee_id,
    payee_name: value.payee_name,
    category_id: value.category_id,
    category_name: value.category_name,
    transfer_account_id: value.transfer_account_id,
  };
}

const segment = (value: string) => encodeURIComponent(value);

async function decimalDigits(request: Request, planId: string) {
  try {
    const data = await request('GET', `/plans/${segment(planId)}/settings`);
    const digits = (data.settings as { currency_format?: { decimal_digits?: unknown } } | undefined)?.currency_format?.decimal_digits;
    return typeof digits === 'number' && Number.isFinite(digits) ? digits : defaultDecimalDigits;
  } catch {
    return defaultDecimalDigits;
  }
}

type Category = { id: string; name: string; hidden?: boolean; deleted?: boolean };
type CategoryGroup = { hidden?: boolean; deleted?: boolean; categories?: Category[] };

/** Matches a category name the same way the community create and split tools do. */
async function resolveCategory(request: Request, planId: string, input: { categoryId?: string; categoryName?: string }) {
  if (input.categoryId) return { id: input.categoryId };
  if (!input.categoryName) return undefined;
  const data = await request('GET', `/plans/${segment(planId)}/categories`);
  if (!Array.isArray(data.category_groups)) throw new Failure('unexpected_response', 'YNAB returned an unexpected category list. No change was made.');
  const categories = (data.category_groups as CategoryGroup[])
    .filter(group => !group.deleted && !group.hidden)
    .flatMap(group => group.categories ?? [])
    .filter(category => !category.deleted && !category.hidden);
  try {
    const match = resolveName(input.categoryName, categories, 'category');
    return { id: match.id, matchedName: match.name };
  } catch (error) {
    throw new Failure('category_unmatched', `${error instanceof Error ? error.message : 'No matching category.'} No change was made.`);
  }
}

function planOf(input: { planId?: string; budgetId?: string }) {
  const planId = input.planId || input.budgetId;
  if (!planId) throw new Failure('invalid_arguments', 'Give planId. Use ynab_list_plans to find it.');
  return planId;
}

function exclusive(input: Record<string, unknown>, a: string, b: string) {
  if (input[a] !== undefined && input[b] !== undefined) throw new Failure('invalid_arguments', `Give ${a} or ${b}, not both.`);
}

const frequencies = [
  'never', 'daily', 'weekly', 'everyOtherWeek', 'twiceAMonth', 'every4Weeks', 'monthly',
  'everyOtherMonth', 'every3Months', 'every4Months', 'twiceAYear', 'yearly', 'everyOtherYear',
] as const;
const id = z.string().trim().min(1);
const plan = {
  planId: id.optional().describe('The plan ID from ynab_list_plans. Required unless budgetId is given.'),
  budgetId: id.optional().describe('Deprecated alias of planId (still accepted).'),
};
const scheduledTransactionId = id.describe('The scheduled transaction ID from ynab_list_scheduled_transactions.');
const amount = z.number().finite().describe('The amount in dollars: negative for an outflow (e.g. -1050.25), positive for an inflow.');
const frequency = z.enum(frequencies).describe('How often it repeats. "never" makes it a one-time scheduled transaction.');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use an ISO date such as 2027-01-15.');
const details = {
  payeeId: id.optional().describe('The payee ID. For a transfer, use the target account’s transfer_payee_id.'),
  payeeName: id.optional().describe('A payee name. YNAB uses the payee with exactly this name, or creates a new payee.'),
  categoryId: id.optional().describe('The category ID.'),
  categoryName: id.optional().describe('A category name, matched loosely against visible categories like ynab_create_transaction (e.g. "groceries"). An ambiguous or unknown name fails without changing anything.'),
  memo: z.string().optional().describe('The memo. An empty string clears it.'),
  flagColor: z.enum(['red', 'orange', 'yellow', 'green', 'blue', 'purple', '']).optional().describe('The flag color, or an empty string to clear the flag.'),
};
const writeWarning = 'This changes the user’s YNAB plan: use it only at their explicit request. If the result is uncertain, read the schedule back with ynab_list_scheduled_transactions instead of retrying.';

const updateInput = z.object({
  ...plan,
  scheduledTransactionId,
  accountId: id.optional().describe('Move the schedule to this account ID.'),
  date: date.optional().describe('The next date it occurs, in ISO format. YNAB requires a future date no more than 5 years ahead. Omit to keep the current next date.'),
  amount: amount.optional(),
  frequency: frequency.optional(),
  ...details,
}).strict();

const createInput = z.object({
  ...plan,
  accountId: id.describe('The account ID.'),
  date: date.describe('The first date it occurs, in ISO format. YNAB requires a future date no more than 5 years ahead.'),
  amount,
  frequency,
  ...details,
}).strict();

const deleteInput = z.object({ ...plan, scheduledTransactionId }).strict();

const changeFields = ['accountId', 'date', 'amount', 'frequency', 'payeeId', 'payeeName', 'categoryId', 'categoryName', 'memo', 'flagColor'] as const;

type Annotations = { destructiveHint: boolean; idempotentHint: boolean };
export type LocalTool = {
  name: string;
  title: string;
  description: string;
  stage: string;
  input: z.ZodObject;
  annotations: Annotations;
  execute(input: unknown, request: Request): Promise<unknown>;
};

function define<S extends z.ZodObject>(tool: Omit<LocalTool, 'input' | 'execute'> & {
  input: S;
  execute(input: z.infer<S>, request: Request): Promise<unknown>;
}): LocalTool {
  return tool as LocalTool;
}

export const scheduledTools: LocalTool[] = [
  define({
    name: 'ynab_update_scheduled_transaction',
    title: 'Update Scheduled Transaction',
    stage: 'scheduled_update',
    description: `Changes a scheduled transaction. Give only the fields to change; the rest stay as they are. Amounts are in dollars. Returns the updated schedule in the ynab_list_scheduled_transactions shape, with its previous values. Split schedules cannot be changed here. ${writeWarning}`,
    input: updateInput,
    annotations: { destructiveHint: false, idempotentHint: true },
    async execute(input, request) {
      const planId = planOf(input);
      exclusive(input, 'categoryId', 'categoryName');
      exclusive(input, 'payeeId', 'payeeName');
      if (!changeFields.some(field => input[field] !== undefined)) {
        throw new Failure('invalid_arguments', 'Give at least one field to change.');
      }
      const path = `/plans/${segment(planId)}/scheduled_transactions/${segment(input.scheduledTransactionId)}`;
      const digits = await decimalDigits(request, planId);
      const category = await resolveCategory(request, planId, input);
      const current = schedule(await request('GET', path), false);
      if (current.deleted) throw new Failure('already_deleted', 'This scheduled transaction has been deleted. No change was made.');
      if (current.subtransactions?.some(part => !part.deleted)) {
        throw new Failure('split_unsupported', 'This scheduled transaction is split, and YNAB’s API cannot save split schedules. Change it in YNAB. No change was made.');
      }
      // YNAB's PUT replaces the whole schedule, so start from the current values.
      const next = {
        account_id: input.accountId ?? current.account_id,
        date: input.date ?? current.date_next,
        amount: input.amount === undefined ? current.amount : toMilliunits(input.amount),
        payee_id: input.payeeName !== undefined ? null : input.payeeId ?? current.payee_id ?? null,
        ...(input.payeeName !== undefined ? { payee_name: input.payeeName } : {}),
        category_id: category?.id ?? current.category_id ?? null,
        memo: input.memo === undefined ? current.memo ?? null : input.memo || null,
        flag_color: input.flagColor === undefined ? current.flag_color ?? null : input.flagColor || null,
        frequency: input.frequency ?? current.frequency,
      };
      const updated = schedule(await request('PUT', path, { scheduled_transaction: next }), true);
      return {
        success: true,
        scheduled_transaction: shape(updated, digits),
        previous: shape(current, digits),
        ...(category?.matchedName ? { matched_category: category.matchedName } : {}),
        message: 'Scheduled transaction updated.',
      };
    },
  }),
  define({
    name: 'ynab_delete_scheduled_transaction',
    title: 'Delete Scheduled Transaction',
    stage: 'scheduled_delete',
    description: `Deletes a scheduled transaction, such as a duplicate or one that is no longer needed. Transactions it already entered stay in the plan. Returns the deleted schedule in the ynab_list_scheduled_transactions shape. ${writeWarning}`,
    input: deleteInput,
    annotations: { destructiveHint: true, idempotentHint: true },
    async execute(input, request) {
      const planId = planOf(input);
      const digits = await decimalDigits(request, planId);
      const path = `/plans/${segment(planId)}/scheduled_transactions/${segment(input.scheduledTransactionId)}`;
      const deleted = schedule(await request('DELETE', path), true);
      return { success: true, deleted: shape(deleted, digits), message: 'Scheduled transaction deleted.' };
    },
  }),
  define({
    name: 'ynab_create_scheduled_transaction',
    title: 'Create Scheduled Transaction',
    stage: 'scheduled_create',
    description: `Creates a scheduled transaction. Amounts are in dollars. Split schedules are not supported. Returns the new schedule in the ynab_list_scheduled_transactions shape. Retrying an uncertain create can make a duplicate. ${writeWarning}`,
    input: createInput,
    annotations: { destructiveHint: false, idempotentHint: false },
    async execute(input, request) {
      const planId = planOf(input);
      exclusive(input, 'categoryId', 'categoryName');
      exclusive(input, 'payeeId', 'payeeName');
      const digits = await decimalDigits(request, planId);
      const category = await resolveCategory(request, planId, input);
      const body = {
        account_id: input.accountId,
        date: input.date,
        amount: toMilliunits(input.amount),
        frequency: input.frequency,
        ...(input.payeeId !== undefined ? { payee_id: input.payeeId } : {}),
        ...(input.payeeName !== undefined ? { payee_name: input.payeeName } : {}),
        ...(category ? { category_id: category.id } : {}),
        ...(input.memo ? { memo: input.memo } : {}),
        ...(input.flagColor ? { flag_color: input.flagColor } : {}),
      };
      const created = schedule(await request('POST', `/plans/${segment(planId)}/scheduled_transactions`, { scheduled_transaction: body }), true);
      return {
        success: true,
        scheduled_transaction: shape(created, digits),
        ...(category?.matchedName ? { matched_category: category.matchedName } : {}),
        message: 'Scheduled transaction created.',
      };
    },
  }),
];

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
