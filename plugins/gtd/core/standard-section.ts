import { createHash } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';

/**
 * An Area's Standard as GTD keeps it: line feeds only, without blank lines at either end, as the Obsidian plugin's
 * section reader returns it and its writer stores it.
 */
export const standardText = (text: string) => text.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');

type Heading = { start: number; end: number; depth: number; title: string; level: number };
const maxBytes = 64 * 1024, maxNodes = 20000;
type Node = { type: string; value?: string; depth?: number; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } };
function walk(node: Node, visit: (node: Node, level: number) => void, level = 0) {
  if (level > 64) throw new Error('parser_limit');
  visit(node, level);
  for (const child of node.children ?? []) walk(child, visit, level + 1);
}
const textOf = (node: Node): string => node.value ?? (node.children ?? []).map(textOf).join('');

/**
 * Every heading in a note, as the Obsidian plugin's note parser finds them: Obsidian comments and HTML regions are
 * masked first, and `level` is how deeply the heading is nested (1 for a heading at the top of the note).
 */
function headings(note: string) {
  if (Buffer.byteLength(note) > maxBytes) throw new Error('parser_limit');
  const forbidden: [number, number][] = [], html: { start: number; end: number; value: string }[] = [];
  let nodes = 0;
  walk(fromMarkdown(note) as Node, node => {
    if (++nodes > maxNodes) throw new Error('parser_limit');
    if (!['code', 'inlineCode', 'html'].includes(node.type)) return;
    forbidden.push([node.position!.start.offset!, node.position!.end.offset!]);
    if (node.type === 'html') html.push({ start: node.position!.start.offset!, end: node.position!.end.offset!, value: node.value! });
  });
  const chars = note.split('');
  const inCode = (at: number) => forbidden.some(([start, end]) => at >= start && at < end);
  for (let at = 0; at < note.length - 1; at++) if (note.slice(at, at + 2) === '%%' && note[at - 1] !== '\\' && !inCode(at)) {
    const close = note.indexOf('%%', at + 2), end = close < 0 ? note.length : close + 2;
    for (let i = at; i < end; i++) if (chars[i] !== '\r' && chars[i] !== '\n') chars[i] = ' ';
    at = end - 1;
  }
  const stack: { tag: string; start: number }[] = [], ranges = html.map(({ start, end }) => ({ start, end }));
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  for (const region of html) {
    const opening = /^<([A-Za-z][A-Za-z0-9-]*)(?:\s[^>]*)?>$/.exec(region.value), closing = /^<\/([A-Za-z][A-Za-z0-9-]*)\s*>$/.exec(region.value);
    if (opening && !voidTags.has(opening[1].toLowerCase()) && !region.value.endsWith('/>')) {
      if (stack.length >= 64) throw new Error('parser_limit');
      stack.push({ tag: opening[1].toLowerCase(), start: region.start });
    } else if (closing) {
      let index = stack.length - 1;
      while (index >= 0 && stack[index].tag !== closing[1].toLowerCase()) index--;
      if (index >= 0) { ranges.push({ start: stack[index].start, end: region.end }); stack.splice(index); }
    }
  }
  for (const item of stack) ranges.push({ start: item.start, end: note.length });
  for (const { start, end } of ranges) for (let at = start; at < end; at++) if (chars[at] !== '\r' && chars[at] !== '\n') chars[at] = ' ';
  const found: Heading[] = [];
  nodes = 0;
  walk(fromMarkdown(chars.join('')) as Node, (node, level) => {
    if (++nodes > maxNodes) throw new Error('parser_limit');
    if (node.type === 'heading' && node.position)
      found.push({ start: node.position.start.offset!, end: node.position.end.offset!, depth: node.depth!, title: textOf(node), level });
  });
  return found;
}

const named = (list: Heading[], title: string) => list.filter(item => item.title.toLocaleLowerCase('und') === title.toLocaleLowerCase('und'));
/** The text of the note's single level-two top-level section with this heading, or why it cannot be read exactly. */
function section(note: string, all: Heading[], title: string) {
  const top = all.filter(item => item.level === 1);
  const matches = named(top, title).filter(item => item.depth === 2);
  if (matches.length !== 1 || named(all, title).length !== 1) return undefined;
  const [match] = matches;
  const newline = note.indexOf('\n', match.end);
  const start = newline < 0 ? note.length : newline + 1;
  const next = top.find(item => item.start > match.start && item.depth <= match.depth);
  const end = next ? (next.start === 0 ? 0 : note.lastIndexOf('\n', next.start - 1) + 1) : note.length;
  return standardText(note.slice(start, end));
}

/** Sections of an Area note GTD reads by heading. A Standard must not add a second heading with any of these names. */
const ownSections = ['Standard', 'TODO', 'Relationships'];
const after = '- [ ] An action.';
/**
 * Whether the Obsidian plugin's section writer would refuse to store this Standard in an Area note, or GTD could then
 * not read it, its TODO section or its Relationships table back exactly. The Standard is written between two other
 * sections, where a draft that escapes its section would show. Returns the refusal, or `null` when it can be saved.
 */
export function standardRefusal(text: string): 'invalid_section' | null {
  const draft = standardText(text);
  if (draft.length > 16000) return 'invalid_section';
  const note = `## Relationships\n\n## Standard\n\n${draft ? draft + '\n\n' : ''}## TODO\n\n${after}\n`;
  try {
    const all = headings(note);
    if (ownSections.some(title => named(all, title).length !== 1)) return 'invalid_section';
    return section(note, all, 'Standard') === draft && section(note, all, 'TODO') === after ? null : 'invalid_section';
  } catch {
    return 'invalid_section';
  }
}

/** The rules GTD's Area Standards follow. */
export const standardRules = { standard: standardRefusal, normalize: standardText,
  digest: (value: string) => createHash('sha256').update(value).digest('hex') };
