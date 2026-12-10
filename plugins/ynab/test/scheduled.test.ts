import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnection } from '../connection.ts';
import type { Fetch } from '../scheduled.ts';

// Synthetic plan data only. The HTTP layer is mocked; nothing reaches YNAB.
const token = 'synthetic-token-and-private-account-data';
const plan = 'plan-1';
const signal = new AbortController().signal;
const schedulePath = `/v1/plans/${plan}/scheduled_transactions/sched-1`;

const current = {
  id: 'sched-1',
  date_first: '2026-01-01',
  date_next: '2027-01-01',
  frequency: 'monthly',
  amount: -1_000_000,
  memo: 'Synthetic rent',
  flag_color: 'blue',
  account_id: 'account-1',
  account_name: 'Synthetic chequing',
  payee_id: 'payee-1',
  payee_name: 'Synthetic landlord',
  category_id: 'category-rent',
  category_name: 'Rent',
  transfer_account_id: null,
  deleted: false,
  subtransactions: [],
};

const categories = {
  category_groups: [
    { hidden: false, deleted: false, categories: [
      { id: 'category-rent', name: 'Rent' },
      { id: 'category-groceries', name: 'Groceries' },
      { id: 'category-hidden', name: 'Grocery Archive', hidden: true },
    ] },
    { hidden: false, deleted: false, categories: [
      { id: 'category-car-fuel', name: 'Car Fuel' },
      { id: 'category-car-repair', name: 'Car Repair' },
    ] },
    { hidden: true, deleted: false, categories: [{ id: 'category-hidden-group', name: 'Groceries Old' }] },
  ],
};

type Reply = { status?: number; body?: unknown } | Error;
type Sent = { method: string; path: string; body?: unknown; authorization?: string };

