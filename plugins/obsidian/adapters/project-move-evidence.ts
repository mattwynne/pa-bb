import { posix } from 'node:path';
import { z } from 'zod';
import { VaultError, type NoteParser } from '../core/ports.ts';
import { externalLink, linkReference } from '../core/vault-links.ts';
import { digest, type LocalNotes } from './local-notes.ts';

export type MoveStep = { path: string; destination: string; kind: 'note' | 'folder' };
type Tree = Awaited<ReturnType<LocalNotes['projectMoveTree']>>;
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const key = (p: string) => p.normalize('NFC').toLocaleLowerCase('und');
const referenceKind = z.enum(['link', 'embed', 'frontmatter']);

function relocation(paths: ReadonlyMap<string, string>, step: MoveStep, rows: Tree['rows']) {
  const items = new Map(rows.map(row => [paths.get(row.path)!, row.kind]));
  const parent = posix.dirname(step.destination);
  if (items.get(step.path) !== (step.kind === 'note' ? 'file' : 'folder') ||
      [...items.keys()].some(path => key(path) === key(step.destination)) ||
      (parent !== '.' && items.get(parent) !== 'folder') ||
      step.destination.startsWith(step.path + '/')) throw new VaultError('conflict');
  const next = new Map([...paths].map(([original, current]) => [original,
    current === step.path || (step.kind === 'folder' && current.startsWith(step.path + '/'))
      ? step.destination + current.slice(step.path.length) : current]));
  if (new Set([...next.values()].map(key)).size !== next.size) throw new VaultError('conflict');
  return next;
}

