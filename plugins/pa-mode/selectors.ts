import { checkNames, controlNames, type Check, type Control, type HidingReport } from './diagnostics.ts';

// Private DOM in BB 0.50. Keep selectors scoped to their native surfaces.
export const selectors = {
  rootComposePanel: '#root-compose-main-panel[data-panel]',
  rootComposeHome: '[data-testid="root-compose-compact-home"]',
  rootComposePrompt: '[data-testid="root-compose-compact-composer"]',
  homepageRecents: '[data-testid="root-compose-compact-scroll-content"] section[data-root-compose-mobile-recents]',
  composer: '[data-app-composer-role="primary"][data-promptbox-shell]',
  newThread: '[data-new-thread-footer]',
  routing: '[data-pa-mode-routing]',
  followUp: '[data-follow-up-composer-footer]',
  permission: 'button[aria-label="Permission mode"]',
  permissionAnchor: 'button:has([title^="Permission mode: "])',
  projectSummary: '[data-option-display][title^="Project: "]',
  environmentSummary: '[data-option-display][title^="Environment: "]',
  environmentAction: 'button[aria-label="New thread in this environment"]',
  compactDetails: 'button[aria-label^="Thread details: "]',
  machineSummary: 'span:has(> [data-icon="Laptop"], > [data-icon="ComputerCloud"], > [data-plugin-icon-asset])',
  unknownMachineSummary: ':scope > span:has(> [data-icon-root])',
  project: 'button[data-promptbox-project-control][aria-label^="Project: "]',
  environmentAnchor: 'button[data-promptbox-shrinkable-control], button[data-promptbox-icon-only-control]',
  branchAnchor: '[data-icon="GitBranch"]',
  environment: 'button[aria-label="Environment"], button[aria-label="Machine"]',
  branch: 'button[aria-label="Branch"], [data-promptbox-hide-branch-compact]',
  terminalBody: '[data-app-terminal][aria-label="Terminal"]',
  terminalLoading: '[role="status"][aria-label="Loading terminal"]',
  diffBody: '[data-testid="git-diff-toolbar-layout"], [aria-label="Loading diff"]',
  changesContext: '[aria-label="Thread context before sending"]',
  changesToggle: 'button[id="thread-prompt-banner-git-toggle"][aria-controls="thread-prompt-banner-git-body"]',
  changesLabel: 'button[aria-label^="Changed files: "]',
  changesBody: '[id="thread-prompt-banner-git-body"]',
  changesAction: '[data-icon="GitMerge"]',
  activeTab: 'button[aria-pressed="true"]',
  rightPanelToolbar: '[role="toolbar"][aria-label="Right panel views"]',
  contents: '[data-file-preview-scroll-container]',
  terminalTabIcon: '[data-icon="Terminal"], [data-icon="ComputerTerminal01"]',
  diffTabIcon: '[data-icon="FileDiff"]',
  panelTab: '[data-tab-pill]',
  panelChrome: '[data-testid="thread-secondary-panel-top-chrome"]',
  diffTabLabel: 'button[aria-label^="Show diff panel"]',
  infoTabLabel: 'button[aria-label^="Show thread info panel"][aria-pressed="true"]',
  infoRows: '[data-bb-plugin-root][data-bb-plugin="core"] > div > dl > div > div',
  gitInfoOwner: '[data-bb-plugin="bb--git"]',
  gitInfoIcon: 'dt [data-icon="GitBranch"], dt [data-icon="GitMerge"], dt [data-icon="FileDiff"]',
  changesHeading: '[data-info-section] h3',
  changesSection: '[data-info-section]',
  panelLauncher: '[data-testid="new-tab-actions"]',
  terminalActionAnchor: '[id="file-search-result-start-terminal"], button[title="Start terminal"]',
  terminalAction: 'button[data-panel-new-tab-item][id="file-search-result-start-terminal"]',
} as const;

export function findHomepageSwitchHost(anchor: HTMLElement) {
  const prompt = anchor.closest(selectors.rootComposePrompt);
  const home = prompt?.parentElement;
  return home?.matches(selectors.rootComposeHome) && home.closest(selectors.rootComposePanel)
    ? home
    : null;
}

export const hiddenAttribute = 'data-pa-mode-hidden';

const infoLabels = new Set(['Project', 'Environment', 'Machine', 'Directory']);

