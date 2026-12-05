import test from 'node:test';
import assert from 'node:assert/strict';
import { policyNoteSchema, policyNoteSetting } from '../reconciliation-policy.ts';

test('optional policy reference preserves exact Obsidian addressing, including a nested vault root', () => {
  assert.deepEqual(policyNoteSetting(''), { note: '', reference: null, noteAccess: 'not_checked' });
  assert.deepEqual(policyNoteSetting('  mirror-a/Notebooks/Business/Reference/Accounting policies.md  '), {
    note: 'mirror-a/Notebooks/Business/Reference/Accounting policies.md',
    reference: { vaultId: 'mirror-a', path: 'Notebooks/Business/Reference/Accounting policies.md' },
    noteAccess: 'not_checked',
  });
  assert.deepEqual(policyNoteSetting('mirror-a/Policies.MD').reference, { vaultId: 'mirror-a', path: 'Policies.MD' });
});

test('policy setting accepts only bounded explicit mirror-relative Markdown references', () => {
  for (const value of ['Policies.md', '/Policies.md', 'obsidian://open?vault=Example&file=Policies.md', 'https://example.test/Policies.md',
    '[[Policies]]', 'mirror-a/', 'mirror-a//Policies.md', 'mirror-a/./Policies.md', 'mirror-a/../Policies.md',
    'mirror-a/Folder/../../Policies.md', 'mirror-a/Folder\\Policies.md', 'mirror-a/Policies.txt', 'mirror-a/Policies.md#Scope',
    'mirror-a/Private\nPolicies.md', 'mirror-a/Private\u0000Policies.md', 'a'.repeat(65) + '/Policies.md', 'mirror-a/' + 'p'.repeat(1022) + '.md']) {
    assert.equal(policyNoteSchema.safeParse(value).success, false, JSON.stringify(value));
  }
  assert.equal(policyNoteSchema.safeParse('a'.repeat(64) + '/' + 'p'.repeat(1021) + '.md').success, true);
});
