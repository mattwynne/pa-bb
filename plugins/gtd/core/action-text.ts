// Presentational parsing of GTD action text. Other plugins import this module
// through the package's `./action-text-parser` export, so it must stay free of
// npm imports, GTD contracts and RPC.

export const contextsFolder = 'Contexts';
export const peopleFolder = 'People';

/** A name for a note directly under a GTD folder such as Contexts or People. */
export function isNoteName(name: string) {
  return name.length >= 1 && name.length <= 240 && name === name.trim() && !name.startsWith('.') &&
    !/[/\\[\]#|\^%<>:\u0000-\u001f\u007f]/u.test(name);
}

export type ContextLink = { name: string; suffix: string };
/** A `[[People/Name]]` or `[[People/Name|Alias]]` link in the action body. */
export type PersonMention = { link: string; name: string; label: string; raw: string };

// Recognize only trailing, path-qualified links. Links in the action body
// and links to other folders are ordinary task text.
export function splitContextLinks(text: string) {
  let body = text.trimEnd();
  const links: ContextLink[] = [];
  for (;;) {
    const match = /[ \t]+\[\[Contexts\/([^\[\]\r\n|]+)(?:\|[^\[\]\r\n]+)?\]\]$/u.exec(body);
    if (!match || !isNoteName(match[1]) || !body.slice(0, match.index).trim()) break;
    links.unshift({ name: match[1], suffix: match[0] });
    body = body.slice(0, match.index);
  }
  return { body, links, names: [...new Set(links.map(link => link.name))] };
}

const personLink = /\[\[People\/([^\[\]\r\n|]+?)(?:\.md)?(?:\|([^\[\]\r\n]+))?\]\]/gu;

/** Path-qualified People links anywhere in the body, in order of first appearance. */
export function personMentions(body: string): PersonMention[] {
  const mentions: PersonMention[] = [];
  for (const match of body.matchAll(personLink)) {
    const name = match[1];
    if (!isNoteName(name)) continue;
    const label = match[2]?.trim() || name;
    mentions.push({ link: peopleFolder + '/' + name, name, label, raw: match[0] });
  }
  return mentions;
}

export function personLinks(text: string) {
  return [...new Set(personMentions(splitContextLinks(text).body).map(mention => mention.link))];
}

const escapeMarkdown = (text: string) => text.replace(/[\\`*_{}\[\]<>()#+\-.!|~&]/gu, '\\$&');

/** Action text split for display: Markdown body with People links as their written names, contexts and people. */
export function parseActionText(text: string) {
  const { body, names } = splitContextLinks(text);
  const people = personMentions(body);
  const markdown = body.replace(personLink, (raw, name: string, alias?: string) =>
    isNoteName(name) ? escapeMarkdown(alias?.trim() || name) : raw);
  return { body, markdown, contexts: names, people };
}
