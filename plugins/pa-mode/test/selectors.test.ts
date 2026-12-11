import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { findHomepageSwitchHost, hidingTargets, hiddenAttribute, mountHiding } from '../selectors.ts';

test('the homepage switch mounts only in the verified New thread layout', () => {
  const dom = new JSDOM(`
    <div id="root-compose-main-panel" data-panel>
      <div data-testid="root-compose-compact-home">
        <div data-testid="root-compose-compact-composer"><span id="home"></span></div>
      </div>
    </div>
    <div data-testid="root-compose-compact-home">
      <div data-testid="root-compose-compact-composer"><span id="other"></span></div>
    </div>
  `);
  const doc = dom.window.document;
  const home = doc.querySelector<HTMLElement>('#home')!;
  const host = findHomepageSwitchHost(home);
  assert.equal(host, home.parentElement?.parentElement);
  assert.equal(findHomepageSwitchHost(doc.querySelector<HTMLElement>('#other')!), null);
  host?.removeAttribute('data-testid');
  assert.equal(findHomepageSwitchHost(home), null);
  dom.window.close();
});

function fixture() {
  return new JSDOM(`
    <style>[data-pa-mode-hidden] { display: none !important; }</style>
    <div data-app-composer-role="primary" data-promptbox-shell>
      <span hidden data-pa-mode-routing="ready"></span>
      <div data-new-thread-footer>
        <button data-promptbox-project-control aria-label="Project: No project" id="project"></button>
        <button aria-label="Environment" data-promptbox-shrinkable-control id="environment"></button>
        <button aria-label="Provider, model and reasoning" id="model"></button>
        <button aria-label="Branch" id="branch"><span data-icon="GitBranch"></span></button>
        <textarea id="composer"></textarea>
      </div>
    </div>
    <div data-testid="thread-secondary-panel-top-chrome"><div role="toolbar" aria-label="Right panel views">
      <div data-tab-pill id="diff"><span data-icon="FileDiff"></span></div>
      <div data-tab-pill id="terminal"><span data-icon="Terminal"></span></div>
      <div data-tab-pill id="info"><span data-icon="Info"></span></div>
    </div></div>
    <div aria-label="Thread context before sending">
      <div><button id="thread-prompt-banner-git-toggle" aria-controls="thread-prompt-banner-git-body" aria-label="Changed files: synthetic"></button></div>
      <div id="thread-prompt-banner-git-body"></div>
    </div>
    <button id="unrelated" aria-label="Environment"></button>
    <div data-testid="new-tab-actions">
      <div id="launcher"><button data-panel-new-tab-item id="file-search-result-start-terminal"></button></div>
    </div>
    <div data-file-preview-scroll-container id="panel"><div data-app-terminal aria-label="Terminal"></div></div>
  `);
}
const hidden = (doc: Document) => [...doc.querySelectorAll(`[${hiddenAttribute}]`)].map(el => el.id).filter(Boolean).sort();
const expected = ['branch', 'diff', 'environment', 'launcher', 'panel', 'project', 'terminal', 'thread-prompt-banner-git-body', 'thread-prompt-banner-git-toggle'];

test('selectors recognize only the coding controls and scoped panel targets', () => {
  const dom = fixture();
  assert.deepEqual([...hidingTargets(dom.window.document).targets.keys()].map(el => el.id).filter(Boolean).sort(), expected);
  dom.window.close();
});

