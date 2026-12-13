import test from 'node:test';
import assert from 'node:assert/strict';
import { projectAreas } from '../core/area-presentation.ts';

test('Project Area membership uses the catalog ID', () => {
  const area = { id: 'area-work', title: 'Work', notePath: 'Areas/Work.md' };
  const project = { id: 'project-1', title: 'Plan', status: 'active' as const };
  assert.deepEqual(projectAreas([area], { ...project, areaId: area.id }), [area]);
  assert.deepEqual(projectAreas([area], { ...project, areaId: 'Areas/Work/Plan.md' }), []);
});
