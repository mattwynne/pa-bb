import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { fromMarkdown } from 'mdast-util-from-markdown';

/**
 * How the stand-in reads and edits a note's text, reimplementing the Obsidian plugin's rules (Plan 070): its properties,
 * headings, sections, first open task and the layout of a section it writes. `test/obsidian-agreement.test.ts` checks
 * each rule against the real plugin. A form these rules do not model throws `StandInLimit`, which fails the scenario
 * outright rather than coming back as a refusal GTD would handle.
 */
export class StandInLimit extends Error {
  constructor(form: string) {
    super(`The stand-in Obsidian does not model ${form}: extend features/support/obsidian-stand-in-notes.ts, with an agreement case (Plan 070)`);
    this.name = 'StandInLimit';
  }
}
/** The Obsidian plugin's refusals, as GTD receives them: the category names the rule, the message is the plugin's own. */
export class Refusal extends Error { constructor(readonly category: string, message = reread) { super(message); } }
const reread = 'Check source status and reread the note before preparing a change.';
export const syncConflictMessage = 'This note has an unresolved sync conflict, so it is not missing. Run obsidian_status with this vaultId and path to inspect it. Read either version with selector and the status token, or resolve the conflict.';
/** A refusal as BB delivers it to the calling plugin. */
export const delivered = (refusal: Refusal) => new experimental_PluginRpcCallError({ code: 'handler_error', message: refusal.message });

// ---- Properties: a subset of YAML, as the Obsidian plugin reads it ----

type Value = string | number | boolean | null | Array<string | number | boolean | null>;
type Entry = { key: string; start: number; valueStart: number; valueEnd: number; end: number };
export type Header = { start: number; end: number; closeEnd: number; present: boolean; valid: boolean; properties: Record<string, Value>; entries: Entry[] };

