import assert from 'node:assert/strict';
import test from 'node:test';
import { checkContinuity, compareShadow, identifyObservation, ShadowHold } from '../application/shadow.ts';

test('identity evidence uses exact declared IDs and separates provisional observations', () => {
  const declaredId = 'project_00000000-0000-4000-8000-000000000001';
  const identify = (path: string, hash: string, declaration?: string) =>
    identifyObservation('project', path, hash, declaration, JSON.stringify);
  const a = identify('Projects/Paint.md', 'a', declaredId);
  assert.equal(a.declaredId, declaredId);
  assert.equal(a.key, identify('Projects/Done/Paint.md', 'b', declaredId).key);
  assert.notEqual(identify(a.path, 'a').key, identify(a.path, 'b').key);
  assert.notEqual(identify(a.path, 'a').key, identify('Projects/Done/Paint.md', 'a').key);
  assert.throws(() => identify(a.path, 'a', declaredId.replace('project', 'area')), ShadowHold);

  const prior = { ...a, id: 'established' };
  const provisional = { ...identify('Projects/Loose.md', 'a'), id: 'old' };
  assert.deepEqual(checkContinuity([prior, provisional], [{ ...prior, path: 'Projects/Done/Paint.md' }], new Set()), [
    { reason: 'previous_path_missing', id: 'old', path: 'Projects/Loose.md' },
  ]);
  assert.deepEqual(checkContinuity([prior], [], new Set([a.path])), [
    { reason: 'established_identity_missing', id: 'established', declaredId, path: a.path },
  ]);
});

test('comparison classifies shared, independent, differing and unknown evidence', () => {
  const result = compareShadow([
    { surface: 'areas', candidate: [], legacy: [] },
    { surface: 'roles', candidate: [], legacy: [] },
    { surface: 'roles', candidate: [], legacy: undefined },
    { surface: 'actions', candidate: ['Paint'], legacy: ['Paint'] },
    { surface: 'actions', candidate: ['Paint'], legacy: ['Wash'], path: 'Projects/Paint.md' },
    { surface: 'actions', candidate: undefined, legacy: [] },
  ]);
  assert.equal(result.coverage.areas, 'shared_rule_round_trip');
  assert.equal(result.coverage.roles, 'unverified');
  assert.equal(result.coverage.actions, 'different');
  assert.equal(result.coverage.correspondence, 'unverified');
  assert.equal(result.coverage.nextActions, 'unverified');
  assert.deepEqual(result.findings, [{ reason: 'semantic_difference', surface: 'actions', path: 'Projects/Paint.md' }]);
  assert.equal(compareShadow([{ surface: 'actions', candidate: [], legacy: [] }]).coverage.actions, 'independent_query_parity');
  assert.equal(compareShadow([]).coverage.correspondence, 'unverified');
});
