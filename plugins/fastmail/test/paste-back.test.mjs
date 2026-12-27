import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PasteBack } from '../paste-back.tsx';

test('paste-back renders a password input without displaying callback code in prose', () => {
  const secret = 'http://localhost:38886/?code=synthetic-private-code';
  const markup = renderToStaticMarkup(createElement(PasteBack, { callback: secret, busy: false, onChange() {}, onSubmit() {} }));
  assert.match(markup, /type="password"/);
  assert.match(markup, /Complete connection/);
  assert.equal(markup.split('synthetic-private-code').length - 1, 1); // only in the controlled input value
  assert.doesNotMatch(markup.replace(/<input\b[^>]*>/g, ''), /synthetic-private-code/);
});
