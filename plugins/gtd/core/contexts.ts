import { z } from 'zod';

export const contextsFolder = 'Contexts';
export const contextName = z.string().min(1).max(240).refine(name =>
  name === name.trim() && !name.startsWith('.') && !/[/\\[\]#|\^%<>:\u0000-\u001f\u007f]/u.test(name));
export const actionContexts = z.array(contextName).max(100);
export const contextColor = z.string().regex(/^#[0-9a-f]{6}$/i);
export const contextFilters = z.array(contextName.nullable()).max(101);
export function matchesActionContexts(names: string[], selected: readonly (string | null)[]) {
  return !selected.length || selected.some(context => context === null ? !names.length : names.includes(context));
}

// Recognize only trailing, path-qualified links. Links in the action body
// and links to other folders are ordinary task text.
export function splitActionContexts(text: string) {
  let body = text.trimEnd();
  const links: { name: string; suffix: string }[] = [];
  for (;;) {
    const match = /[ \t]+\[\[Contexts\/([^\[\]\r\n|]+)(?:\|[^\[\]\r\n]+)?\]\]$/u.exec(body);
    if (!match || !contextName.safeParse(match[1]).success || !body.slice(0, match.index).trim()) break;
    links.unshift({ name: match[1], suffix: match[0] });
    body = body.slice(0, match.index);
  }
  return { body, links, names: [...new Set(links.map(link => link.name))] };
}

export function withActionContexts(text: string, existing: string, contexts?: string[]) {
  const previous = splitActionContexts(existing);
  const draft = splitActionContexts(text);
  if (contexts === undefined) return draft.links.length ? text : text + previous.links.map(link => link.suffix).join('');
  const existingLinks = new Map(previous.links.map(link => [link.name, link.suffix]));
  return draft.body + [...new Set(contexts)]
    .map(name => existingLinks.get(name) ?? ` [[${contextsFolder}/${name}]]`).join('');
}