/** A mocked YNAB REST API. Unrouted requests fail the test. */
function api(routes: Record<string, Reply | ((body: unknown) => Reply)>) {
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

const settings = { [`GET /v1/plans/${plan}/settings`]: { body: { data: { settings: { currency_format: { decimal_digits: 2 } } } } } };
const reads = {
  ...settings,
  [`GET ${schedulePath}`]: { body: { data: { scheduled_transaction: current } } },
  [`GET /v1/plans/${plan}/categories`]: { body: { data: categories } },
};
/** Echoes the PUT body back as YNAB would, with names resolved. */
const echoPut = (body: unknown) => {
  const saved = (body as { scheduled_transaction: Record<string, unknown> }).scheduled_transaction;
  return { body: { data: { scheduled_transaction: { ...current, ...saved, date_next: saved.date } } } };
};

function connect(fetch: Fetch, allowWrites = true) {
  const logs: string[] = [];
  const connection = createConnection({ token, allowWrites }, entry => logs.push(entry), () => {
    throw new Error('The community server is not used by scheduled transaction tools.');
  }, { fetch });
  return { connection, logs };
}

function result(output: string) {
  const parsed = JSON.parse(output) as { content: { text: string }[] };
  return JSON.parse(parsed.content[0]!.text);
}

test('updates only the amount, converting dollars with negative cents to milliunits', async () => {
  const mock = api({ ...reads, [`PUT ${schedulePath}`]: echoPut });
  const { connection, logs } = connect(mock.fetch);
  const output = result(await connection.call('ynab_update_scheduled_transaction', {
    planId: plan,
    scheduledTransactionId: 'sched-1',
    amount: -1050.25,
    memo: null,
  }, signal));
  const [put] = mock.writes();
  assert.equal(put?.method, 'PUT');
  assert.equal(put?.authorization, `Bearer ${token}`);
  assert.deepEqual(put?.body, {
    scheduled_transaction: {
      account_id: 'account-1',
      date: '2027-01-01',
      amount: -1_050_250,
      payee_id: 'payee-1',
      category_id: 'category-rent',
      memo: 'Synthetic rent',
      flag_color: 'blue',
      frequency: 'monthly',
    },
  });
  assert.equal(output.success, true);
  assert.equal(output.scheduled_transaction.amount, -1050.25);
  assert.equal(output.previous.amount, -1000);
  assert.deepEqual(Object.keys(output.scheduled_transaction), [
    'id', 'date_first', 'date_next', 'frequency', 'amount', 'memo', 'flag_color', 'account_id', 'account_name',
    'payee_id', 'payee_name', 'category_id', 'category_name', 'transfer_account_id',
  ]);
  assert.ok(!mock.sent.some(request => request.path.endsWith('/categories')), 'no category read without a category name');
  assert.deepEqual(logs, []);
  await connection.dispose();
});

test('converts small and fractional negative amounts exactly', async () => {
  for (const [dollars, milliunits] of [[-0.01, -10], [-10, -10_000], [-19.99, -19_990], [12.345, 12_345]] as const) {
    const mock = api({ ...reads, [`PUT ${schedulePath}`]: echoPut });
    const { connection } = connect(mock.fetch);
    await connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', amount: dollars }, signal);
    assert.equal((mock.writes()[0]?.body as { scheduled_transaction: { amount: number } }).scheduled_transaction.amount, milliunits);
    await connection.dispose();
  }
});

test('changes frequency and next date, and clears memo and flag', async () => {
  const mock = api({ ...reads, [`PUT ${schedulePath}`]: echoPut });
  const { connection } = connect(mock.fetch);
  const output = result(await connection.call('ynab_update_scheduled_transaction', {
    budgetId: plan,
    scheduledTransactionId: 'sched-1',
    frequency: 'everyOtherWeek',
    date: '2027-02-15',
    memo: '',
    flagColor: '',
  }, signal));
  const saved = (mock.writes()[0]?.body as { scheduled_transaction: Record<string, unknown> }).scheduled_transaction;
  assert.equal(saved.frequency, 'everyOtherWeek');
  assert.equal(saved.date, '2027-02-15');
  assert.equal(saved.memo, null);
  assert.equal(saved.flag_color, null);
  assert.equal(saved.amount, -1_000_000);
  assert.equal(output.scheduled_transaction.frequency, 'everyOtherWeek');
  await connection.dispose();
});

test('rejects invalid frequencies, dates, unknown fields and empty updates before contacting YNAB', async () => {
  const mock = api({});
  const { connection, logs } = connect(mock.fetch);
  const call = (args: Record<string, unknown>) => connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', ...args }, signal);
  await assert.rejects(call({ frequency: 'biweekly' }), /frequency[\s\S]*No change was made|No change was made[\s\S]*frequency/);
  await assert.rejects(call({ date: '15/02/2027' }), /ISO date/);
  await assert.rejects(call({ amount: '-10' }), /amount/);
  await assert.rejects(call({ categoryname: 'Groceries' }), /categoryname/);
  await assert.rejects(call({}), /at least one field/);
  await assert.rejects(call({ categoryId: 'category-rent', categoryName: 'Rent' }), /categoryId or categoryName, not both/);
  await assert.rejects(connection.call('ynab_update_scheduled_transaction', { scheduledTransactionId: 'sched-1', amount: -1 }, signal), /planId/);
  assert.deepEqual(mock.sent, []);
  assert.ok(logs.every(entry => entry === 'YNAB scheduled_update invalid_arguments'));
  await connection.dispose();
});

test('matches a category name like the community tools and ignores hidden categories', async () => {
  const mock = api({ ...reads, [`PUT ${schedulePath}`]: echoPut });
  const { connection } = connect(mock.fetch);
  const output = result(await connection.call('ynab_update_scheduled_transaction', {
    planId: plan,
    scheduledTransactionId: 'sched-1',
    categoryName: 'groceries',
  }, signal));
  const saved = (mock.writes()[0]?.body as { scheduled_transaction: Record<string, unknown> }).scheduled_transaction;
  assert.equal(saved.category_id, 'category-groceries');
  assert.equal(output.matched_category, 'Groceries');
  await connection.dispose();
});

test('an ambiguous or unknown category name changes nothing', async () => {
  const mock = api(reads);
  const { connection, logs } = connect(mock.fetch);
  const call = (categoryName: string) => connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', categoryName }, signal);
  await assert.rejects(call('car'), /ambiguous[\s\S]*Car Fuel, Car Repair[\s\S]*No change was made/);
  await assert.rejects(call('holiday'), /No category matching[\s\S]*No change was made/);
  assert.deepEqual(mock.writes(), []);
  assert.deepEqual(logs, ['YNAB scheduled_update category_unmatched', 'YNAB scheduled_update category_unmatched']);
  await connection.dispose();
});

test('payee names go to YNAB in place of the current payee', async () => {
  const mock = api({ ...reads, [`PUT ${schedulePath}`]: echoPut });
  const { connection } = connect(mock.fetch);
  await connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', payeeName: 'Synthetic utility' }, signal);
  const saved = (mock.writes()[0]?.body as { scheduled_transaction: Record<string, unknown> }).scheduled_transaction;
  assert.equal(saved.payee_id, null);
  assert.equal(saved.payee_name, 'Synthetic utility');
  await connection.dispose();
});

test('refuses to save a split or deleted schedule', async () => {
  for (const [variant, pattern, category] of [
    [{ subtransactions: [{ id: 'part-1', deleted: false }] }, /split/, 'split_unsupported'],
    [{ deleted: true }, /has been deleted/, 'already_deleted'],
  ] as const) {
    const mock = api({ ...settings, [`GET ${schedulePath}`]: { body: { data: { scheduled_transaction: { ...current, ...variant } } } } });
    const { connection, logs } = connect(mock.fetch);
    await assert.rejects(connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', amount: -1 }, signal), pattern);
    assert.deepEqual(mock.writes(), []);
    assert.deepEqual(logs, [`YNAB scheduled_update ${category}`]);
    await connection.dispose();
  }
});

test('deletes a schedule and returns what was deleted', async () => {
  const mock = api({ ...settings, [`DELETE ${schedulePath}`]: { body: { data: { scheduled_transaction: { ...current, deleted: true } } } } });
  const { connection } = connect(mock.fetch);
  const output = result(await connection.call('ynab_delete_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1' }, signal));
  assert.deepEqual(mock.writes().map(request => request.method), ['DELETE']);
  assert.equal(output.deleted.id, 'sched-1');
  assert.equal(output.deleted.amount, -1000);
  await connection.dispose();
});

test('creates a schedule with a matched category', async () => {
  const mock = api({
    ...reads,
    [`POST /v1/plans/${plan}/scheduled_transactions`]: body => ({
      status: 201,
      body: { data: { scheduled_transaction: { ...current, id: 'sched-new', ...(body as { scheduled_transaction: object }).scheduled_transaction } } },
    }),
  });
  const { connection } = connect(mock.fetch);
  const output = result(await connection.call('ynab_create_scheduled_transaction', {
    planId: plan, accountId: 'account-1', date: '2027-03-01', amount: -10, frequency: 'weekly', payeeId: 'payee-1', categoryName: 'Groceries',
  }, signal));
  assert.deepEqual(mock.writes()[0]?.body, {
    scheduled_transaction: { account_id: 'account-1', date: '2027-03-01', amount: -10_000, frequency: 'weekly', payee_id: 'payee-1', category_id: 'category-groceries' },
  });
  assert.equal(output.scheduled_transaction.id, 'sched-new');
  await connection.dispose();
});

test('surfaces YNAB rejections with their detail, and logs only a category and status', async () => {
  const mock = api({ ...reads, [`PUT ${schedulePath}`]: { status: 400, body: { error: { id: '400', name: 'bad_request', detail: `date must be a future date (${token})` } } } });
  const { connection, logs } = connect(mock.fetch);
  await assert.rejects(connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', amount: -1 }, signal), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /could not display safely/);
    assert.ok(!error.message.includes(token));
    return true;
  });
  assert.deepEqual(logs, ['YNAB scheduled_update provider_rejected http_400']);
  await connection.dispose();

  const plain = api({ ...reads, [`PUT ${schedulePath}`]: { status: 400, body: { error: { id: '400', name: 'bad_request', detail: 'date must be a future date' } } } });
  const second = connect(plain.fetch);
  await assert.rejects(
    second.connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', amount: -1 }, signal),
    /YNAB rejected the change \(HTTP 400: date must be a future date\)\. No change was made\./,
  );
  await second.connection.dispose();

  const missing = api({ ...settings, [`DELETE ${schedulePath}`]: { status: 404, body: { error: { id: '404.2', name: 'resource_not_found', detail: 'Resource not found' } } } });
  const third = connect(missing.fetch);
  await assert.rejects(third.connection.call('ynab_delete_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1' }, signal), /HTTP 404: Resource not found/);
  assert.deepEqual(third.logs, ['YNAB scheduled_delete provider_rejected http_404']);
  await third.connection.dispose();
});

