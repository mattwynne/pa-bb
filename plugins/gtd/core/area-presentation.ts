import { projectAreaIds, type Area, type Project } from './model.ts';

export function projectAreas(areas: Area[], project?: Project): Area[] {
  const matches = new Set<Area>();
  for (const id of projectAreaIds(project)) {
    const area = areas.find(area => area.id === id);
    if (area) matches.add(area);
  }
  return [...matches];
}
