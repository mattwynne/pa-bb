// The layout and interactions follow BB's bundled Navigation Rail (MIT).
import { useSyncExternalStore, type MouseEvent } from 'react';
import * as Dropdown from '@radix-ui/react-dropdown-menu';
import * as Context from '@radix-ui/react-context-menu';
import * as Tooltip from '@radix-ui/react-tooltip';
import {
  experimental_Icon as Icon,
  experimental_SidebarNavigationIcon as NavigationIcon,
  experimental_useSidebarNavigation as useNavigation,
  experimental_useSidebarNavigationSplit as useSplit,
  type ExperimentalSidebarNavigationItem as Item,
  type ExperimentalSidebarHeaderProps,
} from '@get-bb/plugin-sdk/app';
import type { createWindowMode } from './window-mode.ts';

const newThread = '__bb__/new-thread';
const target = (event: MouseEvent) => event.metaKey || event.ctrlKey ? 'split' : 'current';

function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return <Tooltip.Root>
    <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content className="pa-mode-menu pa-mode-tip" sideOffset={6}>
      {label}
    </Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>;
}

function Badge({ badge }: { badge: Item['badge'] }) {
  if (!badge) return null;
  const { count, tone = 'neutral' } = badge;
  return <span aria-hidden="true" className="pa-mode-badge" data-tone={tone}>
    {count === undefined ? '' : count > 9 ? '9+' : count}
  </span>;
}

function Destination({ item }: { item: Item }) {
  const { activeItemId, actions } = useNavigation();
  const split = useSplit(item.id);
  const label = [item.label, item.badge?.label, item.shortcut?.label].filter(Boolean).join(', ');
  return <Context.Root>
    <Context.Trigger asChild>
      <span className="pa-mode-destination" data-nav-rail-item={item.id}>
        <Tip label={label}>
          <button type="button" className="pa-mode-rail-button"
            aria-label={label} aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
            aria-current={activeItemId === item.id ? 'page' : undefined}
            aria-busy={item.isLoading || undefined} disabled={item.isDisabled}
            {...split.splitProps}
            onClick={event => actions.activate(item.id, { target: target(event) })}>
            <NavigationIcon icon={item.icon} />
            <Badge badge={item.badge} />
          </button>
        </Tip>
      </span>
    </Context.Trigger>
    <Context.Portal><Context.Content className="pa-mode-menu" aria-label={`${item.label} options`}>
      {item.pluginId && <>
        {split.isAvailable && <Context.Item onSelect={() => actions.activate(item.id, { target: 'split' })}>
          <Icon name="Columns2" /> Open in split
        </Context.Item>}
        <Context.Item onSelect={() => actions.openDetails(item.id)}><Icon name="Info" /> View details</Context.Item>
        <Context.Separator />
      </>}
      <Context.Item onSelect={() => actions.setVisible(item.id, false)}><Icon name="EyeOff" /> Hide from rail</Context.Item>
      <Context.Item onSelect={() => actions.openCustomize()}><Icon name="SlidersHorizontal" /> Customize navigation</Context.Item>
      {item.pluginId && <>
        <Context.Separator />
        <Context.Item onSelect={() => { void actions.disablePlugin(item.id).catch(() => {}); }}>
          <Icon name="Unavailable" /> Disable
        </Context.Item>
      </>}
    </Context.Content></Context.Portal>
  </Context.Root>;
}

