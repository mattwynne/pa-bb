import { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { ActionPerson } from './action-text.tsx';
import { personLinks } from './core/action-text.ts';
import { rpcContract } from './contract.ts';
import { imageUrl } from './person-link.tsx';

const portraitLimit = 24;

/** Resolve `[[People/Name]]` links in these action texts to GTD people, with portraits where available. */
export function useActionPeople(source: string | undefined, texts: readonly string[]): ActionPerson[] {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const links = [...new Set(texts.flatMap(personLinks))].sort().slice(0, 100);
  const key = JSON.stringify([source, links]);
  const [people, setPeople] = useState<{ key: string; people: ActionPerson[] }>();
  useEffect(() => {
    if (!source || !links.length) return;
    let current = true;
    void client.current.call('resolvePeople', { links }).then(async result => {
      if (!current || result.source !== source) return;
      const resolved: ActionPerson[] = result.people.map(({ link, name, href }) => ({ link, name, href }));
      setPeople({ key, people: resolved });
      const ids = [...new Set(result.people.map(person => person.id))].slice(0, portraitLimit);
      const portraits = new Map(await Promise.all(ids.map(id => client.current.call('readPersonPortrait', { source, id })
        .then(image => [id, image ? imageUrl(image) : undefined] as const, () => [id, undefined] as const))));
      if (!current) return;
      setPeople({ key, people: result.people.map(({ link, id, name, href }) => {
        const image = portraits.get(id);
        return { link, name, href, ...(image ? { image } : {}) };
      }) });
    }, () => { if (current) setPeople({ key, people: [] }); });
    return () => { current = false; };
    // The key covers the source and links.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return people?.key === key ? people.people : [];
}
