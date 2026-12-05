import { z } from 'zod';
import { contextsFolder, isNoteName, splitContextLinks } from './action-text.ts';

export { contextsFolder };
export const contextName = z.string().min(1).max(240).refine(isNoteName);
export const actionContexts = z.array(contextName).max(100);
export const contextColor = z.string().regex(/^#[0-9a-f]{6}$/i);
export const contextFilters = z.array(contextName.nullable()).max(101);
export function matchesActionContexts(names: string[], selected: readonly (string | null)[]) {
  return !selected.length || selected.some(context => context === null ? !names.length : names.includes(context));
}

export const splitActionContexts = splitContextLinks;

export function withActionContexts(text: string, existing: string, contexts?: string[]) {
  const previous = splitActionContexts(existing);
  const draft = splitActionContexts(text);
  if (contexts === undefined) return draft.links.length ? text : text + previous.links.map(link => link.suffix).join('');
  const existingLinks = new Map(previous.links.map(link => [link.name, link.suffix]));
  return draft.body + [...new Set(contexts)]
    .map(name => existingLinks.get(name) ?? ` [[${contextsFolder}/${name}]]`).join('');
}