test('one failed check leaves its own control visible and preserves other hiding', async () => {
  const dom = fixture();
  const doc = dom.window.document;
  const controller = new AbortController();
  let simple = true;
  let change!: () => void;
  const hiding = mountHiding(doc, {
    isSimple: () => simple,
    subscribe(listener) { change = listener; return () => { change = () => {}; }; },
  }, controller.signal);
  assert.deepEqual(hidden(doc), expected);
  const project = doc.querySelector('#project')!;
  project.removeAttribute('data-promptbox-project-control');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), expected.filter(id => id !== 'project'));
  assert.deepEqual(hiding.report().failed, ['project_picker_unrecognized']);
  assert.deepEqual(hiding.report().hidden, ['environment', 'branch', 'changes', 'diff', 'terminal']);
  project.setAttribute('data-promptbox-project-control', '');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), expected);
  const environment = doc.querySelector('#environment')!;
  environment.setAttribute('aria-label', 'Workspace');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), expected.filter(id => id !== 'environment'));
  assert.deepEqual(hiding.report().failed, ['environment_picker_unrecognized']);
  environment.setAttribute('aria-label', 'Environment');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), expected);
  const diff = doc.querySelector('#diff')!;
  const branch = doc.querySelector('#branch')!;
  diff.removeAttribute('data-tab-pill');
  branch.setAttribute('aria-label', 'Unrecognised branch');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), expected.filter(id => id !== 'diff' && id !== 'branch'));
  assert.deepEqual(hiding.report().failed, ['branch_unrecognized', 'diff_tab_unrecognized']);
  simple = false;
  change();
  assert.deepEqual(hidden(doc), []);
  simple = true;
  change();
  controller.abort();
  hiding.stop();
  assert.deepEqual(hidden(doc), []);
  project.remove();
  await Promise.resolve();
  assert.deepEqual(hidden(doc), []);
  dom.window.close();
});

test('pending personal selection affects only the project picker', () => {
  const dom = fixture();
  const doc = dom.window.document;
  doc.querySelector('[data-pa-mode-routing]')!.setAttribute('data-pa-mode-routing', 'waiting');
  const result = hidingTargets(doc);
  assert.deepEqual([...result.failed], ['personal_project_pending']);
  assert.deepEqual([...result.targets.keys()].map(node => node.id).filter(Boolean).sort(),
    expected.filter(id => id !== 'project'));
  dom.window.close();
});

test('Simple hides existing workspace summaries and permission without selecting a value', () => {
  const dom = new JSDOM(`
    <div data-promptbox-shell data-app-composer-role="primary">
      <div data-follow-up-composer-footer>
        <div>
          <div data-option-display title="Project: synthetic" id="project"></div>
          <span id="machine"><svg data-icon-root data-icon="Laptop"></svg><span>Device</span></span>
          <button aria-label="New thread in this environment" id="action"></button>
          <button aria-label="Thread details: synthetic" id="branch"><svg data-icon="GitBranch"></svg></button>
        </div>
        <button aria-label="Permission mode" id="permission"><span title="Permission mode: Full">Full</span></button>
        <button aria-label="Provider, model and reasoning" id="model"></button>
      </div>
    </div>
  `);
  const doc = dom.window.document;
  const result = hidingTargets(doc);
  assert.deepEqual([...result.targets].map(([el, key]) => [el.id, key]).sort(), [
    ['action', 'environment'], ['branch', 'branch'], ['machine', 'environment'],
    ['permission', 'permission'], ['project', 'project'],
  ]);
  const permission = doc.querySelector('#permission')!;
  permission.setAttribute('aria-label', 'Unknown');
  const changed = hidingTargets(doc);
  assert.ok(!changed.targets.has(permission));
  assert.ok(changed.targets.has(doc.querySelector('#project')!));
  assert.deepEqual([...changed.failed], ['permission_picker_unrecognized']);
  assert.equal(permission.textContent, 'Full');
  dom.window.close();
});

test('new-thread permission hides only after Auto is confirmed', () => {
  const dom = fixture();
  const doc = dom.window.document;
  const marker = doc.querySelector('[data-pa-mode-routing]')!;
  const permission = doc.createElement('button');
  permission.setAttribute('aria-label', 'Permission mode');
  doc.querySelector('[data-new-thread-footer]')!.append(permission);

  for (const [state, failure] of [
    ['waiting', 'permission_auto_pending'],
    ['unavailable', 'permission_auto_unavailable'],
    ['ready', null],
  ] as const) {
    marker.setAttribute('data-pa-mode-permission', state);
    const result = hidingTargets(doc);
    assert.equal(result.targets.has(permission), !failure);
    assert.deepEqual([...result.failed], failure ? [failure] : []);
  }
  dom.window.close();
});
