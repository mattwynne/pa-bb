import { useRef } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';

export type RowAction = { label: string; icon: string; disabled?: boolean; run: (trigger: HTMLElement) => void };

export function obsidianNoteActions(href: string | undefined, open: (url: string) => boolean, notice: (message: string) => void): RowAction[] {
  if (!href) return [];
  return [{ label: 'Open in Obsidian', icon: 'ExternalLink', run: () => {
    if (!open(href)) notice('This BB client could not open the Obsidian link.');
  } }];
}

export function RowActions({ label, projectKey, actions }: {
  label: string; projectKey?: string; actions: RowAction[];
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  // Let actions move focus into their own dialog or editor during selection.
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger className="gtd-row-action" ref={trigger} data-gtd-project-action={projectKey} aria-label={label}>
      <Icon name="MoreHorizontal" aria-hidden="true" />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" mobileTitle={label}>
      {actions.map(action =>
        <DropdownMenuItem key={action.label} disabled={action.disabled} onSelect={() => {
          if (trigger.current) action.run(trigger.current);
        }}>
          <Icon name={action.icon} aria-hidden="true" />
          {action.label}
        </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}
