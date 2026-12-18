import { definePluginApp, experimental_useProviders, useComposer } from '@get-bb/plugin-sdk/app';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Header, ModeSwitch, Rail } from './navigation.tsx';
import { findHomepageSwitchHost, mountHiding } from './selectors.ts';
import { createWindowMode } from './window-mode.ts';
import { AgentEmailApproval } from './agent-email-approval.tsx';
import { approvalRenderer } from './agent-email.ts';
import './app.css';

// The BB composer SDK uses this core project ID for “Don't work in a project”.
const personalProject = 'proj_personal';

export default definePluginApp(app => {
  app.slots.pendingInteraction({ id: approvalRenderer, component: AgentEmailApproval });
  const state = createWindowMode();
  function HomepageSwitch() {
    const anchor = useRef<HTMLSpanElement>(null);
    const [mount, setMount] = useState<HTMLDivElement | null>(null);

    useLayoutEffect(() => {
      const host = anchor.current && findHomepageSwitchHost(anchor.current);
      if (!host) return;
      const node = host.ownerDocument.createElement('div');
      node.className = 'pa-mode-homepage-switch';
      host.prepend(node);
      setMount(node);
      return () => node.remove();
    }, []);

    // The homepage section slot sits below the composer or recents. Keep
    // ownership in the composer banner and render into its verified page.
    return <>
      <span ref={anchor} hidden />
      {mount && createPortal(<ModeSwitch state={state} />, mount)}
    </>;
  }

  function PersonalSelection() {
    const composer = useComposer();
    const mode = useSyncExternalStore(state.subscribe, state.get);
    const { projectId, providerId, permissionMode } = composer.selection ?? {};
    const { status, providers } = experimental_useProviders();
    const provider = providers.find(candidate => candidate.id === providerId);
    const supportsAuto = provider?.capabilities.permissionModes.includes('auto');
    const [autoRefused, setAutoRefused] = useState(false);

    useEffect(() => {
      if (mode !== 'simple' || !projectId || projectId === personalProject) return;
      void composer.setSelection({ projectId: personalProject }).catch(() => {
        // The visible project picker is the fallback.
      });
    }, [mode, projectId, composer.key]);

    useEffect(() => {
      setAutoRefused(false);
      if (mode !== 'simple' || projectId !== personalProject || !supportsAuto || permissionMode === 'auto') return;
      let current = true;
      void composer.setSelection({ permissionMode: 'auto' }).then(
        settled => { if (current && settled.permissionMode !== 'auto') setAutoRefused(true); },
        () => { if (current) setAutoRefused(true); },
      );
      return () => { current = false; };
    }, [mode, projectId, providerId, supportsAuto, permissionMode, composer.key]);

    const permission = supportsAuto && permissionMode === 'auto' ? 'ready'
      : status === 'error' || supportsAuto === false || autoRefused ? 'unavailable'
      : 'waiting';
    return mode !== 'simple' ? null : <span hidden
      data-pa-mode-routing={projectId === personalProject ? 'ready' : 'waiting'}
      data-pa-mode-permission={permission} />;
  }

  app.composer.customize({
    id: 'personal-project',
    scopes: ['new-thread'],
    banners: [
      { id: 'home-mode-switch', chrome: 'bare', component: HomepageSwitch },
      { id: 'route-personal', chrome: 'bare', component: PersonalSelection },
    ],
  });
  app.slots.experimental_sidebarNavigation({
    id: 'rail',
    title: 'PA Mode',
    description: 'Rail navigation with the Simple and Builder switch',
    placement: 'rail',
    component: Rail,
    headerComponent: props => <Header {...props} state={state} />,
  });
  app.commands.register({
    id: 'switch',
    title: 'PA Mode: switch Simple/Builder',
    defaultShortcut: { key: 'F7', mod: true, shift: true },
    run: () => { state.set(state.get() === 'builder' ? 'simple' : 'builder'); },
  });
  app.contentScripts.register({
    id: 'window-mode',
    mount({ pluginId, signal }) {
      const sidebarMode = 'data-pa-mode-personal-sidebar';
      const applySidebarMode = () => {
        const mode = state.get();
        const personalOnly = mode !== 'builder';
        if (mode !== null && personalOnly !== document.documentElement.hasAttribute(sidebarMode)) {
          const more = document.querySelector<HTMLButtonElement>(
            '[data-sidebar="content"] > [data-bb-plugin="thread-list"] [data-testid="sidebar-thread-list-more-trigger"][aria-expanded="true"]',
          );
          // Close the existing native menu before changing which entries it can show.
          // Desktop uses a Radix pointer trigger and compact BB uses a click trigger.
          if (more?.hasAttribute('aria-controls')) {
            more.dispatchEvent(new PointerEvent('pointerdown', {
              bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true,
            }));
          } else {
            more?.click();
          }
        }
        document.documentElement.toggleAttribute(sidebarMode, personalOnly);
      };
      const unsubscribeSidebar = state.subscribe(applySidebarMode);
      applySidebarMode();
      let onReportChange = () => {};
      const hiding = mountHiding(document, {
        isSimple: () => state.get() === 'simple',
        subscribe: state.subscribe,
      }, signal, () => onReportChange());
      const sync = state.start(window, pluginId, signal, hiding.report);
      onReportChange = sync.refreshReport;
      return () => {
        unsubscribeSidebar();
        document.documentElement.removeAttribute(sidebarMode);
        sync.stop();
        hiding.stop();
      };
    },
  });
});
