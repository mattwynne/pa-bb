import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { hidingTargets, hiddenAttribute, mountHiding } from '../selectors.ts';

function fixture() {
  return new JSDOM(`
    <div data-app-composer-role="primary" data-promptbox-shell>
      <span hidden data-pa-mode-routing="ready"></span>
      <div data-new-thread-footer>
        <button data-promptbox-project-control aria-label="Project: No project" id="project"></button>
        <button aria-label="Environment" data-promptbox-shrinkable-control id="environment"></button>
        <button aria-label="Provider, model and reasoning" id="model"></button>
        <button aria-label="Branch" id="branch"></button>
        <textarea id="composer"></textarea>
      </div>
    </div>
    <div data-testid="thread-secondary-panel-top-chrome"><div role="toolbar" aria-label="Right panel views">
      <div data-tab-pill id="diff"><span data-icon="FileDiff"></span></div>
      <div data-tab-pill id="terminal"><span data-icon="Terminal"></span></div>
      <div data-tab-pill id="info"><span data-icon="Info"></span></div>
    </div></div>
    <button id="unrelated" aria-label="Environment"></button>
    <div data-testid="new-tab-actions">
      <div id="launcher"><button data-panel-new-tab-item id="file-search-result-start-terminal"></button></div>
    </div>
    <div data-file-preview-scroll-container id="panel"><div data-app-terminal aria-label="Terminal"></div></div>
  `);
}
const hidden = (doc: Document) => [...doc.querySelectorAll(`[${hiddenAttribute}]`)].map(el => el.id).sort();
const expected = ['branch', 'diff', 'environment', 'launcher', 'panel', 'project', 'terminal'];

test('selectors recognize only the coding controls and scoped panel targets', () => {
  const dom = fixture();
  assert.deepEqual([...hidingTargets(dom.window.document)!].map(el => el.id).sort(), expected);
  dom.window.close();
});

test('missing or ambiguous project selector restores every hidden control and recovers after it returns', async () => {
  const dom = fixture();
  const doc = dom.window.document;
  const controller = new AbortController();
  let simple = true;
  let change!: () => void;
  const dispose = mountHiding(doc, {
    isSimple: () => simple,
    subscribe(listener) { change = listener; return () => { change = () => {}; }; },
  }, controller.signal);
  assert.deepEqual(hidden(doc), expected);
  const project = doc.querySelector('#project')!;
  project.removeAttribute('data-promptbox-project-control');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), []);
  project.setAttribute('data-promptbox-project-control', '');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), expected);
  const environment = doc.querySelector('#environment')!;
  environment.setAttribute('aria-label', 'Workspace');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), []);
  environment.setAttribute('aria-label', 'Environment');
  await Promise.resolve();
  assert.deepEqual(hidden(doc), expected);
  simple = false;
  change();
  assert.deepEqual(hidden(doc), []);
  simple = true;
  change();
  controller.abort();
  dispose();
  assert.deepEqual(hidden(doc), []);
  project.remove();
  await Promise.resolve();
  assert.deepEqual(hidden(doc), []);
  dom.window.close();
});
