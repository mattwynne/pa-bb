import { posix } from 'node:path';
import { z } from 'zod';
import { VaultError, type DesktopLinkTarget, type NoteParser } from '../core/ports.ts';
import { externalLink, linkReference } from '../core/vault-links.ts';
import { digest, type LocalNotes } from './local-notes.ts';

export type MoveStep = { path: string; destination: string; kind: 'note' | 'folder' };
export type MovePair = Pick<MoveStep, 'path' | 'destination'>;
type Tree = Awaited<ReturnType<LocalNotes['projectMoveTree']>>;
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const key = (p: string) => p.normalize('NFC').toLocaleLowerCase('und');
const referenceKind = z.enum(['link', 'embed', 'frontmatter']);
const MOVE_REFERENCES = 4096;
// Leave room under DesktopLinks' CLI output ceiling for its envelope.
const MOVE_INDEX_BYTES = 7 * 1024 * 1024;
const indexedTarget = z.union([z.string(), z.null(), z.literal(false)]);
const moveIndex = z.array(z.tuple([z.string(), referenceKind, z.string().max(2048),
  z.union([z.string(), z.tuple([z.number().int().nonnegative().nullable(), z.number().int().nonnegative().nullable()]), z.null()]),
  z.string().max(8192).nullable(), z.string().max(2048).nullable(), indexedTarget])).max(MOVE_REFERENCES);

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

type Link = { source: string; name: string; fragment: string; kind: z.infer<typeof referenceKind>;
  location: string | [number, number]; original: string };

function scanNote(source: string, text: string, parser: NoteParser) {
  const meta = parser.parse(text, 'move');
  if (meta.warnings.length || meta.htmlLinkOffset !== undefined || meta.unparsedReferenceOffset !== undefined)
    throw new VaultError('unsupported');
  const chunks: string[] = [], slots: { fragment: string; spelling: string }[] = [];
  const links: Link[] = [];
  const properties = new Set<string>();
  let start = 0;
  for (const link of meta.links.sort((a, b) => a.start - b.start)) {
    if (externalLink(link.target)) continue;
    if (link.syntax === 'definition') throw new VaultError('unsupported');
    const original = text.slice(link.start, link.end);
    const frontmatter = link.syntax === 'frontmatter';
    if (frontmatter) {
      // Desktop supplies a property key instead of a source span. Two
      // occurrences under the same key cannot be correlated independently.
      if (!link.propertyKey || properties.has(link.propertyKey)) throw new VaultError('unsupported');
      properties.add(link.propertyKey);
    }
    const wiki = frontmatter && /^!?\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/.exec(original);
    const span = wiki && wiki[1] === link.target
      ? { start: link.start + (link.embed ? 3 : 2), end: link.start + (link.embed ? 3 : 2) + link.target.length }
      : link.destination;
    if (!span || span.start < start || links.length >= 1024) throw new VaultError('unsupported');
    // The parser's wikilink path excludes the fragment, which remains
    // outside its replacement span. Desktop indexes the target with it.
    const tail = link.syntax === 'wiki' ? text.slice(span.end, link.end - 2) : '';
    const ref = linkReference(link.target + (tail.startsWith('#') ? tail.split(/\\?\|/u, 1)[0] : ''));
    if (ref.status !== 'internal') throw new VaultError('unsupported');
    slots.push({ fragment: ref.subpath, spelling: text.slice(span.start, span.end) });
    links.push({ source, name: ref.name, fragment: ref.subpath, original,
      kind: frontmatter ? 'frontmatter' : link.embed ? 'embed' : 'link',
      location: frontmatter ? link.propertyKey! : [link.start, link.end] });
    chunks.push(text.slice(start, span.start));
    start = span.end;
  }
  chunks.push(text.slice(start));
  return { links, chunks, slots };
}

