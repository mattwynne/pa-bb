import React, { type ReactNode } from 'react';
import { experimental_Icon as Icon, UrlLink } from '@get-bb/plugin-sdk/app';
import type { DisplayReference } from './review-reference-contract.ts';
import './record-reference.css';

export function RecordReference({ areas = [], main, renderLink = ({ href, title }) =>
  <UrlLink href={href} title={title}>{title}</UrlLink> }: {
  areas?: DisplayReference[];
  main?: DisplayReference;
  renderLink?: (reference: DisplayReference) => ReactNode;
}) {
  if (!main && !areas.length) return null;
  return <span className="gtd-composer-record">
    <Icon name="ListTodo" aria-hidden="true" />
    {areas.map((area, index) => <React.Fragment key={area.href}>
      {index > 0 && <span aria-hidden="true">·</span>}
      {renderLink(area)}
    </React.Fragment>)}
    {areas.length > 0 && main && <span aria-hidden="true">/</span>}
    {main && renderLink(main)}
  </span>;
}
