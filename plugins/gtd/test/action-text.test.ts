import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseActionText, personLinks, personMentions, splitContextLinks } from '../core/action-text.ts';
import { splitActionContexts } from '../core/contexts.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('action text splits trailing contexts and keeps body links as task text', () => {
  const text = 'Sign [Example form](https://example.com/form) for [[Contexts/Home]] today [[Contexts/Errands]] [[Contexts/Phone|Calls]]';
  assert.deepEqual(splitContextLinks(text).names, ['Errands', 'Phone']);
  assert.equal(splitContextLinks(text).body, 'Sign [Example form](https://example.com/form) for [[Contexts/Home]] today');
  assert.deepEqual(splitActionContexts(text), splitContextLinks(text));
  assert.deepEqual(splitContextLinks('[[Contexts/Errands]]').names, [], 'a context link alone is the body');
  assert.deepEqual(splitContextLinks('Plan [[Contexts/.hidden]]').names, []);
});

test('People links resolve by path-qualified target, with aliases and duplicates kept in order', () => {
  const body = 'Send it to [[People/Alex Example|Alex]], copy [[People/Sam Sample.md]] and [[People/Alex Example]]';
  assert.deepEqual(personMentions(body).map(({ link, name, label }) => [link, name, label]), [
    ['People/Alex Example', 'Alex Example', 'Alex'],
    ['People/Sam Sample', 'Sam Sample', 'Sam Sample'],
    ['People/Alex Example', 'Alex Example', 'Alex Example'],
  ]);
  assert.deepEqual(personLinks(body + ' [[Contexts/Errands]]'), ['People/Alex Example', 'People/Sam Sample']);
  assert.deepEqual(personMentions('Ask [[Alex Example]] or [[Clients/People/Sam]] or [[People/Team/Sam]]'), []);
});

test('display Markdown shows People links as their written names and keeps other Markdown', () => {
  const parsed = parseActionText('Sign [the form](https://example.com/form) and send it to [[People/Alex_Example|Alex *A*]] [[Contexts/Errands]]');
  assert.equal(parsed.markdown, 'Sign [the form](https://example.com/form) and send it to Alex \\*A\\*');
  assert.deepEqual(parsed.contexts, ['Errands']);
  assert.equal(parseActionText('Call [[People/Alex_Example]]').markdown, 'Call Alex\\_Example');
  assert.equal(parseActionText('Keep [[People/.hidden]]').markdown, 'Keep [[People/.hidden]]');
});

// Other plugins import these entry points. They must stay presentational.
test('exported action text modules stay presentational', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { exports: Record<string, string> };
  const { './note-operation-id': operationId, ...actionTextExports } = manifest.exports;
  assert.equal(operationId, './core/operation-id.ts');
  assert.deepEqual(Object.keys(actionTextExports).sort(), ['./action-text', './action-text-parser']);
  const allowed = new Set(['react', '@get-bb/plugin-sdk/app']);
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /\buseRpc\b|\bcallRpc\b/u, relative(root, file));
    for (const [, specifier] of source.matchAll(/(?:from|import)\s+'([^']+)'/gu)) {
      if (specifier.startsWith('.')) {
        if (!specifier.endsWith('.css')) visit(join(dirname(file), specifier));
      } else assert.ok(allowed.has(specifier) && !file.endsWith('.ts'), `${relative(root, file)} imports ${specifier}`);
    }
  };
  for (const entry of Object.values(actionTextExports)) visit(join(root, entry));
  assert.deepEqual([...seen].map(file => relative(root, file)).sort(), ['action-text.tsx', 'core/action-text.ts']);
});