export async function projectMoveEvidence(tree: Tree, path: string, steps: MoveStep[], parser: NoteParser,
  run: (code: string) => Promise<unknown>, prefix: string,
  resolvePrefixed: (source: string, names: string[]) => Promise<DesktopLinkTarget[]>,
  deferUntil?: string | null, pair?: MovePair) {
  const subject = tree.rows.find(row => row.path === path);
  if (subject?.text === undefined || !subject.hash || !subject.saveVersion) throw new VaultError('conflict');
  const links: Link[] = [];
  const notes = new Map<string, ReturnType<typeof scanNote> & { first: number }>();
  for (const row of tree.rows) {
    if (row.text === undefined) continue;
    const note = scanNote(row.path, row.text, parser);
    if (links.length + note.links.length > MOVE_REFERENCES) throw new VaultError('capacity');
    notes.set(row.path, { ...note, first: links.length });
    links.push(...note.links);
  }
  const files = tree.rows.filter(row => row.kind === 'file').map(row => row.path);
  const fileDigest = digest(JSON.stringify(files));
  // Collect every occurrence and resolve it in the same synchronous Desktop
  // snapshot. Only the file-list checksum crosses argv, regardless of size.
  const response = await run(`(async () => {
    const { createHash } = require("node:crypto");
    const key = path => path.normalize("NFC");
    for (let attempt = 0; attempt < 25; attempt++) {
      const live = app.vault.getFiles().map(file => key(file.path)).sort();
      if (app.metadataCache.isCacheClean() && live.length === ${files.length} &&
          createHash("sha256").update(JSON.stringify(live)).digest("hex") === "${fileDigest}" &&
          app.vault.getMarkdownFiles().every(file => app.metadataCache.getFileCache(file))) {
        const indexed = [];
        let bytes = 2;
        for (const file of app.vault.getMarkdownFiles()) {
          const source = key(file.path);
          const cache = app.metadataCache.getFileCache(file);
          const resolved = new Map();
          const pathFor = spelling => {
            const path = spelling.split("#", 1)[0];
            if (/^[a-z][\\w+.-]*:/i.test(path) || path.startsWith("//")) return null;
            let name;
            try { name = decodeURIComponent(path); } catch { return null; }
            if (/^[a-z][\\w+.-]*:/i.test(name) || name.startsWith("//")) return null;
            return name;
          };
          const targetFor = name => {
            if (!name) return source;
            if (resolved.has(name)) return resolved.get(name);
            const candidates = app.metadataCache.getLinkpathDest(name, source);
            const target = !Array.isArray(candidates) || candidates.length > 1 ? false :
              app.metadataCache.getFirstLinkpathDest(name, source);
            const value = target === false ? false : target ? key(target.path) : null;
            resolved.set(name, value);
            return value;
          };
          for (const [kind, refs] of [["link", cache.links], ["embed", cache.embeds],
            ["frontmatter", cache.frontmatterLinks], ["link", cache.referenceLinks]]) {
            for (const ref of refs ?? []) {
              if (indexed.length >= ${MOVE_REFERENCES} || typeof ref.link !== "string" || ref.link.length > 2048 ||
                  ref.original?.length > 8192) return null;
              const location = kind === "frontmatter" ? ref.key :
                [ref.position?.start?.offset, ref.position?.end?.offset];
              const name = pathFor(ref.link);
              const row = [source, kind, ref.link, location ?? null, ref.original ?? null,
                name, name === null ? null : targetFor(name)];
              bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
              if (bytes > ${MOVE_INDEX_BYTES}) return null;
              indexed.push(row);
            }
          }
        }
        return indexed;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return null;
  })()`);
  if (response === null) throw new VaultError('conflict');
  const observed = new Map<string, { target: z.infer<typeof indexedTarget>; count: number }>();
  for (const [source, kind, spelling, location, original, name, target] of moveIndex.parse(response)) {
    const ref = linkReference(spelling);
    if (ref.status === 'external') continue;
    if (ref.status !== 'internal') throw new VaultError('unsupported');
    if (name !== ref.name) throw new VaultError('conflict');
    const occurrence = JSON.stringify([source, kind, ref.name, ref.subpath, location, original]);
    const prior = observed.get(occurrence);
    if (prior) {
      if (prior.target !== target) throw new VaultError('conflict');
      prior.count++;
    } else observed.set(occurrence, { target, count: 1 });
  }
  const occurrence = ({ source, kind, name, fragment, location, original }: Link) =>
    JSON.stringify([source, kind, name, fragment, location, original]);
  const targets = links.map(link => {
    const id = occurrence(link);
    const match = observed.get(id);
    if (!match) throw new VaultError('conflict');
    if (--match.count === 0) observed.delete(id);
    return match.target;
  });
  if (observed.size) throw new VaultError('conflict');
  const initial = new Map(tree.rows.map(row => [row.path, row.path]));
  if (targets.some(target => target === false || target !== null && !initial.has(target))) throw new VaultError('ambiguous_link');
  const withoutPrefix = (name: string) => prefix && name.startsWith(prefix + '/') ? name.slice(prefix.length + 1) : name;
  for (const [source, { links: noteLinks, first }] of notes) {
    const prefixed = noteLinks.flatMap(({ name }, index) => withoutPrefix(name) === name ? [] : [{ name, index }]);
    if (!prefixed.length) continue;
    const names = [...new Set(prefixed.map(({ name }) => name))];
    const bb = new Map<string, DesktopLinkTarget>();
    for (let start = 0; start < names.length;) {
      let end = start, bytes = 2;
      while (end < names.length) {
        bytes += Buffer.byteLength(JSON.stringify(names[end])) + 1;
        if (bytes > 40_000) break;
        end++;
      }
      if (end === start) throw new VaultError('capacity');
      const batch = names.slice(start, end);
      const results = await resolvePrefixed(source, batch);
      if (results.length !== batch.length) throw new VaultError('ambiguous_link');
      batch.forEach((name, index) => bb.set(name, results[index]));
      start = end;
    }
    for (const { name, index } of prefixed) {
      const target = bb.get(name);
      const native = targets[first + index];
      if (target?.status === 'missing' && native === null) continue;
      if (target?.status !== 'resolved' || typeof native !== 'string' || target.target !== prefix + '/' + native)
        throw new VaultError('ambiguous_link');
    }
  }
  function spellingMatcher(link: Link, source: string) {
    const names = [...new Set([link.name, withoutPrefix(link.name)])].filter(Boolean).map(spelling => {
      const relative = spelling.startsWith('./') || spelling.startsWith('../');
      const name = key(posix.normalize(relative ? posix.join(posix.dirname(source), spelling) : spelling).replace(/^\//, ''));
      return { name, exactOnly: relative || spelling.startsWith('/') };
    });
    return (candidate: string) => {
      const file = key(candidate);
      return names.some(({ name, exactOnly }) => file === name || file === name + '.md' ||
        (!exactOnly && (file.endsWith('/' + name) || file.endsWith('/' + name + '.md'))));
    };
  }
  function checkMissingLinks(paths: Map<string, string>) {
    for (const [index, link] of links.entries()) {
      if (targets[index] !== null) continue;
      const matches = spellingMatcher(link, paths.get(link.source)!);
      if (files.some(file => matches(paths.get(file)!)))
        throw new VaultError('ambiguous_link');
    }
  }
  const affected = new Set<string>();
  const movedFiles = new Set<string>();
  if (pair) {
    const from = pair.path.slice(0, -3), to = pair.destination.slice(0, -3);
    const candidates = new Set([pair.path, pair.destination]);
    for (const row of tree.rows) {
      const support = [from, to].find(folder => key(row.path) === key(folder) || key(row.path).startsWith(key(folder) + '/'));
      if (!support && !candidates.has(row.path) && ![pair.path, pair.destination].some(note => key(note) === key(row.path))) continue;
      affected.add(row.path);
      if (support && row.kind === 'file') {
        movedFiles.add(row.path);
        candidates.add(from + row.path.slice(support.length));
        candidates.add(to + row.path.slice(support.length));
      }
    }
    const moved = new Set(affected);
    const candidatePaths = [...candidates];
    // Keep refs that target a moved file or could name one at either path,
    // including a newly dangling ref to a vacated path.
    for (const [index, link] of links.entries()) {
      const target = targets[index];
      if (typeof target === 'string' && moved.has(target) ||
          candidatePaths.some(spellingMatcher(link, link.source))) affected.add(link.source);
    }
  }
  const rows = pair ? tree.rows.filter(row => affected.has(row.path)) : tree.rows;
  const fingerprint = (paths: Map<string, string>) => digest(JSON.stringify(rows.map(row => {
    const note = notes.get(row.path);
    const content = note ? [note.chunks, note.slots.map(({ fragment, spelling }, index) => {
      const target = targets[note.first + index];
      return typeof target === 'string' ? [paths.get(target), fragment] : [null, spelling];
    })] : [row.identity, row.hash];
    return [paths.get(row.path)!, row.kind, content, ...(note && movedFiles.has(row.path) ? [row.identity] : [])] as const;
  }).sort(([a], [b]) => order(a, b))));
  function project() {
    let paths = initial;
    return { current: fingerprint(initial), projected: steps.map(step => {
      paths = relocation(paths, step, tree.rows);
      checkMissingLinks(paths);
      return fingerprint(paths);
    }) };
  }
  const evidence = { revision: tree.revision, noteHash: subject.hash, noteIdentity: digest(subject.identity),
    ...(pair && { affected: true as const }), ...project() };
  if (deferUntil === undefined) return evidence;

  const updated = parser.properties(subject.text, deferUntil === null
    ? { set: {}, remove: ['defer-until'] }
    : { set: { 'defer-until': deferUntil }, remove: [] });
  const projectedNote = scanNote(path, updated, parser);
  const checkedNote = notes.get(path)!;
  // The date can shift the positions of body links. Their spelling, order
  // and frontmatter keys must survive the exact field edit.
  const linkValues = ({ links }: ReturnType<typeof scanNote>) =>
    links.map(link => occurrence({ ...link, location: typeof link.location === 'string' ? link.location : '' }));
  if (JSON.stringify(linkValues(projectedNote)) !== JSON.stringify(linkValues(checkedNote)))
    throw new VaultError('unsupported');
  notes.set(path, { ...projectedNote, first: checkedNote.first });
  const noteHash = digest(updated);
  // A checked save can replace the landing note's inode. Compare the rest of
  // the tree using the save receipt's predecessor identity for this one row.
  return { ...evidence, afterSave: {
    noteHash, revision: pair ? digest(subject.saveVersion) : tree.revisionAfterSave({ path, hash: noteHash, identity: subject.saveVersion }),
    ...project(),
  } };
}
