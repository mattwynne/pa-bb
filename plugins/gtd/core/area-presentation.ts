import { projectAreaIds, type Area, type Project } from './model.ts';

/** Read-only presentation roll-up: exact IDs first, then enclosing entry path.
 * Never use display titles or change the project's persisted areaId.
 */
export function enclosingArea(areas: Area[], areaId?: string): Area | undefined {
  if (!areaId) return undefined;
  const exact = areas.find(area => area.id === areaId);
  if (exact) return exact;
  return areas.find(area => {
    const base = area.id.endsWith('/') ? area.id.slice(0, -1) : area.id.endsWith('.md') ? area.id.slice(0, -3) : area.id;
    return areaId === base || areaId.startsWith(base + '/');
  });
}

export function projectAreas(areas: Area[], project?: Project): Area[] {
  const matches = new Set<Area>();
  for (const id of projectAreaIds(project)) {
    const area = enclosingArea(areas, id);
    if (area) matches.add(area);
  }
  return [...matches];
}
