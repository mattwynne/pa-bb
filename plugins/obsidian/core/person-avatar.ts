import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { noteSection, replaceNoteSection } from './note-section.ts';
import { MAX_NOTE_BYTES, VaultError, type Metadata, type NoteParser } from './ports.ts';

export const imageExtension = /\.(?:png|jpe?g|webp|gif)$/i;
export function imageType(bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_NOTE_BYTES) return null;
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.subarray(-8, -4).toString('ascii') === 'IEND')
    return { mime: 'image/png', ext: 'png' } as const;
  if (bytes.length >= 12 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) && bytes.readUInt16BE(bytes.length - 2) === 0xffd9)
    return { mime: 'image/jpeg', ext: 'jpg' } as const;
  if (bytes.length >= 14 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)) && bytes.at(-1) === 0x3b)
    return { mime: 'image/gif', ext: 'gif' } as const;
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
      bytes.readUInt32LE(4) === bytes.length - 8)
    return { mime: 'image/webp', ext: 'webp' } as const;
  return null;
}

const managed = /^<!-- GTD person avatar -->\r?\n!\[Avatar\]\(<\.\/(avatar-[a-f0-9]{64}\.(?:png|jpg|gif|webp))>\)(?:\r?\n\[Photo source\]\(<([^>\r\n]+)>\))?(?=\r?$)/gm;
function managedAvatar(links: Metadata['links'], text: string) {
  const embeds = new Set(links.filter(link => link.embed).map(link => link.start));
  return [...text.matchAll(managed)].filter(match => embeds.has(match.index + match[0].indexOf('\n') + 1)).at(-1);
}
const bioHeading = 'Bio';

export function personBio(parser: NoteParser, text: string, links: Metadata['links'], legacy: unknown) {
  let body: string | undefined;
  try {
    const section = noteSection(parser, text, bioHeading, 2);
    const avatar = section.range && managedAvatar(links, text);
    body = section.range && avatar && avatar.index >= section.range.start && avatar.index < section.range.end
      ? text.slice(section.range.start, avatar.index).trim()
      : section.text.trim();
  } catch (error) {
    if (!(error instanceof VaultError) || !['ambiguous_link', 'properties_unsupported'].includes(error.category)) throw error;
  }
  return body || (typeof legacy === 'string' ? legacy : undefined);
}

export function personBioEdit(parser: NoteParser, text: string, bio: string) {
  const frontmatter = parser.frontmatter(text);
  if (frontmatter.warnings.length) throw new VaultError('properties_unsupported');
  const legacy = Object.hasOwn(frontmatter.properties, 'bio');
  const withoutLegacy = legacy ? parser.properties(text, { set: {}, remove: ['bio'] }) : text;
  const section = noteSection(parser, withoutLegacy, bioHeading, 2);
  const avatar = section.range && managedAvatar(parser.parse(withoutLegacy, 'move').links, withoutLegacy);
  if (section.range && avatar && avatar.index >= section.range.start && avatar.index < section.range.end) {
    const newline = withoutLegacy.match(/\r?\n/)?.[0] ?? '\n';
    const separated = withoutLegacy.slice(0, avatar.index) + '## Photo' + newline + newline + withoutLegacy.slice(avatar.index);
    return replaceNoteSection(parser, separated, bioHeading, bio, 2);
  }
  return replaceNoteSection(parser, withoutLegacy, bioHeading, bio, 2);
}

export function avatarFields(parser: NoteParser, text: string) {
  const parsed = parser.frontmatter(text);
  const { links } = parser.parse(text, 'move');
  const primary = managedAvatar(links, text);
  const targets = new Map<string, boolean>();
  if (primary) targets.set('./' + primary[1], true);
  for (const field of ['avatar', 'photo']) {
    const value = parsed.properties[field];
    if (typeof value === 'string') targets.set(value.replace(/^!?\[\[/, '').replace(/\]\]$/, '').split('|')[0]!, false);
  }
  for (const link of links)
    if (link.embed && !targets.has(link.target)) targets.set(link.target, link.syntax === 'markdown');
  return { properties: parsed.warnings.length ? {} : parsed.properties, links,
    targets: [...targets].filter(([target]) => imageExtension.test(target)).slice(0, 8),
    source: primary?.[2]?.replaceAll('&amp;', '&') };
}

export function avatarEdit(parser: NoteParser, text: string, filename: string, source?: string) {
  const newline = text.match(/\r?\n/)?.[0] ?? '\n';
  const previous = managedAvatar(parser.parse(text, 'move').links, text);
  const sourceLink = source?.replaceAll('&', '&amp;') ?? (previous?.[1] === filename ? previous[2] : undefined);
  const headings = parser.parse(text, 'section').headings;
  const afterBio = headings.filter(heading => heading.depth <= 2).at(-1);
  const photoHeading = !previous && afterBio?.depth === 2 && afterBio.title.toLowerCase() === bioHeading.toLowerCase()
    ? ['## Photo', ''] : [];
  const block = [...photoHeading, '<!-- GTD person avatar -->', `![Avatar](<./${filename}>)`,
    ...(sourceLink ? [`[Photo source](<${sourceLink}>)`] : [])].join(newline);
  const next = previous ? text.slice(0, previous.index) + block + text.slice(previous.index + previous[0].length)
    : text + (text ? (text.endsWith('\n') ? newline : newline + newline) : '') + block + newline;
  if (Buffer.byteLength(next) > MAX_NOTE_BYTES || managedAvatar(parser.parse(next, 'move').links, next)?.[1] !== filename)
    throw new VaultError('invalid_section');
  return next;
}

export function avatarFilename(bytes: Buffer) {
  const image = imageType(bytes);
  return image ? `avatar-${createHash('sha256').update(bytes).digest('hex')}.${image.ext}` : null;
}

export function localImagePaths(root: string, note: string, raw: string, markdown: boolean) {
  let target: string;
  try { target = decodeURIComponent(raw); } catch { return []; }
  if (/^[a-z][a-z\d+.-]*:|^\/\/|[\\\x00-\x1f\x7f]/i.test(target) || !imageExtension.test(target)) return [];
  const localPath = posix.join(posix.dirname(note), target);
  const vaultPath = target.startsWith(root + '/') ? target : posix.join(root, target.replace(/^\//, ''));
  const paths = /^\.\.?\//.test(target) ? [localPath]
    : target.startsWith('/') || (root && target.startsWith(root + '/')) ? [vaultPath]
    : markdown || !target.includes('/') ? [localPath, vaultPath] : [vaultPath];
  return [...new Set(paths)].filter(path => path.split('/').every(part => part && part !== '..' && part !== '.') &&
    (!root || path.startsWith(root + '/')));
}
