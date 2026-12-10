import { definePluginApp, useComposer } from '@get-bb/plugin-sdk/app';
import { useEffect, useSyncExternalStore } from 'react';
import { Header, Rail } from './navigation.tsx';
import { mountHiding } from './selectors.ts';
import { createWindowMode } from './window-mode.ts';
import './app.css';

// The BB composer SDK uses this core project ID for “Don't work in a project”.
const personalProject = 'proj_personal';

export default definePluginApp(app => {
  const state = createWindowMode();
  function PersonalSelection() {
    const composer = useComposer();
    const mode = useSyncExternalStore(state.subscribe, state.get);
    const projectId = composer.selection?.projectId;
    useEffect(() => {
      if (mode !== 'simple' || !projectId || projectId === personalProject) return;
      void composer.setSelection({ projectId: personalProject }).catch(() => {
        // Leave the picker visible if BB could not select the personal project.
      });
    }, [mode, projectId, composer.key]);
    return mode === 'builder' ? null : <span hidden data-pa-mode-routing={projectId === personalProject ? 'ready' : 'waiting'} />;
  }

  app.composer.customize({
    id: 'personal-project',
    scopes: ['new-thread'],
    banners: [{ id: 'route-personal', chrome: 'bare', component: PersonalSelection }],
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
    run: () => { state.set(state.get() === 'simple' ? 'builder' : 'simple'); },
  });
  app.contentScripts.register({
    id: 'window-mode',
    mount({ pluginId, signal }) {
      const hiding = mountHiding(document, {
        isSimple: () => state.get() === 'simple',
        subscribe: state.subscribe,
      }, signal);
      const stopState = state.start(window, pluginId, signal, hiding.report);
      return () => { hiding.stop(); stopState(); };
    },
  });
});