function infoRowControl(term: Element, value: Element): Control | undefined {
  if (term.querySelector(':scope > span > [data-icon="Folder"]')) return 'info_project';
  if (term.querySelector(':scope > span > [data-icon="FolderOpen"]')) return 'info_directory';
  if (value.querySelector('button[aria-label="New thread in environment"], button:has([data-icon="MessageSquarePlus"])')) {
    return 'info_environment';
  }
  // Environment and machine rows can use the same provider icon. Use their
  // labels to distinguish those variants, including an unavailable environment.
  const label = term.textContent?.trim();
  if (label === 'Environment' && term.querySelector(':scope > span > :is([data-icon="Laptop"], [data-icon="AlertTriangle"], [data-icon="Zap"], span[aria-hidden="true"])')) {
    return 'info_environment';
  }
  if (label === 'Machine' && term.querySelector(':scope > span > :is([data-icon="Laptop"], [data-icon="ComputerCloud"], [data-icon="Zap"], span[aria-hidden="true"])')) {
    return 'info_machine';
  }
}

function hideEmptyInfoRowGroup(group: Element, targets: Map<Element, Control>) {
  const control = [...group.children].map(child => targets.get(child)).find(candidate => candidate !== undefined);
  if (!control) return;
  // BB attaches the divider to the row group itself. Empty plugin mounts
  // and plain headings or separators do not supply any row content.
  const hiddenOrWhitespace = (node: Node) =>
    node.nodeType === 1 ? targets.has(node as Element) : node.nodeType === 8 || !node.textContent?.trim();
  const empty = [...group.childNodes].every(node => {
    if (hiddenOrWhitespace(node)) return true;
    if (node.nodeType !== 1) return false;
    const child = node as Element;
    return (child.matches('[data-bb-plugin]') && [...child.childNodes].every(hiddenOrWhitespace)) ||
      child.matches('hr, h3:not(:has(*))');
  });
  if (empty) targets.set(group, control);
}

