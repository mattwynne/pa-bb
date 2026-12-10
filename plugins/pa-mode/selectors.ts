// Private DOM in BB 0.50. Keep selectors scoped to the composer and panel chrome.
export const selectors = {
  composer: '[data-app-composer-role="primary"][data-promptbox-shell]',
  newThread: '[data-new-thread-footer]',
  routing: '[data-pa-mode-routing]',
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
  tabIcon: '[data-icon="Terminal"], [data-icon="ComputerTerminal01"], [data-icon="FileDiff"]',
  panelTab: '[data-tab-pill]',
  panelChrome: '[data-testid="thread-secondary-panel-top-chrome"]',
  diffTabLabel: 'button[aria-label^="Show diff panel"]',
  infoTabLabel: 'button[aria-label^="Show thread info panel"][aria-pressed="true"]',
  gitInfoIcon: 'dt [data-icon="GitBranch"], dt [data-icon="GitMerge"], dt [data-icon="FileDiff"]',
  changesHeading: '[data-info-section] h3',
  changesSection: '[data-info-section]',
  panelLauncher: '[data-testid="new-tab-actions"]',
  terminalAction: 'button[data-panel-new-tab-item][id="file-search-result-start-terminal"]',
} as const;

export const hiddenAttribute = 'data-pa-mode-hidden';

export function hidingTargets(doc: Document): Set<Element> | null {
  const targets = new Set<Element>();
  for (const marker of doc.querySelectorAll(`${selectors.newThread}, ${selectors.routing}`)) {
    if (!marker.closest(selectors.composer)) return null;
  }
  for (const composer of doc.querySelectorAll(selectors.composer)) {
    const footer = composer.querySelector(selectors.newThread);
    const routing = composer.querySelector(selectors.routing);
    if (footer || routing) {
      // A missing footer, changed selector or unsettled project means the user needs the controls.
      if (!footer || routing?.getAttribute('data-pa-mode-routing') !== 'ready') return null;
      const project = footer.querySelectorAll(selectors.project);
      if (project.length !== 1) return null;
      targets.add(project[0]);
      const environmentControls = project[0].parentElement;
      if (!environmentControls) return null;
      for (const anchor of environmentControls.querySelectorAll(selectors.environmentAnchor)) {
        if (!anchor.matches(`${selectors.environment}, ${selectors.project}`)) return null;
      }
      for (const item of environmentControls.querySelectorAll(selectors.environment)) targets.add(item);
    }
    if (composer.querySelector(selectors.branchAnchor) && !composer.querySelector(selectors.branch)) return null;
    for (const item of composer.querySelectorAll(selectors.branch)) targets.add(item);
  }
  for (const context of doc.querySelectorAll(selectors.changesContext)) {
    const toggle = context.querySelector(selectors.changesToggle);
    const body = context.querySelector(selectors.changesBody);
    if (!toggle && (body || context.querySelector(selectors.changesLabel))) return null;
    if (toggle) targets.add(toggle);
    if (body) targets.add(body);
    for (const action of context.querySelectorAll(selectors.changesAction)) {
      if (!action.parentElement?.querySelector(selectors.branch)) return null;
      targets.add(action.parentElement);
    }
    const row = toggle?.parentElement;
    if (row?.parentElement === context &&
      [...row.children].every(child => targets.has(child)) &&
      [...context.children].every(child => child === row || targets.has(child))) {
      targets.add(context);
    }
  }
  for (const chrome of doc.querySelectorAll(selectors.panelChrome)) {
    const toolbar = chrome.querySelector(selectors.rightPanelToolbar);
    if (!toolbar) continue;
    const tabs = new Set<Element>();
    for (const evidence of toolbar.querySelectorAll(`${selectors.tabIcon}, ${selectors.diffTabLabel}`)) {
      const tab = evidence.closest(selectors.panelTab);
      if (!tab) return null;
      tabs.add(tab);
      targets.add(tab);
    }
    const hideContent = [...tabs].some(tab => tab.querySelector(selectors.activeTab));
    const infoActive = toolbar.querySelector(selectors.infoTabLabel);
    if (hideContent || infoActive) {
      // The active view follows the BB chrome stack.
      const content = chrome.parentElement?.nextElementSibling;
      if (!content || content.tagName !== 'DIV') return null;
      if (hideContent) {
        targets.add(content);
      } else {
        for (const icon of content.querySelectorAll(selectors.gitInfoIcon)) {
          const term = icon.closest('dt');
          if (!term?.parentElement?.querySelector('dd')) return null;
          targets.add(term.parentElement);
        }
        for (const heading of content.querySelectorAll(selectors.changesHeading)) {
          if (heading.textContent?.startsWith('Uncommitted files')) {
            targets.add(heading.closest(selectors.changesSection)!);
          }
        }
      }
    }
  }
  for (const launcher of doc.querySelectorAll(selectors.panelLauncher)) {
    for (const item of launcher.querySelectorAll(selectors.terminalAction)) {
      if (!item.parentElement) return null;
      targets.add(item.parentElement);
    }
  }
  for (const content of doc.querySelectorAll([selectors.terminalBody, selectors.terminalLoading, selectors.diffBody].join(', '))) {
    targets.add(content.closest(selectors.contents) ?? content);
  }
  return targets;
}

export function mountHiding(doc: Document, state: {
  isSimple(): boolean;
  subscribe(listener: () => void): () => void;
}, signal: AbortSignal) {
  if (signal.aborted) return () => {};
  let owned = new Set<Element>();
  function reconcile() {
    const next = state.isSimple() ? hidingTargets(doc) ?? new Set<Element>() : new Set<Element>();
    for (const item of owned) if (!next.has(item)) item.removeAttribute(hiddenAttribute);
    for (const item of next) if (!owned.has(item)) item.setAttribute(hiddenAttribute, '');
    owned = next;
  }
  const observer = new doc.defaultView!.MutationObserver(records => {
    if (state.isSimple() && records.some(record => record.type === 'attributes' ||
      [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1))) reconcile();
  });
  observer.observe(doc.body, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: [
      'data-pa-mode-routing', 'data-new-thread-footer', 'data-promptbox-project-control',
      'aria-label', 'aria-controls', 'aria-pressed', 'data-app-terminal',
      'data-app-composer-role', 'data-promptbox-shell', 'data-icon', 'data-testid', 'id', 'role',
      'data-promptbox-shrinkable-control', 'data-promptbox-icon-only-control',
      'data-promptbox-hide-branch-compact', 'data-tab-pill', 'data-panel-new-tab-item',
    ],
  });
  const unsubscribe = state.subscribe(reconcile);
  const stop = () => {
    observer.disconnect();
    unsubscribe();
    for (const item of owned) item.removeAttribute(hiddenAttribute);
    owned.clear();
    signal.removeEventListener('abort', stop);
  };
  signal.addEventListener('abort', stop, { once: true });
  reconcile();
  return stop;
}
