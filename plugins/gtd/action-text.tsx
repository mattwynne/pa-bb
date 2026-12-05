// Presentational GTD action text, shared with other plugins through the
// package's `./action-text` export. Keep it props-only: no GTD RPC, contracts
// or zod. Callers resolve context colours and People notes themselves.
import React, { useState } from 'react';
import { Markdown, UrlLink } from '@get-bb/plugin-sdk/app';
import { parseActionText } from './core/action-text.ts';
import './action-text.css';

export { parseActionText, personLinks } from './core/action-text.ts';

/** A verified People note for a `[[People/Name]]` link in the action text. */
export type ActionPerson = {
  /** The link target as written, without `.md`, for example `People/Alex Example`. */
  link: string;
  name: string;
  /** BB route of the GTD person page. */
  href?: string;
  /** A data: URL for the person's portrait. Initials are shown without one. */
  image?: string;
};

export function ContextPill({ name, colors }: { name: string; colors?: Record<string, string> }) {
  const color = colors && Object.hasOwn(colors, name) ? colors[name] : undefined;
  const style = color ? { '--gtd-context-color': color } as React.CSSProperties : undefined;
  return <span className="gtd-context-pill" style={style}>{name}</span>;
}

export function initials(name: string) {
  return name.trim().split(/\s+/u).slice(0, 2).map(word => [...word][0] ?? '').join('').toLocaleUpperCase();
}

function PersonPill({ person }: { person: ActionPerson }) {
  const [failed, setFailed] = useState<string>();
  const avatar = person.image && person.image !== failed
    ? <img className="gtd-person-pill-avatar" src={person.image} alt="" onError={() => setFailed(person.image)} />
    : <span className="gtd-person-pill-avatar" aria-hidden="true">{initials(person.name)}</span>;
  const content = <>{avatar}<span>{person.name}</span></>;
  return person.href
    ? <UrlLink className="gtd-person-pill" href={person.href} title="GTD person">{content}</UrlLink>
    : <span className="gtd-person-pill">{content}</span>;
}

/**
 * Action body as Markdown, followed by person pills for verified People links
 * and context pills for trailing `[[Contexts/Name]]` links. People links that
 * are not verified read as their written name.
 */
export function ActionText({ text, contextColors, people = [], bodyId, className, children }: {
  text: string; contextColors?: Record<string, string>; people?: readonly ActionPerson[];
  /** ID of the body element, for labelling a related control. */
  bodyId?: string; className?: string;
  /** Shown between the body and the pills, such as a status label. */
  children?: React.ReactNode;
}) {
  const { markdown, contexts, people: mentions } = parseActionText(text);
  const known = new Map(people.map(person => [person.link, person]));
  const pills = [...new Map(mentions.flatMap(mention => {
    const person = known.get(mention.link);
    return person ? [[person.link, person] as const] : [];
  })).values()];
  return <div className={'gtd-action-text' + (className ? ' ' + className : '')}>
    <div id={bodyId} className="gtd-action-text-body"><Markdown content={markdown} /></div>
    {children}
    {(pills.length > 0 || contexts.length > 0) && <div className="gtd-action-text-pills">
      {pills.length > 0 && <ul className="gtd-person-pills" aria-label="People">
        {pills.map(person => <li key={person.link}><PersonPill person={person} /></li>)}
      </ul>}
      {contexts.length > 0 && <ul className="gtd-context-labels" aria-label="Contexts">
        {contexts.map(name => <li key={name}><ContextPill name={name} colors={contextColors} /></li>)}
      </ul>}
    </div>}
  </div>;
}
