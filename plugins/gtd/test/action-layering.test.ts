import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('the action domain and application depend only on their own layers', () => {
  const root = new URL('../', import.meta.url);
  for (const layer of ['domain', 'application']) {
    const directory = new URL(layer + '/', root);
    for (const file of readdirSync(directory).filter(name => name.endsWith('.ts'))) {
      const source = new URL(file, directory);
      const refs = ts.preProcessFile(readFileSync(source, 'utf8'), true, true);
      assert.deepEqual(refs.referencedFiles, []);
      assert.deepEqual(refs.typeReferenceDirectives, []);
      for (const { fileName } of refs.importedFiles) {
        assert.match(fileName, /^\.{1,2}\//, file + ' imports ' + fileName);
        const target = relative(fileURLToPath(root), fileURLToPath(new URL(fileName, source)));
        assert.match(target, layer === 'domain' ? /^domain\// : /^(domain|application)\//, file + ' imports ' + target);
      }
    }
  }
});