test('an uncertain write says to read the schedule back instead of retrying', async () => {
  for (const [reply, category] of [
    [new Error(`socket closed ${token}`), 'write_unconfirmed'],
    [{ status: 503, body: { error: { id: '503', name: 'service_unavailable', detail: 'Try later' } } }, 'write_unconfirmed http_503'],
    [{ status: 200 }, 'write_unconfirmed http_200'],
  ] as const) {
    const mock = api({ ...reads, [`PUT ${schedulePath}`]: reply });
    const { connection, logs } = connect(mock.fetch);
    await assert.rejects(connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', amount: -1 }, signal), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Read the schedule back with ynab_list_scheduled_transactions before retrying/);
      assert.ok(!error.message.includes(token));
      return true;
    });
    assert.equal(mock.writes().length, 1, 'never retried');
    assert.deepEqual(logs, [`YNAB scheduled_update ${category}`]);
    await connection.dispose();
  }
});

test('a failed read before the write reports that nothing changed', async () => {
  const mock = api({ ...settings, [`GET ${schedulePath}`]: new Error(`connection refused ${token}`) });
  const { connection, logs } = connect(mock.fetch);
  await assert.rejects(connection.call('ynab_update_scheduled_transaction', { planId: plan, scheduledTransactionId: 'sched-1', amount: -1 }, signal), /could not reach YNAB\. No change was made/);
  assert.deepEqual(mock.writes(), []);
  assert.deepEqual(logs, ['YNAB scheduled_update read_unreachable']);
  await connection.dispose();
});

test('write tools are unavailable in read-only mode', async () => {
  const mock = api({});
  const { connection, logs } = connect(mock.fetch, false);
  for (const name of ['ynab_update_scheduled_transaction', 'ynab_delete_scheduled_transaction', 'ynab_create_scheduled_transaction']) {
    await assert.rejects(connection.call(name, { planId: plan, scheduledTransactionId: 'sched-1' }, signal), /unavailable/);
  }
  assert.deepEqual(mock.sent, []);
  assert.equal(logs.length, 3);
  await connection.dispose();
});