export function Rail() {
  const { items, isHomeActive, actions } = useNavigation();
  const destinations = items.filter(item => item.action.kind !== 'new-thread');
  const hidden = destinations.filter(item => !item.isVisible);
  const hiddenWithBadge = hidden.filter(item => item.badge);
  const highest = ['critical', 'warning', 'neutral'].find(tone =>
    hiddenWithBadge.some(item => (item.badge?.tone ?? 'neutral') === tone));
  return <Tooltip.Provider>
    <div className="pa-mode-rail" data-testid="app-nav-rail">
      <Tip label="Home">
        <button type="button" className="pa-mode-rail-button"
          aria-label="Home" aria-current={isHomeActive ? 'page' : undefined}
          onClick={event => actions.goHome({ target: target(event) === 'split' ? 'tab' : 'current' })}>
          <Icon name="Home" />
        </button>
      </Tip>
      {destinations.filter(item => item.isVisible).map(item => <Destination key={item.id} item={item} />)}
      <Dropdown.Root>
        <Dropdown.Trigger asChild>
          <button type="button" className="pa-mode-rail-button" aria-label={
            ['More', ...hiddenWithBadge.map(item => `${item.label}: ${item.badge?.label}`)].join(', ')
          } title="More">
            <Icon name="MoreHorizontal" />
            {highest && <span className="pa-mode-badge" data-tone={highest} />}
          </button>
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content className="pa-mode-menu" side="right" align="start" sideOffset={12} data-testid="nav-rail-more-menu">
            {hidden.map(item => <Dropdown.Item key={item.id}
              disabled={item.isDisabled || item.isLoading}
              onSelect={() => actions.activate(item.id, { target: 'current' })}>
              <NavigationIcon icon={item.icon} /> {item.label}
              {item.badge && <><span className="sr-only">, {item.badge.label}</span><Badge badge={item.badge} /></>}
            </Dropdown.Item>)}
            {hidden.length > 0 && <Dropdown.Separator />}
            <Dropdown.Item onSelect={() => actions.openCustomize()}><Icon name="SlidersHorizontal" /> Customize navigation</Dropdown.Item>
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
    </div>
  </Tooltip.Provider>;
}

function NewThread() {
  const { items, actions, isShortcutModifierHeld } = useNavigation();
  const split = useSplit(newThread);
  const item = items.find(candidate => candidate.id === newThread);
  if (!item) return null;
  return <button type="button" className="pa-mode-new-thread" disabled={item.isDisabled}
    aria-label={item.label} title={item.label} aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
    {...split.splitProps} onClick={event => actions.activate(item.id, { target: target(event) })}>
    <NavigationIcon icon={item.icon} />
    <span className="pa-mode-new-label">{item.label}</span>
    {isShortcutModifierHeld && item.shortcut && <kbd>{item.shortcut.label}</kbd>}
  </button>;
}

export function ModeSwitch({ state }: {
  state: ReturnType<typeof createWindowMode>;
}) {
  const mode = useSyncExternalStore(state.subscribe, state.get);
  const unavailable = useSyncExternalStore(state.subscribe, state.unavailable);
  return <Tooltip.Provider>
    <div className="pa-mode-switch" role="radiogroup" aria-label="PA Mode"
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const focusedMode = (event.target as HTMLElement).dataset.mode;
        const next = event.key === 'Home' ? 'simple' : event.key === 'End' ? 'builder'
          : focusedMode === 'builder' ? 'simple' : 'builder';
        state.set(next);
        event.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${next}"]`)?.focus();
      }}>
      {(['simple', 'builder'] as const).map(value => {
        const label = value === 'simple' ? 'Simple' : 'Builder';
        return <Tip key={value} label={unavailable ? `${label}. Shared mode unavailable.` : `${label} on all BB windows`}>
          <button type="button" role="radio" aria-label={label} aria-checked={mode === value}
            tabIndex={(mode ?? 'simple') === value ? 0 : -1} data-mode={value}
            onClick={() => state.set(value)}>
            <Icon name={value === 'simple' ? 'MessageSquare' : 'Code'} aria-hidden="true" />
          </button>
        </Tip>;
      })}
    </div>
    {unavailable && <span className="sr-only" role="status">PA Mode could not reach the shared setting. Try again when BB reconnects.</span>}
  </Tooltip.Provider>;
}

export function Header({ state, width, controlSize }: ExperimentalSidebarHeaderProps & {
  state: ReturnType<typeof createWindowMode>;
}) {
  const iconOnly = width > 0 && width < controlSize * 3 + 85;
  return <div className="pa-mode-header" data-icon-only={iconOnly || undefined}>
    <NewThread />
    <ModeSwitch state={state} />
  </div>;
}
