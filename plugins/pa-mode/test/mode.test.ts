import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceLabel, openPreference } from '../mode.ts';

const id = '11111111-1111-4111-8111-111111111111';
test('new window starts Simple and the same window restores its choice after reload', () => {
  let value: string | null = null;
  const storage = { getItem: () => value, setItem: (_key: string, saved: string) => { value = saved; } };
  const first = openPreference(storage, () => id);
  assert.equal(first.get(), 'simple');
  first.save('builder');
  const restored = openPreference(storage, () => { throw Error('unexpected new ID'); });
  assert.equal(restored.get(), 'builder');
  assert.equal(restored.id, id);
  assert.equal(openPreference(undefined, () => id).get(), 'simple');
});

test('unreadable state falls back to Simple and does not disable the switch', () => {
  const first = openPreference({
    getItem: () => '{ broken',
    setItem: () => { throw Error('storage disabled'); },
  }, () => id);
  assert.equal(first.get(), 'simple');
  first.save('builder');
  assert.equal(first.get(), 'builder');
});

test('the browser label contains only known OS and browser names', () => {
  assert.equal(deviceLabel('Macintosh Chrome/123.4 private-diagnostic'), 'Mac · Chrome');
  assert.equal(deviceLabel('Windows Chrome/123.4 Edg/45.6'), 'Windows · Edge');
  assert.equal(deviceLabel('iPhone Mobile Safari'), 'iOS · Safari');
});
