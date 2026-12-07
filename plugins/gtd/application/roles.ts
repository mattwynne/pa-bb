export type Role = { personId: string; role: string };
export type RoleChange = { personId: string } & ({ operation: 'remove' } | { operation: 'set'; role: string });

export function changeRoles(current: readonly Role[], changes: readonly RoleChange[]) {
  const byPerson = new Map(current.map(row => [row.personId, row]));
  let changed = false;
  for (const change of changes) {
    if (change.operation === 'remove') {
      changed = byPerson.delete(change.personId) || changed;
    } else if (byPerson.get(change.personId)?.role !== change.role) {
      byPerson.set(change.personId, { personId: change.personId, role: change.role });
      changed = true;
    }
  }
  return changed ? [...byPerson.values()] : null;
}

// Only changed cells carry an edit. Missing rows in a complete table carry removals.
export function roleChanges(baseline: readonly Role[], observed: readonly Role[]): RoleChange[] {
  const before = new Map(baseline.map(row => [row.personId, row.role]));
  const after = new Set(observed.map(row => row.personId));
  return [
    ...baseline.filter(row => !after.has(row.personId)).map(({ personId }) => ({ personId, operation: 'remove' as const })),
    ...observed.filter(row => before.get(row.personId) !== row.role).map(row => ({ ...row, operation: 'set' as const })),
  ];
}
