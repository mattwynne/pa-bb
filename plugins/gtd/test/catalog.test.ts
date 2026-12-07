import assert from 'node:assert/strict';
import test from 'node:test';
import { changeProject, observePerson, observeProject, projectEffectSuperseded, type ProjectValues } from '../application/catalog.ts';

test('checked project observations change only the fields edited since the last shared values', () => {
  const baseline: ProjectValues = { title: 'Paint', status: 'active', areaIds: ['studio'], deferUntil: null };
  const deferred = changeProject(baseline, { kind: 'defer', date: '2099-04-05' });
  const observed = { ...baseline, areaIds: [] };
  const merged = observeProject(deferred, baseline, observed);
  assert.deepEqual(merged, { title: 'Paint', status: 'deferred', areaIds: [], deferUntil: '2099-04-05' });
  assert.equal(projectEffectSuperseded(baseline, deferred, merged), false);
  const later = observeProject(merged, { ...deferred, areaIds: [] }, { ...merged, deferUntil: '2099-04-06' });
  assert.equal(projectEffectSuperseded(baseline, deferred, later), true);
});

test('checked People observations preserve an independent bio and apply an explicit later removal', () => {
  const baseline = { name: 'Cat', organization: 'Studio', bio: 'Previous bio.' };
  const authored = { ...baseline, bio: 'Committed bio.' };
  const renamed = observePerson(authored, baseline, { ...baseline, name: 'Cat Example' });
  assert.deepEqual(renamed, { name: 'Cat Example', organization: 'Studio', bio: 'Committed bio.', email: undefined });
  assert.equal(observePerson(renamed, renamed, { name: 'Cat Example', organization: 'Studio' }).bio, undefined);
});
