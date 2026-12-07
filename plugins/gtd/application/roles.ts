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
