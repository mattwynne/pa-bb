import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';
import { actionLine, actionTarget, actionText, editActionInput, type ActionStatus } from '../contract.ts';
import { actionContexts, splitActionContexts, withActionContexts } from './contexts.ts';

const actionIdentity = actionTarget.extend({
  line: actionLine,
  version: z.string().regex(/^[a-f0-9]{64}$/),
});
const addAction = actionTarget.extend({ text: actionText, contexts: actionContexts.optional() });
export const actionInputs = { list: actionTarget, add: addAction, edit: editActionInput, delete: actionIdentity };
export const actionToolNames = ['gtd_list_actions', 'gtd_add_action', 'gtd_edit_action', 'gtd_delete_action'] as const;
export type ActionTarget = z.infer<typeof actionTarget>;
export type ActionChange =
  | ({ operation: 'add'; version?: string } & z.infer<typeof addAction>)
  | ({ operation: 'edit' } & z.infer<typeof editActionInput>)
  | ({ operation: 'delete' } & z.infer<typeof actionIdentity>);
type SectionChange = { operation: 'add'; text: string; contexts?: string[] }
  | { operation: 'edit'; line: number; text?: string; contexts?: string[]; status?: ActionStatus; complete?: boolean }
  | { operation: 'delete'; line: number };

export const actionMarkers: Record<ActionStatus, string> = { todo: ' ', in_progress: '/', done: 'x' };
type Action = { line: number; text: string; status: ActionStatus; complete: boolean };
type ActionSpan = { action: Action; itemStart: number; itemEnd: number; markerStart: number; textStart: number; lineEnd: number };

export function actionSpans(section: string) {
  const spans: ActionSpan[] = [];
  const tree = fromMarkdown(section);
  const nodes = [...tree.children];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (node.type === 'listItem' && node.children[0]?.type === 'paragraph') {
      const paragraph = node.children[0].position;
      const markerStart = paragraph?.start.offset;
      const itemStart = node.position?.start.offset;
      const itemEnd = node.position?.end.offset;
      if (paragraph && markerStart !== undefined && itemStart !== undefined && itemEnd !== undefined) {
        const end = section.indexOf('\n', markerStart);
        const lineEnd = end === -1 ? section.length : end - Number(section[end - 1] === '\r');
        const match = /^\[([^\]\r\n])\][ \t]+(\S.*)$/u.exec(section.slice(markerStart, lineEnd));
        if (match) {
          const state = match[1] === '/' ? 'in_progress' : match[1].trim() ? 'done' : 'todo';
          spans.push({
            action: { line: paragraph.start.line, text: match[2].trimEnd(), status: state, complete: state === 'done' },
            itemStart, itemEnd, markerStart, lineEnd, textStart: lineEnd - match[2].length,
          });
        }
      }
    }
    if ('children' in node && node.type !== 'blockquote') nodes.push(...node.children);
  }
  return spans.sort((left, right) => left.itemStart - right.itemStart);
}

export function listActions(section: string) {
  return actionSpans(section).map(span => span.action);
}

function startsOnTaskLine(section: string, { itemStart, markerStart }: ActionSpan) {
  return (itemStart === 0 || section[itemStart - 1] === '\n') &&
    /^(?:[-+*]|\d{1,9}[.)])[ \t]+$/u.test(section.slice(itemStart, markerStart));
}

export function actionLayout(section: string) {
  return actionSpans(section).map(span => ({ ...span.action, topLevel: startsOnTaskLine(section, span) }));
}

export function openActions(section: string, kind: ActionTarget['kind']) {
  let foundNext = false;
  return actionSpans(section).flatMap(span => {
    const { action } = span;
    if (action.status === 'done') return [];
    const next = kind === 'area' || (!foundNext && startsOnTaskLine(section, span));
    foundNext ||= next;
    return [{ line: action.line, text: action.text, status: action.status, next }];
  });
}

function actionItemBounds(section: string, span: ActionSpan) {
  const start = span.itemStart === 0 ? 0 : section.lastIndexOf('\n', span.itemStart - 1) + 1;
  const end = section.indexOf('\n', span.itemEnd);
  return { start, end };
}

export function actionItemSource(section: string, span: ActionSpan) {
  const { start, end } = actionItemBounds(section, span);
  return section.slice(start, end === -1 ? section.length : end - Number(section[end - 1] === '\r'));
}

function removeAction(section: string, span: ActionSpan) {
  const { start, end } = actionItemBounds(section, span);
  return section.slice(0, start) + section.slice(end === -1 ? section.length : end + 1);
}

export function prepareActionProject(section: string, line: number) {
  const span = actionSpans(section).find(span => span.action.line === line);
  if (!span) return { state: 'changed' } as const;
  if (span.itemEnd > span.lineEnd) return { state: 'has_details' } as const;
  return { state: 'ready', action: splitActionContexts(span.action.text).body, text: removeAction(section, span) } as const;
}

export function changeActions(section: string, change: SectionChange) {
  const newline = section.includes('\r\n') ? '\r\n' : '\n';
  if (change.operation === 'add') return { text: '- [ ] ' + withActionContexts(change.text, '', change.contexts) + (section ? newline + newline + section : '') };

  const spans = actionSpans(section);
  const span = spans.find(span => span.action.line === change.line);
  if (!span) return { reason: 'missing_action' as const };
  if (change.operation === 'delete') {
    if (spans.some(other => other.itemStart > span.itemStart && other.itemStart < span.itemEnd))
      return { reason: 'nested_actions' as const };
    return { text: removeAction(section, span) };
  }

  const state = change.status ?? (change.complete === undefined ? span.action.status : change.complete ? 'done' : 'todo');
  const marker = state === span.action.status ? section[span.markerStart + 1] : actionMarkers[state];
  const original = section.slice(span.textStart, span.lineEnd);
  const trailingSpace = original.slice(original.trimEnd().length);
  const text = change.text === undefined && change.contexts === undefined ? original
    : withActionContexts(change.text ?? splitActionContexts(original).body, original, change.contexts) + trailingSpace;
  return {
    previousStatus: state === 'done' && span.action.status !== 'done' ? span.action.status : undefined,
    text: section.slice(0, span.markerStart + 1) + marker + section.slice(span.markerStart + 2, span.textStart)
      + text + section.slice(span.lineEnd),
  };
}