const invalid = (start: number, end: number, closeEnd: number): Header => ({ start, end, closeEnd, present: true, valid: false, properties: {}, entries: [] });
/** The note's frontmatter: absent, valid with its properties, or one the plugin refuses. */
export function header(text: string): Header {
  const open = /^(?:﻿)?---\r?\n/.exec(text);
  if (!open) return { start: 0, end: 0, closeEnd: 0, present: false, valid: true, properties: {}, entries: [] };
  const close = /^---[ \t]*\r?$/gm; close.lastIndex = open[0].length; const found = close.exec(text);
  if (!found) return { ...invalid(open[0].length, text.length, text.length), closeEnd: text.length };
  const start = open[0].length, end = found.index;
  const closeEnd = found.index + found[0].length + (text[found.index + found[0].length] === '\n' ? 1 : 0);
  const properties: Record<string, Value> = {}, entries: Entry[] = [];
  const lines: Array<{ at: number; text: string; next: number }> = [];
  for (let at = start; at < end;) {
    const newline = text.indexOf('\n', at);
    const next = newline < 0 || newline >= end ? end : newline + 1;
    lines.push({ at, text: text.slice(at, next).replace(/\r?\n$/, ''), next });
    at = next;
  }
  try {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.text.trim() || /^\s*#/.test(line.text)) continue;
      if (/^\s/.test(line.text)) throw new Fault('unmodelled', 'an indented frontmatter line that is not a list item');
      const pair = /^([A-Za-z0-9_][A-Za-z0-9_\- .]*?|"[^"\\]*")[ \t]*:(?:[ \t]+(.*?))?[ \t]*$/.exec(line.text);
      if (!pair) {
        // A quoted line with no key after it is not YAML; a quoted key in another form is not modelled.
        if (/^['"]/.test(line.text) && !/^[ \t]*:/.test(line.text.slice(Math.max(0, closingEnd(line.text))))) throw new Fault('invalid', '');
        if (/^['"]|^\?\s|^[{[]/.test(line.text)) throw new Fault('unmodelled', 'a frontmatter key in this form');
        throw new Fault('invalid', '');
      }
      const key = pair[1]!.startsWith('"') ? pair[1]!.slice(1, -1) : pair[1]!;
      if (Object.hasOwn(properties, key)) throw new Fault('invalid', '');
      const raw = pair[2] ?? '';
      const valueAt = line.at + (raw ? line.text.lastIndexOf(raw, line.text.length) : line.text.length);
      const items: Array<{ at: number; next: number; text: string }> = [];
      // List items, with blank and comment lines between them as YAML allows.
      for (let j = i + 1; lines[j]; j++) {
        if (!lines[j]!.text.trim() || /^\s*#/.test(lines[j]!.text)) continue;
        if (!/^\s*-(?:\s|$)/.test(lines[j]!.text)) break;
        items.push(lines[j]!);
        i = j;
      }
      // A value on the line after its key, indented, as the plugin writes one over a list: one line only.
      let below: { at: number; next: number; text: string } | undefined;
      if (!raw && !items.length && lines[i + 1] && /^\s+\S/.test(lines[i + 1]!.text) && !/^\s*#/.test(lines[i + 1]!.text)) below = lines[++i];
      while (lines[i + 1] && !lines[i + 1]!.text.trim()) i++;
      if (lines[i + 1] && /^\s/.test(lines[i + 1]!.text) && !/^\s*#/.test(lines[i + 1]!.text))
        throw new Fault('unmodelled', 'a value continued over several lines');
      if (below) {
        const text = below.text.trim();
        properties[key] = scalarOrComment(text);
        const start = below.at + below.text.indexOf(text.charAt(0));
        entries.push({ key, start: line.at, valueStart: start, valueEnd: start + valueText(text).length, end: below.next });
        continue;
      }
      const value = scalarOrComment(raw);
      if (items.length) {
        if (value !== null || (raw && !raw.startsWith('#'))) throw new Fault('invalid', '');
        properties[key] = items.map(item => {
          const itemValue = item.text.replace(/^\s*-\s?/, '');
          const parsed = scalarOrComment(itemValue.trim());
          if (Array.isArray(parsed)) throw new Fault('invalid', '');
          return parsed;
        });
        const first = items[0]!, last = items.at(-1)!;
        // The list's value runs to the end of its last item's line, a comment there included, as the plugin replaces it.
        entries.push({ key, start: line.at, valueStart: first.at + first.text.indexOf('-'), valueEnd: last.at + last.text.trimEnd().length, end: last.next });
      } else {
        properties[key] = value;
        const valueEnd = raw ? valueAt + valueText(raw).length : valueAt;
        entries.push({ key, start: line.at, valueStart: valueAt, valueEnd, end: line.next });
      }
    }
    validate(properties, true);
  } catch (error) {
    if (error instanceof Fault && error.kind === 'unmodelled') throw new StandInLimit(error.form);
    if (error instanceof Fault || error instanceof Refusal) return invalid(start, end, closeEnd);
    throw error;
  }
  return { start, end, closeEnd, present: true, valid: true, properties, entries };
}
class Fault extends Error { constructor(readonly kind: 'invalid' | 'unmodelled', readonly form: string) { super(form); } }
/** The value's own text, without a trailing comment. A `#` inside quotes or a flow list is part of the value. */
function valueText(raw: string) {
  if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('[')) {
    const end = closingEnd(raw);
    if (end < 0) return raw.trimEnd();
    const rest = raw.slice(end);
    if (rest.trim() && !/^[ \t]+#/.test(rest)) throw new Fault('invalid', '');
    return raw.slice(0, end);
  }
  return raw.replace(/(^|[ \t]+)#.*$/, '').trimEnd();
}
/** Where a quoted value or flow list that opens `raw` closes, quotes respected; -1 when it does not close. */
function closingEnd(raw: string) {
  let depth = 0, quote = '';
  for (let at = 0; at < raw.length; at++) {
    const c = raw[at]!;
    if (quote === '"') { if (c === '\\') at++; else if (c === '"') { quote = ''; if (!depth) return at + 1; } continue; }
    if (quote === "'") {
      if (c === "'" && raw[at + 1] === "'") at++;
      else if (c === "'") { quote = ''; if (!depth) return at + 1; }
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return at + 1;
  }
  return -1;
}
function scalarOrComment(raw: string): Value {
  const text = valueText(raw);
  if (!text) return null;
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) throw new Fault('invalid', '');
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = []; let quote = '', depth = 0, current = '';
    for (const char of inner) {
      if (quote) { if (char === quote) quote = ''; current += char; continue; }
      if (char === '"' || char === "'") quote = char;
      if (char === '[' || char === '{') depth++;
      if (char === ']' || char === '}') depth--;
      if (char === ',' && depth === 0) { items.push(current.trim()); current = ''; continue; }
      current += char;
    }
    if (quote || depth) throw new Fault('invalid', '');
    items.push(current.trim());
    // A list inside a list, as YAML reads a bare [[link]]: the plugin refuses the note.
    if (items.some(item => item.startsWith('[') || item.startsWith('{'))) throw new Fault('invalid', '');
    return items.map(item => { const value = scalar(item); if (Array.isArray(value)) throw new Fault('invalid', ''); return value; });
  }
  return scalar(text);
}
function scalar(text: string): Value {
  if (text.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(text)) throw new Fault('invalid', '');
    if (/\\[^"\\/nt]/.test(text)) throw new Fault('unmodelled', 'a double-quoted escape other than \\" \\\\ \\n \\t');
    return JSON.parse(text);
  }
  if (text.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(text)) throw new Fault('invalid', '');
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith('{')) throw new Fault('invalid', '');
  if (/^[&*!|>%@`]/.test(text)) throw new Fault('unmodelled', 'a YAML anchor, alias, tag, block scalar or reserved indicator');
  if (/:(?:\s|$)/.test(text)) throw new Fault('invalid', '');
  if (/^(?:null|Null|NULL|~)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^[-+]?[0-9]+$/.test(text)) return Number(text);
  if (/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/.test(text)) return Number(text);
  if (/^(?:0o[0-7]+|0x[0-9a-fA-F]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/.test(text)) throw new Fault('unmodelled', 'an octal, hexadecimal, infinite or NaN number');
  return text;
}
const validTag = (tag: string) => !!tag && /^[\p{L}\p{N}\p{M}\p{S}_\-/]+$/u.test(tag) && /[^\p{N}]/u.test(tag) && !tag.includes('//') && !tag.startsWith('/') && !tag.endsWith('/');
/** The plugin's checks on property values, read or written. */
function validate(properties: Record<string, unknown>, reading = false) {
  for (const [key, value] of Object.entries(properties)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key) || !key || /[\r\n\x00]/.test(key)) throw new Refusal('properties_unsupported');
    const plain = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
    if (!plain(value) && !(Array.isArray(value) && value.length <= 256 && value.every(plain))) throw new Refusal('properties_unsupported');
    if (['tags', 'aliases', 'cssclasses'].includes(key) && !(Array.isArray(value) && value.every(v => typeof v === 'string'))) throw new Refusal('properties_unsupported');
    if (key === 'tags' && (value as string[]).some(v => !validTag(v.replace(/^#/, '')))) throw new Refusal('properties_unsupported');
    if (reading && key === 'defer-until') continue;
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) {
      const date = value.slice(0, 10); const parsed = new Date(date + 'T00:00:00Z');
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || (value.length > 10 &&
        !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.test(value)))
        throw new Refusal('properties_unsupported');
    }
  }
}
/** The note's properties, or the plugin's refusal of a note whose frontmatter it cannot read. */
export function properties(text: string) {
  const h = header(text);
  if (!h.valid) throw new Refusal('properties_unsupported');
  return h.properties;
}
/** The note with properties set and removed, as the plugin writes them: only the named lines change, new ones last. */
export function writeProperties(text: string, input: { set: Record<string, unknown>; remove: string[] }) {
  const h = header(text);
  if (!h.valid) throw new Refusal('properties_unsupported');
  validate(input.set);
  if (Object.keys(input.set).some(key => input.remove.includes(key)) || new Set(input.remove).size !== input.remove.length) throw new Refusal('ambiguous_edit');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const line = (key: string, value: unknown) => `${/^[A-Za-z_][\w-]*$/.test(key) ? key : JSON.stringify(key)}: ${JSON.stringify(value)}${eol}`;
  if (!h.present) return Object.keys(input.set).length ? `---${eol}${Object.entries(input.set).map(([key, value]) => line(key, value)).join('')}---${eol}${text}` : text;
  const changes: Array<{ start: number; end: number; value: string }> = [];
  const remaining = new Map(Object.entries(input.set));
  for (const entry of h.entries) {
    if (input.remove.includes(entry.key)) changes.push({ start: entry.start, end: entry.end, value: '' });
    else if (remaining.has(entry.key)) {
      if (entry.valueStart === entry.valueEnd) throw new StandInLimit('setting a property whose value is empty');
      changes.push({ start: entry.valueStart, end: entry.valueEnd, value: JSON.stringify(remaining.get(entry.key)) });
      remaining.delete(entry.key);
    }
  }
  if (remaining.size) changes.push({ start: h.end, end: h.end, value: [...remaining].map(([key, value]) => line(key, value)).join('') });
  let next = text;
  for (const change of changes.sort((a, b) => b.start - a.start)) next = next.slice(0, change.start) + change.value + next.slice(change.end);
  if (!header(next).valid) throw new Refusal('properties_unsupported');
  return next;
}

// ---- Headings, sections and tasks, as the plugin finds them ----

type Heading = { start: number; end: number; title: string; depth: number };
type Task = { start: number; end: number; text: string; complete: boolean };
type Parsed = { headings: Heading[]; tasks: Task[]; propertiesValid: boolean };
const MAX_BYTES = 64 * 1024;
const textOf = (node: any): string => node.value ?? (node.children ?? []).map(textOf).join('');
function walk(node: any, visit: (node: any, depth: number) => void, depth = 0) {
  visit(node, depth);
  for (const child of node.children ?? []) walk(child, visit, depth + 1);
}
/** Headings and tasks; `section` counts only headings at the top level, not in lists or quotes. */
function parse(text: string, purpose?: 'section'): Parsed {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new StandInLimit('a note over 64 KiB');
  const h = header(text);
  let masked = text.slice(0, h.closeEnd).replace(/[^\r\n]/g, ' ') + text.slice(h.closeEnd);
  if (purpose === 'section' && masked.startsWith('\uFEFF')) masked = ' ' + masked.slice(1);
  // The photo block's comment is the one HTML the stand-in models: the plugin masks HTML before it reads headings.
  masked = masked.replace(/<!-- GTD person avatar -->/g, match => ' '.repeat(match.length));
  const root = fromMarkdown(masked);
  const code: Array<[number, number]> = [];
  walk(root, node => {
    if (node.type === 'html') throw new StandInLimit('HTML in a note it reads sections of');
    if (['code', 'inlineCode'].includes(node.type)) code.push([node.position.start.offset, node.position.end.offset]);
  });
  for (let at = masked.indexOf('%%'); at >= 0; at = masked.indexOf('%%', at + 2))
    if (!code.some(([start, end]) => at >= start && at < end)) throw new StandInLimit('an Obsidian %% comment');
  const parsed: Parsed = { headings: [], tasks: [], propertiesValid: h.valid };
  walk(root, (node, depth) => {
    if (!node.position) return;
    const start = node.position.start.offset, end = node.position.end.offset;
    if (node.type === 'heading' && (purpose !== 'section' || depth === 1)) parsed.headings.push({ start, end, title: textOf(node), depth: node.depth });
    if (node.type === 'listItem' && node.children?.[0]?.type === 'paragraph') {
      const paragraph = node.children[0]; const offset = paragraph.position.start.offset;
      const match = /^\[([^\]\r\n])\][ \t]+([^\r\n]*)/u.exec(masked.slice(offset, paragraph.position.end.offset));
      if (match) parsed.tasks.push({ start: offset, end: offset + match[0].length, complete: match[1] !== '/' && match[1]!.trim() !== '',
        text: text.slice(offset + match[0].length - match[2]!.length, offset + match[0].length) });
    }
  });
  return parsed;
}
const withoutBlankEdges = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
const lineStart = (text: string, offset: number) => offset === 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1;
export const noteNewline = (note: string) => /\r\n|\n/.exec(note)?.[0] === '\r\n' ? '\r\n' as const : '\n' as const;
function sectionRange(note: string, heading: string, { headings, propertiesValid }: Parsed, depth?: number) {
  if (!propertiesValid) throw new Refusal('properties_unsupported');
  const normalized = heading.toLocaleLowerCase('und');
  const matches = headings.filter(item => (depth === undefined || item.depth === depth) && item.title.toLocaleLowerCase('und') === normalized);
  if (matches.length > 1) throw new Refusal('ambiguous_link', 'Keep one matching heading in the Obsidian note.');
  const match = matches[0];
  if (!match) return null;
  const newline = note.indexOf('\n', match.end);
  const start = newline < 0 ? note.length : newline + 1;
  const next = headings.find(item => item.start > match.start && item.depth <= match.depth);
  return { headingStart: lineStart(note, match.start), start, end: next ? lineStart(note, next.start) : note.length };
}
/** A section's text, without blank lines at its edges; '' when the note has no such heading. */
export function noteSection(note: string, heading: string, depth?: number) {
  const range = sectionRange(note, heading, parse(note, 'section'), depth);
  return { text: range ? withoutBlankEdges(note.slice(range.start, range.end)) : '', range };
}
/** A level-two section as a checked read gives it, with the note's newline, or its proven absence. */
export function checkedNoteSection(note: string, heading: string) {
  const sectionNewline = noteNewline(note);
  const semantic = sectionRange(note, heading, parse(note));
  const section = noteSection(note, heading, 2);
  if (semantic || section.range) {
    if (!section.range || section.text.length > 16000) throw new Refusal('invalid_section');
    return { section: section.text, sectionNewline };
  }
  replaceNoteSection(note, heading, 'Section evidence.', 2);
  return { section: '', sectionMissing: true as const, sectionNewline };
}
/** The text of a level-two section's first open task that is not nested, or null. */
export function firstSectionTask(note: string, heading: string) {
  const parsed = parse(note, 'section');
  const range = sectionRange(note, heading, parsed, 2);
  if (!range) return null;
  const task = parsed.tasks.find(task => !task.complete && !!task.text.trim() && task.start >= range.start && task.end <= range.end &&
    /^(?:[-+*]|\d{1,9}[.)])[ \t]+$/.test(note.slice(lineStart(note, task.start), task.start)));
  return task?.text.trim() ?? null;
}
function todoSection(note: string) {
  if (!sectionRange(note, 'TODO', parse(note))) return null;
  const range = sectionRange(note, 'TODO', parse(note, 'section'), 2);
  if (!range) throw new Refusal('invalid_section');
  return range;
}
/** The note with a section replaced or appended, as the plugin writes it, or its refusal of a draft that escapes the section. */
export function replaceNoteSection(note: string, heading: string, draft: string, depth?: 2, preserveTodo?: boolean) {
  const section = noteSection(note, heading, depth);
  const todo = preserveTodo ? todoSection(note) : null;
  const newline = noteNewline(note);
  const text = withoutBlankEdges(draft.replace(/\r\n?/g, '\n')).replace(/\n/g, newline);
  if (section.text === text) return note;
  const leadingBreak = note && !note.endsWith('\n') ? newline : '';
  const appendAfterTodo = !section.range && todo?.end === note.length;
  let next: string;
  if (section.range) {
    const { start, end } = section.range;
    next = note.slice(0, start) + (start === note.length ? leadingBreak : '') + newline + (text ? text + newline + newline : '') + note.slice(end);
  } else next = note + leadingBreak + (note && !appendAfterTodo ? newline : '') + '## ' + heading + newline + newline + text + newline;
  if (noteSection(next, heading, depth).text !== text) throw new Refusal('invalid_section');
  if (!preserveTodo) return next;
  const projected = todoSection(next);
  if (!todo && !projected) return next;
  if (todo && projected) {
    const { start, end } = section.range ?? { start: note.length, end: note.length };
    const expectedHeading = todo.headingStart >= end ? todo.headingStart + next.length - note.length : todo.headingStart;
    const expectedTodo = note.slice(todo.headingStart, todo.end) + (appendAfterTodo ? leadingBreak : '');
    if ((todo.end <= start || todo.headingStart >= end) && projected.headingStart === expectedHeading &&
      next.slice(projected.headingStart, projected.end) === expectedTodo) return next;
  }
  throw new Refusal('invalid_section');
}

// ---- People notes: the bio and the photo block GTD saves ----

const managed = /<!-- GTD person avatar -->\r?\n!\[Avatar\]\(<\.\/([^>\r\n]+)>\)(?:\r?\n\[Photo source\]\(<([^>\r\n]+)>\))?/g;
const managedAvatar = (text: string) => [...text.matchAll(managed)].at(-1);
/** A People note's bio: its level-two Bio section up to the photo block, or a legacy `bio` property. */
export function personBio(text: string, legacy: unknown) {
  let body: string | undefined;
  try {
    const section = noteSection(text, 'Bio', 2);
    const avatar = section.range && managedAvatar(text);
    body = section.range && avatar && avatar.index! >= section.range.start && avatar.index! < section.range.end
      ? text.slice(section.range.start, avatar.index).trim() : section.text.trim();
  } catch (error) {
    if (!(error instanceof Refusal) || !['ambiguous_link', 'properties_unsupported'].includes(error.category)) throw error;
  }
  return body || (typeof legacy === 'string' ? legacy : undefined);
}
/** The photo the note's managed block names, and its source page. */
export function avatarOf(text: string) {
  const found = managedAvatar(text);
  return found ? { file: found[1]!, source: found[2]?.replaceAll('&amp;', '&') } : undefined;
}
/** The note with its photo block written or replaced, as the plugin writes it. */
export function avatarEdit(text: string, filename: string, source?: string) {
  const newline = text.match(/\r?\n/)?.[0] ?? '\n';
  const previous = managedAvatar(text);
  const sourceLink = source?.replaceAll('&', '&amp;') ?? (previous?.[1] === filename ? previous[2] : undefined);
  const afterBio = parse(text, 'section').headings.filter(heading => heading.depth <= 2).at(-1);
  const photoHeading = !previous && afterBio?.depth === 2 && afterBio.title.toLowerCase() === 'bio' ? ['## Photo', ''] : [];
  const block = [...photoHeading, '<!-- GTD person avatar -->', `![Avatar](<./${filename}>)`, ...(sourceLink ? [`[Photo source](<${sourceLink}>)`] : [])].join(newline);
  return previous ? text.slice(0, previous.index) + block + text.slice(previous.index! + previous[0].length)
    : text + (text ? (text.endsWith('\n') ? newline : newline + newline) : '') + block + newline;
}