export function hidingTargets(doc: Document) {
  const targets = new Map<Element, Control>();
  const failed = new Set<Check>();
  const add = (control: Control, elements: Iterable<Element>) => {
    for (const element of elements) targets.set(element, control);
  };

  for (const section of doc.querySelectorAll(selectors.homepageRecents)) {
    if (!section.closest(selectors.rootComposeHome)?.closest(selectors.rootComposePanel)) continue;
    let hasPersonal = false;
    for (const row of section.querySelectorAll(':scope > ul > li')) {
      // BB uses /threads/:id only for proj_personal. Coding links include
      // /projects/:projectId. Keep the native anchors and their row order.
      const href = row.querySelector(':scope > a')?.getAttribute('href') ?? '';
      if (/^\/threads\/[^/?#]+$/.test(href)) {
        hasPersonal = true;
      } else {
        if (!/^\/projects\/[^/?#]+\/threads\/[^/?#]+$/.test(href)) failed.add('recent_thread_route_unrecognized');
        targets.set(row, 'homepage_recents');
      }
    }
    if (!hasPersonal && !section.querySelector(':scope > [role="status"]')) {
      targets.set(section, 'homepage_recents');
    }
  }

  for (const marker of doc.querySelectorAll(selectors.routing)) {
    if (!marker.closest(selectors.composer)) failed.add('composer_shell_missing');
    else if (!marker.closest(selectors.composer)?.querySelector(selectors.newThread)) failed.add('footer_missing');
  }

  for (const footer of doc.querySelectorAll(selectors.newThread)) {
    const composer = footer.closest(selectors.composer);
    const project = footer.querySelectorAll(selectors.project);
    if (!composer) failed.add('composer_shell_missing');
    else if (project.length !== 1) failed.add('project_picker_unrecognized');
    else if (composer.querySelector(selectors.routing)?.getAttribute('data-pa-mode-routing') !== 'ready') {
      failed.add('personal_project_pending');
    } else add('project', project);

    const environment = footer.querySelectorAll(selectors.environment);
    add('environment', environment);
    const environmentRow = environment[0]?.parentElement ?? project[0]?.parentElement;
    for (const anchor of environmentRow?.querySelectorAll(selectors.environmentAnchor) ?? []) {
      if (!anchor.matches(`${selectors.environment}, ${selectors.project}`)) failed.add('environment_picker_unrecognized');
    }
  }

  for (const footer of doc.querySelectorAll(`${selectors.newThread}, ${selectors.followUp}`)) {
    const composer = footer.closest(selectors.composer);
    if (!composer) continue;
    const permission = footer.querySelectorAll(selectors.permission);
    const followUp = footer.matches(selectors.followUp);
    const permissionState = composer.querySelector(selectors.routing)?.getAttribute('data-pa-mode-permission');

    if (!followUp && permissionState === 'unavailable') failed.add('permission_auto_unavailable');
    else if (!followUp && permissionState !== 'ready' && permission.length) failed.add('permission_auto_pending');
    else add('permission', permission);
    for (const anchor of footer.querySelectorAll(selectors.permissionAnchor)) {
      if (!anchor.matches(selectors.permission)) failed.add('permission_picker_unrecognized');
    }

    if (!followUp) continue;
    const projects = footer.querySelectorAll(selectors.projectSummary);
    const environments = footer.querySelectorAll(selectors.environmentSummary);
    const actions = footer.querySelectorAll(selectors.environmentAction);
    add('project', projects);
    add('environment', actions);
    for (const environment of environments) {
      // BB puts a provider icon beside the label in the same wrapper.
      const wrapper = environment.parentElement;
      const icon = wrapper?.querySelector(':scope > [data-icon-root], :scope > [role="img"]');
      add('environment', wrapper && icon && wrapper.children.length === 2 ? [wrapper] : [environment]);
    }
    const groups = new Set([...projects, ...actions].map(item => item.parentElement));
    for (const group of groups) {
      if (!group) continue;
      add('environment', group.querySelectorAll(`:scope > ${selectors.machineSummary}`));
      for (const candidate of group.querySelectorAll(selectors.unknownMachineSummary)) {
        if (!candidate.matches(selectors.machineSummary)) failed.add('environment_picker_unrecognized');
      }
    }
    for (const detail of footer.querySelectorAll(selectors.compactDetails)) {
      add(detail.querySelector(selectors.branchAnchor) ? 'branch' : 'environment', [detail]);
    }
  }

  for (const composer of doc.querySelectorAll(selectors.composer)) {
    for (const icon of composer.querySelectorAll(selectors.branchAnchor)) {
      if (!icon.closest(selectors.branch) && !targets.has(icon.closest(selectors.compactDetails)!)) failed.add('branch_unrecognized');
    }
    add('branch', composer.querySelectorAll(selectors.branch));
  }

  for (const context of doc.querySelectorAll(selectors.changesContext)) {
    const toggle = context.querySelector(selectors.changesToggle);
    const body = context.querySelector(selectors.changesBody);
    if (!toggle && (body || context.querySelector(selectors.changesLabel))) {
      failed.add('changes_toggle_unrecognized');
    } else if (toggle) {
      add('changes', body ? [toggle, body] : [toggle]);
    }
    for (const action of context.querySelectorAll(selectors.changesAction)) {
      if (!action.parentElement?.querySelector(selectors.branch)) failed.add('changes_action_unrecognized');
      else add('branch', [action.parentElement]);
    }
    const row = toggle?.parentElement;
    if (row?.parentElement === context &&
      [...row.children].every(child => targets.has(child)) &&
      [...context.children].every(child => child === row || targets.has(child))) {
      add('changes', [context]);
    }
  }

  for (const chrome of doc.querySelectorAll(selectors.panelChrome)) {
    const toolbar = chrome.querySelector(selectors.rightPanelToolbar);
    if (!toolbar) {
      failed.add('panel_toolbar_missing');
      continue;
    }
    const codingTabs = [
      { control: 'diff', evidence: `${selectors.diffTabIcon}, ${selectors.diffTabLabel}`, check: 'diff_tab_unrecognized' },
      { control: 'terminal', evidence: selectors.terminalTabIcon, check: 'terminal_tab_unrecognized' },
    ] as const;
    let activeCodingTab: Control | undefined;
    for (const { control, evidence, check } of codingTabs) {
      for (const marker of toolbar.querySelectorAll(evidence)) {
        const tab = marker.closest(selectors.panelTab);
        if (!tab) {
          failed.add(check);
          continue;
        }
        add(control, [tab]);
        if (tab.querySelector(selectors.activeTab)) activeCodingTab = control;
      }
    }
    const infoActive = toolbar.querySelector(selectors.infoTabLabel);
    if (activeCodingTab || infoActive) {
      const content = chrome.parentElement?.nextElementSibling;
      if (!content || content.tagName !== 'DIV') failed.add('panel_content_unrecognized');
      else if (activeCodingTab) add(activeCodingTab, [content]);
      else {
        for (const icon of content.querySelectorAll(selectors.gitInfoIcon)) {
          if (!icon.closest(selectors.gitInfoOwner)) continue;
          const term = icon.closest('dt');
          if (!term?.parentElement?.querySelector('dd')) failed.add('git_info_row_unrecognized');
          else add(icon.matches(selectors.diffTabIcon) ? 'changes' : 'branch', [term.parentElement]);
        }
        for (const heading of content.querySelectorAll(selectors.changesHeading)) {
          const section = heading.closest(selectors.changesSection);
          if (section?.closest(selectors.gitInfoOwner) && heading.textContent?.startsWith('Uncommitted files')) add('changes', [section]);
        }
        for (const group of content.querySelectorAll(selectors.infoRows)) {
          for (const row of group.querySelectorAll(':scope > div:has(> dt)')) {
            const [term, value] = row.children;
            const control = term?.matches('dt') && value?.matches('dd') && row.children.length === 2
              ? infoRowControl(term, value) : undefined;
            if (control) add(control, [row]);
            else if (infoLabels.has(row.querySelector(':scope > dt')?.textContent?.trim() ?? '')) {
              failed.add('info_row_unrecognized');
            }
          }
          hideEmptyInfoRowGroup(group, targets);
        }
      }
    }
  }

  for (const launcher of doc.querySelectorAll(selectors.panelLauncher)) {
    for (const item of launcher.querySelectorAll(selectors.terminalActionAnchor)) {
      if (!item.matches(selectors.terminalAction) || !item.parentElement) failed.add('terminal_launcher_unrecognized');
      else add('terminal', [item.parentElement]);
    }
  }
  for (const content of doc.querySelectorAll(`${selectors.terminalBody}, ${selectors.terminalLoading}`)) {
    add('terminal', [content.closest(selectors.contents) ?? content]);
  }
  for (const content of doc.querySelectorAll(selectors.diffBody)) {
    add('diff', [content.closest(selectors.contents) ?? content]);
  }
  return { targets, failed };
}

export function mountHiding(doc: Document, state: {
  isSimple(): boolean;
  subscribe(listener: () => void): () => void;
}, signal: AbortSignal, onReportChange: () => void = () => {}) {
  if (signal.aborted) return {
    stop: () => {},
    report: (): HidingReport => ({ hidden: [], failed: [], surface: 'no_composer', visibility: 'hidden' }),
  };
  let owned = new Map<Element, Control>();
  let failures = new Set<Check>();
  const window = doc.defaultView!;
  function reconcile() {
    const { targets, failed } = state.isSimple() ? hidingTargets(doc) : { targets: new Map<Element, Control>(), failed: new Set<Check>() };
    for (const item of owned.keys()) if (!targets.has(item)) item.removeAttribute(hiddenAttribute);
    for (const item of targets.keys()) if (!owned.has(item)) item.setAttribute(hiddenAttribute, '');
    owned = targets;
    failures = failed;
    onReportChange();
  }
  function report(): HidingReport {
    const hidden = new Set<Control>();
    const failed = new Set(failures);
    const composers = [...doc.querySelectorAll(selectors.composer)].filter(
      composer => !composer.closest('[inert]') && composer.getClientRects().length,
    );
    const hasNew = composers.some(composer => composer.querySelector(`${selectors.newThread}, ${selectors.routing}`));
    const hasExisting = composers.some(composer => !composer.querySelector(`${selectors.newThread}, ${selectors.routing}`));
    for (const [target, control] of owned) {
      if (!target.isConnected) continue;
      if (window.getComputedStyle(target).display === 'none') hidden.add(control);
      else failed.add('hidden_style_missing');
    }
    return {
      hidden: controlNames.filter(control => hidden.has(control)),
      failed: checkNames.filter(check => failed.has(check)),
      surface: hasNew ? hasExisting ? 'mixed' : 'new_thread' : hasExisting ? 'existing_thread' : 'no_composer',
      visibility: doc.visibilityState === 'visible' ? 'visible' : 'hidden',
    };
  }
  const observer = new window.MutationObserver(records => {
    if (records.some(record => record.type === 'attributes' ||
      (record.target instanceof window.Element ? record.target : record.target.parentElement)?.closest(selectors.infoRows) ||
      [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1))) reconcile();
  });
  observer.observe(doc.body, {
    subtree: true, childList: true, attributes: true, characterData: true,
    attributeFilter: [
      'data-pa-mode-routing', 'data-pa-mode-permission', 'data-new-thread-footer', 'data-follow-up-composer-footer', 'inert', 'data-promptbox-project-control',
      'aria-label', 'aria-controls', 'aria-pressed', 'data-app-terminal',
      'data-app-composer-role', 'data-promptbox-shell', 'data-icon', 'data-testid', 'id', 'role',
      'data-promptbox-shrinkable-control', 'data-promptbox-icon-only-control',
      'data-promptbox-hide-branch-compact', 'data-tab-pill', 'data-panel-new-tab-item', 'title',
      'aria-hidden', 'data-bb-plugin-root', 'data-bb-plugin', 'data-root-compose-mobile-recents', 'href',
    ],
  });
  const unsubscribe = state.subscribe(reconcile);
  const stop = () => {
    observer.disconnect();
    unsubscribe();
    for (const item of owned.keys()) item.removeAttribute(hiddenAttribute);
    owned.clear();
    signal.removeEventListener('abort', stop);
  };
  signal.addEventListener('abort', stop, { once: true });
  reconcile();
  return { stop, report };
}
