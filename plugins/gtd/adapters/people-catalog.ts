import { enclosingArea } from '../core/area-presentation.ts';
import type { Area } from '../core/model.ts';

type Ref = { source: string; id: string };
/**
 * The Projects and Areas whose roles count as an Area's: the Area and every Project filed in it or its child Areas.
 * None for an Area GTD does not have, or before the Areas are imported.
 */
export function areaRoleOwners({ areasReady, area, areas, projects }: { areasReady(): boolean; area(ref: Ref): { area: { id: string } } | undefined;
  areas(): Area[]; projects(): { id: string; areaIds: string[] }[] }) {
  return (ref: Ref) => {
    const found = area(ref);
    if (!areasReady() || !found) return undefined;
    const listed = areas();
    return [found.area.id, ...projects().filter(project => project.areaIds.some(id => enclosingArea(listed, id)?.id === found.area.id))
      .map(project => project.id)];
  };
}
