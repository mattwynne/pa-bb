export const bothLibraries = 'both';

export type PhotoLibrary = { id: string; name: string; kind: 'personal' | 'shared' };

export function combinedLibraries(libraries: PhotoLibrary[]) {
  const personal = libraries.find(library => library.kind === 'personal');
  const shared = libraries.find(library => library.kind === 'shared');
  return personal && shared && libraries.length === 2 ? [personal, shared] as const : null;
}
