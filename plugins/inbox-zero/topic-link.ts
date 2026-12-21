import type { Target } from './gtd-matching.ts';

export function associationUrl(association: Target) {
  const bytes = new TextEncoder().encode(JSON.stringify([association.source, association.id]));
  const record = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return `/plugins/gtd/${association.kind === 'project' ? 'projects' : 'areas'}/${record}`;
}
