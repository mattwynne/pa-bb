export type ProjectValues = {
  title: string;
  status: 'active' | 'deferred' | 'someday' | 'done';
  areaIds: string[];
  deferUntil: string | null;
};

export type AreaValues = { title: string };
export type PersonValues = { name: string; organization?: string; email?: string; bio?: string };
export type ContextValues = { name: string; color?: string };

export type ProjectCommand =
  | { kind: 'assign'; areaIds: string[] }
  | { kind: 'rename'; title: string }
  | { kind: 'move'; status: ProjectValues['status'] }
  | { kind: 'defer'; date: string }
  | { kind: 'reactivate' };

export function changeProject(current: ProjectValues, command: ProjectCommand): ProjectValues {
  switch (command.kind) {
    case 'assign': return { ...current, areaIds: command.areaIds };
    case 'rename': return { ...current, title: command.title };
    case 'move': return { ...current, status: command.status };
    case 'defer': return { ...current, status: 'deferred', deferUntil: command.date };
    case 'reactivate': return { ...current, status: 'active', deferUntil: null };
  }
}

export function observeProject(current: ProjectValues, baseline: ProjectValues, observed: ProjectValues): ProjectValues {
  return {
    title: observed.title === baseline.title ? current.title : observed.title,
    status: observed.status === baseline.status ? current.status : observed.status,
    areaIds: sameAreas(observed.areaIds, baseline.areaIds) ? current.areaIds : observed.areaIds,
    deferUntil: observed.deferUntil === baseline.deferUntil ? current.deferUntil : observed.deferUntil,
  };
}

export function sameAreas(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export function observePerson(current: PersonValues, baseline: PersonValues, observed: PersonValues): PersonValues {
  return {
    name: observed.name === baseline.name ? current.name : observed.name,
    organization: observed.organization === baseline.organization ? current.organization : observed.organization,
    email: observed.email === baseline.email ? current.email : observed.email,
    bio: observed.bio === baseline.bio ? current.bio : observed.bio,
  };
}

// Contexts have only verified observations in this cohort.
export function observeContext({ name, color }: Readonly<ContextValues>): ContextValues {
  return color === undefined ? { name } : { name, color };
}

export function projectEffectSuperseded(before: ProjectValues, after: ProjectValues, current: ProjectValues) {
  return before.title !== after.title && current.title !== after.title ||
    before.status !== after.status && current.status !== after.status ||
    !sameAreas(before.areaIds, after.areaIds) && !sameAreas(current.areaIds, after.areaIds) ||
    before.deferUntil !== after.deferUntil && current.deferUntil !== after.deferUntil;
}
