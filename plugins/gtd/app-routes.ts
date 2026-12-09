import { reference } from './contract.ts';

type RecordRef = { source: string; id: string };
export type PanelPath = 'areas' | 'projects';
type RecordPanel = PanelPath | 'people';
export type Destination = { panel: RecordPanel | 'actions' | 'history' | 'obsidian'; subPath?: string };
export const areasIndex: Destination = { panel: 'areas' };
export const actionsIndex: Destination = { panel: 'actions' };
export const historyIndex: Destination = { panel: 'history' };
export const inStepIndex: Destination = { panel: 'obsidian' };
export const peopleIndex: Destination = { panel: 'people' };
export const unassignedArea: Destination = { panel: 'areas', subPath: 'unassigned' };

export function recordDestination(panel: RecordPanel, source: string, id: string): Destination & { subPath: string } {
  // Keep a vault ID and record ID together. Keep the pair in one URL-safe
  // segment so slashes, percent escapes and Unicode survive BB's router.
  const bytes = new TextEncoder().encode(JSON.stringify([source, id]));
  const subPath = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return { panel, subPath };
}

export function panelHref({ panel, subPath }: Destination) {
  return `/plugins/gtd/${panel}${subPath ? `/${subPath}` : ''}`;
}

/** The destination a same-app href from `panelHref` names. */
export function hrefDestination(href: string): Destination | undefined {
  const [, panel, subPath] = /^\/plugins\/gtd\/(areas|projects|people)\/([A-Za-z0-9_-]+)$/.exec(href) ?? [];
  return panel ? { panel: panel as RecordPanel, subPath } : undefined;
}

export function obsidianNoteHref(id: string, location?: { vault: string; root: string }) {
  if (!location || !id.endsWith('.md')) return undefined;
  const prefix = location.root ? `${location.root}/` : '';
  if (!id.startsWith(prefix)) return undefined;
  return `obsidian://open?vault=${encodeURIComponent(location.vault)}&file=${encodeURIComponent(id.slice(prefix.length))}`;
}

type Route = { kind: 'index' | 'unassigned' | 'invalid' } | { kind: 'area' | 'project' | 'person'; record: RecordRef };
export function readRoute(panel: RecordPanel, subPath: string): Route {
  if (!subPath) return { kind: 'index' };
  if (panel === 'areas' && subPath === unassignedArea.subPath) return { kind: 'unassigned' };
  if (/^[A-Za-z0-9_-]{1,12000}$/.test(subPath)) {
    try {
      const binary = atob(subPath.replaceAll('-', '+').replaceAll('_', '/'));
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0))));
      if (Array.isArray(value) && value.length === 2) {
        const record = reference.safeParse({ source: value[0], id: value[1] }).data;
        if (record) return { kind: panel === 'areas' ? 'area' : panel === 'projects' ? 'project' : 'person', record };
      }
    } catch {
      // Treat malformed bookmarks as unavailable pages.
    }
  }
  return { kind: 'invalid' };
}
