import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { recordDestination } from './app-routes.ts';
import { rpcContract } from './contract.ts';
import { PanelLink } from './panel-link.tsx';

type Image = { mime: string; base64: string };
export const imageUrl = ({ mime, base64 }: Image) => `data:${mime};base64,${base64}`;

export function PersonAvatar({ name, image, small = false }: { name: string; image?: Image | null; small?: boolean }) {
  const src = image && imageUrl(image);
  const [failed, setFailed] = useState<string>();
  const initials = name.trim().split(/\s+/u).slice(0, 2).map(word => [...word][0]).join('').toLocaleUpperCase();
  const className = `gtd-person-avatar${small ? ' gtd-person-avatar-small' : ''}`;
  return src && src !== failed
    ? <img className={className} src={src} alt="" onError={() => setFailed(src)} />
    : <span className={className} role="img" aria-label="Initials">{initials}</span>;
}

export function PersonLink({ source, id, name, organization, revision = 0 }: {
  source: string; id: string; name: string; organization?: string; revision?: number;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const avatar = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<Image | null>();
  useEffect(() => {
    let current = true;
    setImage(undefined);
    const load = () => {
      void client.current.call('readPersonPortrait', { source, id }).then(value => {
        if (current) setImage(value);
      }, () => { if (current) setImage(null); });
    };
    const element = avatar.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      load();
      return () => { current = false; };
    }
    const observer = new IntersectionObserver(entries => {
      if (!current || !entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      load();
    });
    observer.observe(element);
    return () => { current = false; observer.disconnect(); };
  }, [source, id, revision]);
  return <PanelLink className="gtd-person-link" destination={recordDestination('people', source, id)}>
    <span ref={avatar} aria-hidden="true"><PersonAvatar name={name} image={image} small /></span>
    <span><span>{name}</span>{organization && <span className="gtd-person-organization">{organization}</span>}</span>
  </PanelLink>;
}
