import { enclosingArea } from '../core/area-presentation.ts';
import type { Area } from '../core/model.ts';

type Ref = { source: string; id: string };
type Owner = { id: string; title: string };
/** The Project, or else the Area, a role is on, with its kind and title; none when GTD has neither. */
export function roleOwnerTitle({ project, area }: { project(ref: Ref): { project: Owner } | undefined; area(id: string): { area: Owner } | undefined }) {
  return (source: string, ownerId: string) => {
    const found = project({ source, id: ownerId })?.project;
    const other = found ? undefined : area(ownerId)?.area;
    const owner = found ?? other;
    return owner ? { kind: found ? 'project' as const : 'area' as const, id: owner.id, title: owner.title } : undefined;
  };
}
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
/** The Project or Area a role listing or change names, by ID or by a path it has had, and whether it is a folder Area; none when GTD has neither. */
export function roleTarget({ project, area }: { project(ref: Ref): { project: { id: string } } | undefined;
  area(ref: Ref): { area: { id: string; folder?: unknown } } | undefined }) {
  return (target: Ref & { kind: 'project' | 'area' }) => {
    const owner = target.kind === 'project' ? project(target)?.project : area(target)?.area;
    return owner && { id: owner.id, folder: 'folder' in owner && Boolean(owner.folder) };
  };
}