export async function projectMoveEvidence(tree: Tree, path: string, steps: MoveStep[], parser: NoteParser,
  run: (code: string) => Promise<unknown>) {
  const subject = tree.rows.find(row => row.path === path);
  if (subject?.text === undefined || !subject.hash) throw new VaultError('conflict');
  const links: { source: string; name: string; fragment: string; kind: z.infer<typeof referenceKind> }[] = [];
  const notes = new Map<string, { chunks: string[]; slots: { index: number; fragment: string; spelling: string }[] }>();
  for (const row of tree.rows) {
    if (row.text === undefined) continue;
    const { text } = row;
    const meta = parser.parse(text, 'move');
    if (meta.warnings.length || meta.htmlLinkOffset !== undefined || meta.unparsedReferenceOffset !== undefined)
      throw new VaultError('unsupported');
    const chunks: string[] = [], slots: { index: number; fragment: string; spelling: string }[] = [];
    let start = 0;
    for (const link of meta.links.sort((a, b) => a.start - b.start)) {
      if (externalLink(link.target)) continue;
      if (link.syntax === 'definition') throw new VaultError('unsupported');
      // Frontmatter links only have a reliable span when their literal
      // spelling survived YAML decoding.
      const wiki = link.syntax === 'frontmatter' && /^!?\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/.exec(text.slice(link.start, link.end));
      const span = wiki && wiki[1] === link.target
        ? { start: link.start + (link.embed ? 3 : 2), end: link.start + (link.embed ? 3 : 2) + link.target.length }
        : link.destination;
      if (!span || span.start < start || links.length >= 1024) throw new VaultError('unsupported');
      // The parser's wikilink path excludes the fragment, which remains
      // outside its replacement span. Desktop indexes the target with it.
      const tail = link.syntax === 'wiki' ? text.slice(span.end, link.end - 2) : '';
      const ref = linkReference(link.target + (tail.startsWith('#') ? tail.split(/\\?\|/u, 1)[0] : ''));
      if (ref.status !== 'internal') throw new VaultError('unsupported');
      slots.push({ index: links.length, fragment: ref.subpath, spelling: text.slice(span.start, span.end) });
      links.push({ source: row.path, name: ref.name, fragment: ref.subpath,
        kind: link.syntax === 'frontmatter' ? 'frontmatter' : link.embed ? 'embed' : 'link' });
      chunks.push(text.slice(start, span.start));
      start = span.end;
    }
    chunks.push(text.slice(start));
    notes.set(row.path, { chunks, slots });
  }
  const files = tree.rows.filter(row => row.kind === 'file').map(row => row.path);
  const query = JSON.stringify({ files, links });
  if (Buffer.byteLength(query) > 60_000) throw new VaultError('capacity');
  const response = await run(`(async () => {
    const { files, links } = ${query};
    const key = path => path.normalize("NFC");
    for (let attempt = 0; attempt < 25; attempt++) {
      const live = app.vault.getFiles().map(file => key(file.path)).sort();
      if (app.metadataCache.isCacheClean() && JSON.stringify(live) === JSON.stringify(files) &&
          app.vault.getMarkdownFiles().every(file => app.metadataCache.getFileCache(file))) {
        const indexed = [];
        for (const file of app.vault.getMarkdownFiles()) {
          const cache = app.metadataCache.getFileCache(file);
          for (const [kind, refs] of [["link", cache.links], ["embed", cache.embeds],
            ["frontmatter", cache.frontmatterLinks], ["link", cache.referenceLinks]]) {
            for (const ref of refs ?? []) {
              if (indexed.length >= 2048 || typeof ref.link !== "string" || ref.link.length > 2048) return null;
              indexed.push([key(file.path), kind, ref.link]);
            }
          }
        }
        const targets = links.map(({ source, name }) => {
          if (!name) return source;
          const candidates = app.metadataCache.getLinkpathDest(name, source);
          if (!Array.isArray(candidates) || candidates.length > 1) return false;
          const target = app.metadataCache.getFirstLinkpathDest(name, source);
          return target ? key(target.path) : null;
        });
        return { indexed, targets };
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return null;
  })()`);
  if (response === null) throw new VaultError('conflict');
  const { indexed, targets } = z.object({
    indexed: z.array(z.tuple([z.string(), referenceKind, z.string()])).max(2048),
    targets: z.array(z.union([z.string(), z.null(), z.literal(false)])).length(links.length),
  }).parse(response);
  const observed: string[] = [];
  for (const [source, kind, spelling] of indexed) {
    const ref = linkReference(spelling);
    if (ref.status === 'external') continue;
    if (ref.status !== 'internal') throw new VaultError('unsupported');
    observed.push(JSON.stringify([source, kind, ref.name, ref.subpath]));
  }
  const parsed = links.map(({ source, kind, name, fragment }) => JSON.stringify([source, kind, name, fragment]));
  if (JSON.stringify(parsed.sort()) !== JSON.stringify(observed.sort())) throw new VaultError('conflict');
  const initial = new Map(tree.rows.map(row => [row.path, row.path]));
  if (targets.some(target => target === false || target !== null && !initial.has(target))) throw new VaultError('ambiguous_link');
  function checkMissingLinks(paths: Map<string, string>) {
    for (const [index, link] of links.entries()) {
      if (targets[index] !== null) continue;
      const relative = link.name.startsWith('./') || link.name.startsWith('../');
      const name = key(posix.normalize(relative ? posix.join(posix.dirname(paths.get(link.source)!), link.name) : link.name).replace(/^\//, ''));
      const candidate = (file: string) => file === name || file === name + '.md' ||
        (!relative && !link.name.startsWith('/') && (file.endsWith('/' + name) || file.endsWith('/' + name + '.md')));
      if (files.some(file => candidate(key(paths.get(file)!)))) throw new VaultError('ambiguous_link');
    }
  }
  const fingerprint = (paths: Map<string, string>) => digest(JSON.stringify(tree.rows.map(row => {
    const note = notes.get(row.path);
    const content = note ? [note.chunks, note.slots.map(({ index, fragment, spelling }) => {
      const target = targets[index];
      return typeof target === 'string' ? [paths.get(target), fragment] : [null, spelling];
    })] : [row.identity, row.hash];
    return [paths.get(row.path)!, row.kind, content] as const;
  }).sort(([a], [b]) => order(a, b))));
  let paths = initial;
  return { revision: tree.revision, noteHash: subject.hash, noteIdentity: digest(subject.identity), current: fingerprint(initial),
    projected: steps.map(step => {
      paths = relocation(paths, step, tree.rows);
      checkMissingLinks(paths);
      return fingerprint(paths);
    }) };
}
