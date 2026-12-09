import { projectAreaIds, type Area, type Project } from './model.ts';

/** Read-only presentation roll-up: a child Area rolls up to its top-level Area. A path, as notes read
 * from Obsidian give it, rolls up to the Area whose note or folder encloses it.
 * Never use display titles or change the project's persisted areaId.
 */
export function enclosingArea(areas: Area[], areaId?: string): Area | undefined {
  if (!areaId) return undefined;
  const byId = new Map(areas.map(area => [area.id, area]));
  let exact = byId.get(areaId);
  for (let depth = 0; exact?.parentId && byId.has(exact.parentId) && depth < 16; depth++) exact = byId.get(exact.parentId);
  if (exact) return exact;
  return areas.find(area => {
    const path = area.notePath ?? area.id;
    const base = path.endsWith('/') ? path.slice(0, -1) : path.endsWith('.md') ? path.slice(0, -3) : path;
    return !area.parentId && (areaId === path || areaId === base || areaId.startsWith(base + '/'));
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
