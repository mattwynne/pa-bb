import assert from 'node:assert/strict';
import test from 'node:test';
import { bioResearcher, citable, publicLinks } from '../adapters/person-services.ts';

// The two rules the bio draft applies through its ports: what may leave GTD for research, and which pages a draft may cite.
// They need URL and IP parsing, so they live in an adapter; the draft operation decides when each applies.

test('only public https pages leave for research, without query strings or fragments, each once, at most four', () => {
  assert.deepEqual(publicLinks([
    'https://example.org/a?session=synthetic#part', 'https://example.org/a', 'http://example.org/plain', 'https://127.0.0.1/x',
    'https://10.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://host.local/x', 'https://name.test/x', 'https://intranet/x',
    'https://user:secret@example.org/x', 'https://example.org:8443/x', 'mailto:someone@example.org', 'not a link',
    'https://example.net/b', 'https://example.com/c', 'https://example.info/d', 'https://example.edu/e',
  ]), ['https://example.org/a', 'https://example.net/b', 'https://example.com/c', 'https://example.info/d']);
  assert.deepEqual(publicLinks([]), []);
});

test('a draft may cite only a public https page without a query string', () => {
  for (const url of ['https://example.org/profile', 'https://example.org/profile#part']) assert.equal(citable(url), true, url);
  for (const url of ['https://example.org/profile?token=x', 'http://example.org/profile', 'https://localhost/a', 'https://127.0.0.1/a',
    'https://user@example.org/a', 'https://example.org:8443/a', 'https://example.org/a b', 'javascript:alert(1)', ''])
    assert.equal(citable(url), false, url);
});

test('a research answer that does not match the contract is refused before the draft sees it', async () => {
  const signal = new AbortController().signal;
  const seen: unknown[] = [];
  const answering = (answer: unknown) => bioResearcher(async (seed, given) => { seen.push([seed, given === signal]); return answer as never; });
  const seed = { name: 'Synthetic Person', references: [] };
  assert.deepEqual(await answering({ outcome: 'insufficient_evidence' })(seed, signal), { outcome: 'insufficient_evidence' });
  const draft = { outcome: 'draft', text: 'A synthetic bio.', sources: [{ title: 'Page', url: 'https://example.org/a' }] };
  assert.deepEqual(await answering(draft)(seed, signal), draft);
  for (const answer of [{ outcome: 'draft', text: 'A synthetic bio.', sources: [] }, { outcome: 'draft', text: '', sources: draft.sources },
    { ...draft, extra: true }, { outcome: 'other' }, null])
    await assert.rejects(answering(answer)(seed, signal));
  assert.deepEqual(seen, Array(7).fill([seed, true]));
});
