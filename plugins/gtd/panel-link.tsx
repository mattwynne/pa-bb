import React from 'react';
import { useBbNavigate } from '@get-bb/plugin-sdk/app';
import { panelHref, type Destination } from './app-routes.ts';

export function PanelLink({ destination, onClick, ...props }: React.ComponentPropsWithoutRef<'a'> & { destination: Destination }) {
  const navigate = useBbNavigate();
  return <a {...props} href={panelHref(destination)} onClick={event => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (props['aria-current'] !== 'page') navigate.toPluginPanel(destination.panel, { subPath: destination.subPath });
  }} />;
}
