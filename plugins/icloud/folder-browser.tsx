import { Fragment } from 'react';
import { experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import { ConnectionButton, ConnectionEmpty, ConnectionLoading } from './connection-ui.js';
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbSeparator } from './components/ui/breadcrumb.js';
import { selectionStatus } from './folder-selection.js';
import type { SelectedFolder } from './folder-selection.js';
import type { CloudFolder } from './core/ports.ts';

export function FolderBrowser({ folders, trail, selected, busy, loading, onBrowse, onSelect, onClose }: {
  folders: readonly CloudFolder[]; trail: readonly CloudFolder[]; selected: readonly SelectedFolder[];
  busy: boolean; loading: boolean;
  onBrowse: (trail: CloudFolder[]) => void; onSelect: (folder: CloudFolder) => void; onClose: () => void;
}) {
  const current = trail.at(-1);
  const currentStatus = current ? selectionStatus(current, selected) : null;
  return <div className="pa-icloud__browser" aria-label="iCloud folder browser">
    <div className="pa-icloud__browser-toolbar">
      <ConnectionButton tone="secondary" className="pa-icloud__icon-button" disabled={busy || !current} aria-label="Back to parent folder" title="Back to parent folder" onClick={() => onBrowse(trail.slice(0, -1))}>
        <Icon name="ArrowLeft" className="pa-icloud__icon" aria-hidden />
      </ConnectionButton>
      <Breadcrumb aria-label="Folder location" className="pa-icloud__breadcrumbs"><BreadcrumbList className="m-0 list-none p-0">
        <BreadcrumbItem>{current ? <ConnectionButton disabled={busy} onClick={() => onBrowse([])}>iCloud Drive</ConnectionButton> : <span aria-current="location">iCloud Drive</span>}</BreadcrumbItem>
        {trail.map((folder, index) => <Fragment key={folder.id}>
          <BreadcrumbSeparator />
          <BreadcrumbItem>{index === trail.length - 1 ? <span aria-current="location">{folder.name}</span>
            : <ConnectionButton disabled={busy} onClick={() => onBrowse(trail.slice(0, index + 1))}>{folder.name}</ConnectionButton>}
          </BreadcrumbItem>
        </Fragment>)}
      </BreadcrumbList></Breadcrumb>
      <ConnectionButton tone="secondary" className="pa-icloud__icon-button" aria-label="Close folder browser" title="Close folder browser" onClick={onClose}>
        <Icon name="X" className="pa-icloud__icon" aria-hidden />
      </ConnectionButton>
    </div>
    <div className="pa-icloud__browser-help">
      {loading ? <ConnectionLoading>Loading folders…</ConnectionLoading>
        : busy ? <span role="status">Folder actions will be available when the current operation finishes.</span>
          : 'Open a folder to browse inside, or select it to add to BB.'}
    </div>
    {folders.length ? <ul className="pa-icloud__folder-list" aria-busy={loading}>{folders.map(folder => {
      const status = selectionStatus(folder, selected);
      return <li key={folder.id} className="pa-icloud__folder-row">
        <ConnectionButton className="pa-icloud__folder-open min-h-11 justify-start px-1 text-left" disabled={busy} aria-label={`Open ${folder.name}`} onClick={() => onBrowse([...trail, folder])}>
          <Icon name="Folder" className="pa-icloud__icon pa-icloud__folder-icon" aria-hidden />
          <span className="pa-icloud__folder-name">{folder.name}</span>
          <Icon name="ChevronRight" className="pa-icloud__icon pa-icloud__folder-chevron" aria-hidden />
        </ConnectionButton>
        {status ? <span className="pa-icloud__selection-status" aria-label={`${folder.name}: ${status}`}><Icon name="Check" className="pa-icloud__icon" aria-hidden />{status}</span>
          : <ConnectionButton tone="secondary" disabled={busy} aria-label={`Select ${folder.name}`} onClick={() => onSelect(folder)}><Icon name="Plus" className="pa-icloud__icon" aria-hidden />Select</ConnectionButton>}
      </li>;
    })}</ul> : !loading && <div className="pa-icloud__browser-empty"><ConnectionEmpty>{current ? currentStatus ? 'No child folders.' : 'No child folders. You can select this folder below.' : 'No folders found in iCloud Drive.'}</ConnectionEmpty></div>}
    {current && <div className="pa-icloud__browser-footer">
      <span className="pa-icloud__current-folder"><Icon name="FolderOpen" className="pa-icloud__icon" aria-hidden /><span>{current.name}</span></span>
      {currentStatus ? <span className="pa-icloud__selection-status" aria-label={`${current.name}: ${currentStatus}`}><Icon name="Check" className="pa-icloud__icon" aria-hidden />{currentStatus}</span>
        : <ConnectionButton tone="primary" disabled={busy} aria-label={`Select current folder ${current.name}`} onClick={() => onSelect(current)}><Icon name="Plus" className="pa-icloud__icon" aria-hidden />Select this folder</ConnectionButton>}
    </div>}
  </div>;
}
