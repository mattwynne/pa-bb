import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, connect, result, token } from './rest-fixture.ts';

const planId = '00000000-0000-4000-8000-000000000001';
const categoryId = '00000000-0000-4000-8000-000000000002';
const path = `/v1/plans/${planId}/categories/${categoryId}`;
const signal = new AbortController().signal;
const name = 'ynab_update_category_target_amount';
const inputs = { planId, categoryId, amount: 225 };
const current = {
  id: categoryId,
  name: 'Home Insurance',
  deleted: false,
  goal_type: 'NEED',
  goal_target: 200_000,
  goal_cadence: 1,
  goal_cadence_frequency: 1,
  goal_needs_whole_amount: false,
  budgeted: 175_000,
};
const reply = (category: object) => ({ body: { data: { category } } });
const read = { [`GET ${path}`]: reply(current) };
const patch = `PATCH ${path}`;

test('changes the target amount through the category resource with only goal_target', async t => {
  let stored = current;
  const mock = api({
    ...read,
    [patch]: body => {
      stored = { ...stored, ...(body as { category: typeof current }).category };
      return reply(stored);
    },
  });
  const { connection, logs } = connect(mock.fetch);
  t.after(() => connection.dispose());
  assert.deepEqual(result(await connection.call(name, inputs, signal)), {
    success: true,
    changed: true,
    category: { id: categoryId, name: 'Home Insurance', goal_target: 225 },
    previous_goal_target: 200,
  });
  assert.deepEqual(mock.sent.map(({ method }) => method), ['GET', 'PATCH']);
  assert.deepEqual(mock.writes(), [{
    method: 'PATCH', path, authorization: `Bearer ${token}`, body: { category: { goal_target: 225_000 } },
  }]);
  assert.deepEqual(stored, { ...current, goal_target: 225_000 });
  assert.deepEqual(logs, []);
});

test('reads before deciding the target amount is already correct', async t => {
  const mock = api(read);
  const { connection } = connect(mock.fetch);
  t.after(() => connection.dispose());
  const output = result(await connection.call(name, { ...inputs, amount: 200 }, signal));
  assert.equal(output.changed, false);
  assert.deepEqual(mock.sent.map(({ method }) => method), ['GET']);
});

test('rejects invalid arguments and read-only calls before contacting YNAB', async t => {
  const mock = api({});
  const { connection } = connect(mock.fetch);
  const readOnly = connect(mock.fetch, false).connection;
  t.after(() => Promise.all([connection.dispose(), readOnly.dispose()]));
  for (const amount of [null, 0, -1, 0.0001, 10.0009, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(connection.call(name, { ...inputs, amount }, signal), /amount/);
  }
  await assert.rejects(connection.call(name, { ...inputs, planId: 'last-used' }, signal), /planId/);
  await assert.rejects(connection.call(name, { ...inputs, budgeted: 175 }, signal), /budgeted/);
  await assert.rejects(readOnly.call(name, inputs, signal), /unavailable/);
  assert.deepEqual(mock.sent, []);
});

test('will not create a missing target or change a Target Balance by Date target', async t => {
  for (const [fields, error] of [
    [{ goal_type: null, goal_target: null }, /no existing target/],
    [{ goal_type: 'TBD' }, /Target Balance by Date/],
    [{ deleted: true }, /requested active category/],
    [{ id: planId }, /requested active category/],
  ] as const) {
    const mock = api({ [`GET ${path}`]: reply({ ...current, ...fields }) });
    const { connection } = connect(mock.fetch);
    t.after(() => connection.dispose());
    await assert.rejects(connection.call(name, inputs, signal), error);
    assert.deepEqual(mock.writes(), []);
  }
});

test('reports provider rejection with a safe diagnostic', async t => {
  const mock = api({ ...read, [patch]: { status: 400, body: { error: { detail: `Invalid target ${token}` } } } });
  const { connection, logs } = connect(mock.fetch);
  t.after(() => connection.dispose());
  await assert.rejects(connection.call(name, inputs, signal), /could not display safely/);
  assert.equal(mock.writes().length, 1);
  assert.deepEqual(logs, ['YNAB target_update provider_rejected http_400']);
});

test('failed or mismatched write responses point to category read-back and never retry', async t => {
  for (const [response, status] of [
    [new Error(`network failure ${token}`), ''],
    [{ status: 503 }, ' http_503'],
    [{ status: 200 }, ' http_200'],
    [reply(current), ''],
    [reply({ ...current, goal_target: 225_000, id: planId }), ''],
    [reply({ ...current, goal_target: 225_000, goal_type: 'MF' }), ''],
  ] as const) {
    const mock = api({ ...read, [patch]: response });
    const { connection, logs } = connect(mock.fetch);
    t.after(() => connection.dispose());
    await assert.rejects(connection.call(name, inputs, signal), /Read the category back with ynab_list_categories before retrying/);
    assert.equal(mock.writes().length, 1);
    assert.deepEqual(logs, [`YNAB target_update write_unconfirmed${status}`]);
  }
});
