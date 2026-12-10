import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bullet, shownInNote } from '../domain/conversation-note.ts';

const row = (n: number, length: number, state = 'archived') => {
  const url = `https://example.test/${String(n).padStart(3, '0')}`;
  return { url, title: 'x'.repeat(length - url.length - 8), state };
};

test('the note shows the newest 40 archived conversations, and every active one', () => {
  const list = [row(0, 60, 'active'), ...Array.from({ length: 45 }, (_, n) => row(n + 1, 60))];
  const shown = shownInNote(list);
  assert.deepEqual(shown.map(r => r.url), [list[0]!.url, ...list.slice(6).map(r => r.url)]);
});

test('the note shows fewer when their lines and line breaks would pass 15,000 characters', () => {
  const list = Array.from({ length: 30 }, (_, n) => row(n, 500));
  assert.equal(bullet(list[0]!).length, 500);
  // 30 lines of 500 characters are 15,000 before their line breaks: 29 fit.
  assert.deepEqual(shownInNote(list), list.slice(1));
});
