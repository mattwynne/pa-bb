import React from 'react';
import { actionsIndex, areasIndex, historyIndex, peopleIndex } from './app-routes.ts';
import { PanelLink } from './panel-link.tsx';

const views = [[areasIndex, 'Areas'], [actionsIndex, 'Actions'], [peopleIndex, 'People'], [historyIndex, 'History']] as const;

export function GtdTabs({ active }: { active: 'areas' | 'actions' | 'people' | 'history' }) {
  return <nav className="gtd-view-tabs" aria-label="GTD views">
    {views.map(([destination, label]) => <PanelLink key={label} destination={destination}
      aria-current={active === destination.panel ? 'page' : undefined}>{label}</PanelLink>)}
  </nav>;
}
