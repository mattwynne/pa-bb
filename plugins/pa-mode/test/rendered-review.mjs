import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { withPreview } from './preview.mjs';
import { withCodingFixture } from './coding-fixture.mjs';

const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? join(tmpdir(), 'pa-mode-evidence');
await mkdir(artifacts, { recursive: true });

async function reviewRecents({ browser, base, cli }, { project, thread }) {
  const page = await browser.newPage({
    viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true,
  });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const recent = page.locator('[data-root-compose-mobile-recents]');
  const mode = name => page.locator('.pa-mode-homepage-switch').getByRole('radio', { name });
  const links = () => recent.getByRole('link').evaluateAll(rows => rows.map(row => row.getAttribute('href')));
  const codingPath = `/projects/${project.id}/threads/${thread.id}`;
  try {
    await page.route(/\/sidebar-bootstrap(?:\?.*)?$/, async route => {
      const response = await route.fetch();
      const data = await response.json();
      const coding = data.projects.find(candidate => candidate.id === project.id);
      const template = coding.threads.find(candidate => candidate.id === thread.id);
      const latestAttentionAt = Math.max(template.latestAttentionAt,
        ...data.personalProject.threads.map(candidate => candidate.latestAttentionAt));
      // More coding rows than fit in the host's first-paint slice.
      coding.threads.push(...Array.from({ length: 24 }, (_, index) => ({
        ...template, id: `thr_synthetic_recent_${index}`, title: `Synthetic newer coding ${index}`,
        latestAttentionAt: latestAttentionAt + 5000 + index,
      })));
      await route.fulfill({ response, json: data });
    });
    await page.goto(base);
    await recent.locator(`a[href="${codingPath}"]`).waitFor({ state: 'attached' });
    await recent.waitFor({ state: 'hidden' });
    await page.screenshot({ path: join(artifacts, 'recent-empty-390.png') });
    await mode('Builder').click();
    await recent.getByRole('link', { name: /Open Synthetic coding thread/ }).waitFor();
    const emptyBuilder = await links();
    assert.ok(emptyBuilder.length > 24);
    assert.ok(emptyBuilder.every(path => path.startsWith('/projects/')));

    async function spawnPersonal(title) {
      const personal = JSON.parse(await cli('thread', 'spawn', '--project', 'proj_personal',
        '--provider', 'acp-pa-mode-review', '--title', title, '--prompt', 'Synthetic review', '--json'));
      await cli('thread', 'wait', personal.id, '--status', 'idle', '--timeout', '20s');
      return `/threads/${personal.id}`;
    }
    const older = await spawnPersonal('Synthetic older Personal');
    const newer = await spawnPersonal('Synthetic newer Personal');
    await page.reload();
    await recent.locator(`a[href="${older}"]`).waitFor();
    const full = await links();
    assert.ok(full.indexOf(older) > 24);
    assert.deepEqual(full.filter(path => path.startsWith('/threads/')), [newer, older]);
    const beforeSwitch = page.url();
    await mode('Builder').focus();
    await page.keyboard.press('ArrowLeft');
    await recent.locator(`a[href="${codingPath}"]`).waitFor({ state: 'hidden' });
    assert.deepEqual(await links(), [newer, older]);
    await page.screenshot({ path: join(artifacts, 'recent-simple-390.png') });
    await mode('Builder').click();
    await recent.locator(`a[href="${codingPath}"]`).waitFor();
    assert.deepEqual(await links(), full);
    assert.equal(page.url(), beforeSwitch);
    await mode('Simple').click();
    await recent.locator(`a[href="${older}"]`).click();
    await page.waitForURL(new URL(older, base).href);
    await recent.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    console.log('390px: empty and mixed Recent, native order and opening, live switching and older Personal rows verified');
  } finally {
    await page.goto('about:blank');
    await page.close();
  }
}

async function reviewSidebar({ browser, base, cli, root }, { project, thread, child }) {
  const personal = JSON.parse(await cli('thread', 'spawn', '--project', 'proj_personal',
    '--provider', 'acp-pa-mode-review', '--title', 'Synthetic pinned Personal', '--pinned',
    '--prompt', 'Synthetic review', '--json'));
  const grouped = JSON.parse(await cli('thread', 'spawn', '--project', project.id,
    '--provider', 'acp-pa-mode-review', '--title', 'Personal', '--prompt', 'Synthetic review', '--json'));
  await cli('thread', 'wait', personal.id, '--status', 'idle', '--timeout', '20s');
  await cli('thread', 'wait', grouped.id, '--status', 'idle', '--timeout', '20s');
  await cli('thread', 'pin', thread.id);
  const preference = (key, value) => cli('thread-list', 'prefs', 'set', key, value);
  const readPreferences = async () => JSON.parse(await cli('thread-list', 'prefs', 'list', '--json'));
  await cli('settings', 'ui', 'set', 'sidebar.threadListProvider', 'thread-list/thread-list');
  await preference('environmentGrouping', 'false');
  await preference('chronologicalSort', 'alpha');
  await preference('sortDirection', 'descending');

  for (const [width, organization] of [[1280, 'chronological'], [1280, 'project'], [390, 'machine']]) {
    await preference('organizationMode', organization);
    const preferences = await readPreferences();
    await cli('pa-mode', 'set', 'builder');
    const page = await browser.newPage({
      viewport: { width, height: 800 }, isMobile: width < 500, hasTouch: width < 500,
    });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(base);
      if (width < 500) await page.getByRole('button', { name: /Toggle sidebar/i }).first().click();
      const list = page.locator('[data-sidebar="content"] > [data-bb-plugin="thread-list"]');
      const row = id => list.locator(`a[data-sidebar-thread-id="${id}"]`);
      const pinned = list.locator('[data-sidebar-sticky-group]').filter({
        has: page.getByText('Pinned', { exact: true }),
      });
      const pinnedRow = id => pinned.locator(`a[data-sidebar-thread-id="${id}"]`);
      const mode = name => page.locator('.pa-mode-header:visible').getByRole('radio', { name });
      const visibleRows = () => list.locator('a[data-sidebar-thread-id]:visible')
        .evaluateAll(rows => rows.map(row => row.getAttribute('href')));
      await pinnedRow(thread.id).waitFor();
      await pinnedRow(personal.id).waitFor();
      await row(child.id).waitFor();
      await row(grouped.id).waitFor();
      const group = await row(grouped.id).evaluate(row =>
        row.closest('[data-sidebar-visibility-group]')?.getAttribute('data-sidebar-visibility-group'));
      if (organization === 'machine') assert.match(group, /^machine:/);
      else assert.equal(group, organization === 'project' ? `project:${project.id}` : 'threads');
      const builderRows = await visibleRows();
      await mode('Simple').click();
      await row(child.id).waitFor({ state: 'hidden' });
      assert.ok(await pinnedRow(thread.id).count(), 'Pinned coding row is present in native list');
      const simpleRows = await visibleRows();
      assert.ok(simpleRows.includes(`/threads/${personal.id}`));
      assert.deepEqual(simpleRows, builderRows.filter(href => href.startsWith('/threads/')));
      await page.screenshot({ path: join(artifacts, `sidebar-simple-${organization}-${width}.png`) });
      await mode('Builder').click();
      await row(child.id).waitFor();
      assert.deepEqual(await visibleRows(), builderRows);
      await page.screenshot({ path: join(artifacts, `sidebar-builder-${organization}-${width}.png`) });
      await mode('Simple').click();
      await row(child.id).waitFor({ state: 'hidden' });
      if (width >= 500) {
        await pinnedRow(personal.id).focus();
        await page.keyboard.press('Enter');
      } else {
        await pinnedRow(personal.id).tap();
      }
      await page.waitForURL(`**/threads/${personal.id}`);
      if (width < 500) await page.locator('[data-sidebar="panel"][data-state="open"]').waitFor({ state: 'hidden' });
      assert.deepEqual(await readPreferences(), preferences);
      console.log(`${width}px ${organization}: Pinned, nested and grouped filtering, Builder order and Personal navigation verified`);
    } catch (error) {
      await page.screenshot({ path: join(artifacts, `sidebar-failure-${organization}-${width}.png`) });
      throw error;
    } finally {
      await page.goto('about:blank');
      await page.close();
    }
  }
  await preference('organizationMode', 'project');
  await cli('thread', 'unpin', thread.id);
  await reviewProjectGroups({ browser, base, cli, root, preference, readPreferences }, { project, thread, personal });
}

async function reviewProjectGroups({ browser, base, cli, root, preference, readPreferences }, { project, thread, personal }) {
  async function createProject(name) {
    const folder = join(root, name.toLowerCase().replaceAll(' ', '-'));
    await mkdir(folder);
    return JSON.parse(await cli('project', 'create', '--name', name, '--root', folder, '--json'));
  }
  const expandedEmpty = await createProject('Expanded empty project');
  const collapsedEmpty = await createProject('Collapsed empty project');
  const collapsedPopulated = await createProject('Collapsed populated project');
  const mixed = await createProject('Mixed project');
  async function spawn(projectId, title, ...options) {
    const row = JSON.parse(await cli('thread', 'spawn', '--project', projectId, '--title', title,
      '--provider', 'acp-pa-mode-review', '--prompt', 'Synthetic review', ...options, '--json'));
    assert.equal(row.projectId, projectId);
    return row;
  }
  await spawn(collapsedPopulated.id, 'Synthetic collapsed coding thread');
  const mixedParent = await spawn(mixed.id, 'Synthetic mixed parent');
  const mixedChild = await spawn('proj_personal', 'Synthetic Personal descendant',
    '--parent-thread', mixedParent.id, '--parent-notifications', 'off');
  const hidden = await createProject('Hidden coding project');
  const hiddenThread = await spawn(hidden.id, 'Synthetic More coding thread');
  await preference('collapsedProjects', JSON.stringify([collapsedEmpty.id, collapsedPopulated.id]));
  await preference('hiddenGroups', JSON.stringify([`project:${hidden.id}`, 'threads']));
  const preferences = await readPreferences();

  for (const width of [1280, 390]) {
    const compact = width < 500;
    await cli('pa-mode', 'set', 'builder');
    const page = await browser.newPage({
      viewport: { width, height: 800 }, reducedMotion: 'reduce', isMobile: compact, hasTouch: compact,
    });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(base);
      if (compact) await page.locator('[data-sidebar="trigger"]:visible').first().tap();
      const list = page.locator('[data-sidebar="content"] > [data-bb-plugin="thread-list"]');
      const mode = name => page.locator('.pa-mode-header:visible').getByRole('radio', { name });
      const group = ({ id }) => list.locator(`[data-sidebar-visibility-group="project:${id}"]`);
      const heading = project => group(project).locator('[data-sidebar="group-label"]').first();
      const row = id => list.locator(`a[data-sidebar-thread-id="${id}"]`);
      const more = list.getByTestId('sidebar-thread-list-more-trigger');
      const moreProject = page.locator(`[data-sidebar-overflow-item="project:${hidden.id}"]`);
      const morePersonal = page.locator('[data-sidebar-overflow-item="threads"]');
      const moreCodingRow = page.locator(`[data-sidebar-overflow] a[data-sidebar-thread-id="${hiddenThread.id}"]`);
      async function openMore() {
        if (compact) await more.tap();
        else await more.click();
        await more.and(page.locator('[aria-expanded="true"]')).waitFor();
      }
      const projects = [project, expandedEmpty, collapsedEmpty, collapsedPopulated];
      async function assertBuilder() {
        for (const item of [...projects, mixed]) await heading(item).waitFor();
        await group(expandedEmpty).getByText('No threads', { exact: true }).waitFor();
        assert.equal(await group(collapsedEmpty).getByText('No threads', { exact: true }).count(), 0);
        for (const item of [collapsedEmpty, collapsedPopulated]) {
          await heading(item).getByRole('button', { name: `Expand ${item.name} section` }).waitFor();
        }
        await row(thread.id).waitFor();
        await row(mixedParent.id).waitFor();
        await row(mixedChild.id).waitFor();
      }

      await assertBuilder();
      await page.screenshot({ path: join(artifacts, `sidebar-project-groups-builder-${width}.png`) });
      await openMore();
      if (compact) await moreProject.tap();
      else await moreProject.press('ArrowRight');
      await moreCodingRow.waitFor();
      await cli('pa-mode', 'set', 'simple');
      await moreCodingRow.waitFor({ state: 'hidden' });
      for (const item of projects) {
        await group(item).waitFor({ state: 'hidden' });
        assert.equal(await group(item).count(), 1, 'Native group is still mounted');
      }
      await heading(mixed).waitFor({ state: 'hidden' });
      await row(mixedParent.id).waitFor({ state: 'hidden' });
      await row(mixedChild.id).waitFor();
      await row(personal.id).waitFor();
      assert.equal(await list.getByText('No threads', { exact: true }).filter({ visible: true }).count(), 0);
      await page.screenshot({
        path: join(artifacts, `sidebar-project-groups-simple-${width}.png`), animations: 'disabled',
      });
      assert.equal(await more.getAttribute('aria-expanded'), 'false');
      await openMore();
      await morePersonal.waitFor();
      await moreProject.waitFor({ state: 'hidden' });
      assert.equal(await moreProject.count(), 1, 'Native project entry is filtered in More');
      await cli('pa-mode', 'set', 'builder');
      await more.and(page.locator('[aria-expanded="false"]')).waitFor();
      // Compact BB keeps its drawer mounted offscreen after closing.
      if (!compact) await morePersonal.waitFor({ state: 'detached' });
      await assertBuilder();
      await openMore();
      await moreProject.waitFor();
      await page.keyboard.press('Escape');
      await more.and(page.locator('[aria-expanded="false"]')).waitFor();
      await assertBuilder();
      assert.deepEqual(await readPreferences(), preferences);
      await mode('Simple').click();
      await row(mixedChild.id).waitFor();
      if (compact) await row(mixedChild.id).tap();
      else await row(mixedChild.id).press('Enter');
      await page.waitForURL(`**/threads/${mixedChild.id}`);
      console.log(`${width}px: project headings, empty states, More, mixed descendants and Builder restoration verified`);
    } catch (error) {
      await page.screenshot({ path: join(artifacts, `sidebar-project-groups-failure-${width}.png`) });
      throw error;
    } finally {
      await page.goto('about:blank');
      await page.close();
    }
  }
  await preference('hiddenGroups', '[]');
  await preference('collapsedProjects', '[]');
  await cli('pa-mode', 'set', 'simple');
}

await withPreview(async setup => {
  const { browser, base, cli } = setup;
  await cli('plugin', 'install', fileURLToPath(new URL('../', import.meta.url)), '--yes', '--json');
  assert.deepEqual(JSON.parse(await cli('pa-mode', 'get')), { mode: 'simple' });
  await withCodingFixture(setup, async fixture => {
    const { thread } = fixture;
    await reviewRecents(setup, fixture);
    await reviewSidebar(setup, fixture);
    for (const width of process.env.BB_REVIEW_WIDTH ? [Number(process.env.BB_REVIEW_WIDTH)] : [1280, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 }, hasTouch: width < 500, isMobile: width < 500,
      });
      page.setDefaultTimeout(12000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(base);
      const group = page.locator('.pa-mode-header').getByRole('radiogroup', { name: 'PA Mode' });
      const homepage = page.locator('.pa-mode-homepage-switch').getByRole('radiogroup', { name: 'PA Mode' });
      const homeSimple = homepage.getByRole('radio', { name: 'Simple' });
      const homeBuilder = homepage.getByRole('radio', { name: 'Builder' });
      const simple = group.getByRole('radio', { name: 'Simple', checked: true });
      const builder = group.getByRole('radio', { name: 'Builder', checked: true });
      const mobileDrawer = page.locator('[data-sidebar="panel"][data-state="open"]');
      const toggleSidebar = () => page.getByRole('button', { name: /Toggle sidebar/i }).first().click();
      async function openSidebar() {
        if (width >= 500 || await mobileDrawer.count()) return;
        await toggleSidebar();
        await mobileDrawer.waitFor({ state: 'attached' });
      }
      async function closeSidebar() {
        if (width >= 500 || !await mobileDrawer.count()) return;
        const bounds = await mobileDrawer.boundingBox();
        assert.ok(bounds);
        await page.mouse.click(width - 12, 100);
        await mobileDrawer.waitFor({ state: 'detached' });
      }
      const projectPicker = page.getByRole('button', { name: /Project:/, includeHidden: true }).first();
      const environmentPicker = page.locator('[data-new-thread-footer] button[aria-label="Environment"]');
      const permissionPicker = page.locator('[data-new-thread-footer] button[aria-label="Permission mode"]');
      const executionControls = page.getByRole('button', { name: /Provider, model and reasoning/ });
      await homepage.getByRole('radio', { name: 'Simple', checked: true }).waitFor();
      const peerWidth = width < 500 ? 1280 : 390;
      const peer = await browser.newPage({
        viewport: { width: peerWidth, height: 800 }, isMobile: peerWidth < 500, hasTouch: peerWidth < 500,
      });
      peer.setDefaultTimeout(12000);
      await peer.goto(base);
      const peerHomepage = peer.locator('.pa-mode-homepage-switch');
      await peerHomepage.getByRole('radio', { name: 'Simple', checked: true }).waitFor();
      let peerNavigations = 0;
      peer.on('framenavigated', frame => { if (frame === peer.mainFrame()) peerNavigations++; });
      const switchBounds = await homepage.boundingBox();
      const composerBounds = await page.getByTestId('root-compose-compact-composer').boundingBox();
      assert.ok(switchBounds.y < 100 && switchBounds.y + switchBounds.height <= composerBounds.y);
      assert.ok(switchBounds.x >= 0 && switchBounds.x + switchBounds.width <= width);

      let navigations = 0;
      page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
      const beforeSwitch = page.url();
      await homeSimple.focus();
      await page.keyboard.press('ArrowRight');
      await projectPicker.waitFor();
      assert.equal(await homeBuilder.getAttribute('aria-checked'), 'true');
      assert.equal(await homeBuilder.getAttribute('tabindex'), '0');
      assert.ok(await homeBuilder.evaluate(element => element.matches(':focus-visible')));
      await executionControls.waitFor();
      await permissionPicker.waitFor();
      await peerHomepage.getByRole('radio', { name: 'Builder', checked: true }).waitFor();
      await peer.locator('[data-new-thread-footer] [data-promptbox-project-control]').waitFor();
      await projectPicker.click();
      await page.getByRole('option', { name: /Synthetic project/ }).click();
      await environmentPicker.waitFor();
      await page.screenshot({ path: join(artifacts, `homepage-builder-${width}.png`) });
      await openSidebar();
      await builder.waitFor();
      await closeSidebar();

      await homeSimple.click();
      await page.locator('[data-pa-mode-hidden][data-promptbox-project-control][aria-label="Project: No project"]').waitFor({ state: 'attached' });
      await environmentPicker.waitFor({ state: 'hidden' });
      await executionControls.waitFor();
      await page.locator('[data-pa-mode-permission="unavailable"]').waitFor({ state: 'attached' });
      await permissionPicker.waitFor();
      assert.equal(await homeSimple.getAttribute('aria-checked'), 'true');
      assert.equal(await homeBuilder.getAttribute('tabindex'), '-1');
      assert.equal(page.url(), beforeSwitch);
      assert.equal(navigations, 0);
      await peerHomepage.getByRole('radio', { name: 'Simple', checked: true }).waitFor();
      await peer.locator('[data-new-thread-footer] [data-promptbox-project-control][data-pa-mode-hidden]').waitFor({ state: 'attached' });
      assert.equal(peerNavigations, 0);
      const observed = JSON.parse(await cli('pa-mode', 'get', '--diagnostics'));
      assert.equal(observed.mode, 'simple');
      assert.equal(Object.values(observed.diagnostics).filter(report => report.surface === 'new_thread').length, 2);
      await peer.goto('about:blank');
      await peer.close();
      await page.screenshot({ path: join(artifacts, `homepage-simple-${width}.png`) });
      console.log(`${width}px: homepage placement, keyboard focus, both mode changes, composer and sidebar sync verified`);

      await openSidebar();
      await simple.waitFor();
      await simple.focus();
      await page.keyboard.press('ArrowRight');
      await builder.waitFor();
      assert.equal(await homeBuilder.getAttribute('aria-checked'), 'true');
      await group.getByRole('radio', { name: 'Simple' }).click();
      await simple.waitFor();
      await page.locator('[data-pa-mode-hidden][data-promptbox-project-control]').waitFor({ state: 'attached' });
      await page.screenshot({ path: join(artifacts, `simple-${width}.png`) });

      await closeSidebar();
      if (width < 500) {
        await page.getByRole('button', { name: /Provider, model and reasoning/ }).focus();
      }
      await page.keyboard.press('Control+Shift+F7');
      await openSidebar();
      await builder.waitFor();
      await closeSidebar();
      await projectPicker.waitFor();
      await projectPicker.click();
      await page.getByRole('option', { name: /Synthetic project/ }).click();
      await page.getByRole('button', { name: /Project: Synthetic project/ }).waitFor();
      await page.getByRole('button', { name: 'Environment' }).first().waitFor();
      await openSidebar();
      await page.screenshot({ path: join(artifacts, `builder-${width}.png`) });
      await closeSidebar();
      await page.keyboard.press('Control+Shift+p');
      const palette = page.getByPlaceholder(/Search commands|Type a command/i);
      await palette.fill('PA Mode');
      await page.getByText('PA Mode: switch Simple/Builder', { exact: true }).click();
      await openSidebar();
      await simple.waitFor();
      await closeSidebar();
      await page.locator('[data-pa-mode-hidden][data-promptbox-project-control][aria-label="Project: No project"]').waitFor({ state: 'attached' });
      const label = await projectPicker.getAttribute('aria-label');
      assert.match(label, /No project/);
      await page.locator('[data-pa-mode-permission="unavailable"]').waitFor({ state: 'attached' });
      await page.locator('[data-new-thread-footer] button[aria-label="Permission mode"]').waitFor();


      await projectPicker.evaluate(element => element.removeAttribute('data-promptbox-project-control'));
      await projectPicker.waitFor();
      await page.screenshot({ path: join(artifacts, `fail-open-${width}.png`) });
      await projectPicker.evaluate(element => element.setAttribute('data-promptbox-project-control', ''));
      await projectPicker.waitFor({ state: 'hidden' });

      assert.equal(JSON.parse(await cli('pa-mode', 'get')).mode, 'simple');
      await cli('pa-mode', 'set', 'builder');
      await projectPicker.waitFor();
      await openSidebar();
      await builder.waitFor();
      console.log(`${width}px: composer, personal-project routing, shortcut, palette and fail-open verified`);
      await page.reload();
      await openSidebar();
      await builder.waitFor();
      await closeSidebar();
      // BB shows Machine when there is more than one persistent host. Keep
      // the fixture host and add a synthetic second one to the hosts response.
      await page.route(/\/api\/v1\/hosts(\?.*)?$/, async route => {
        const response = await route.fetch();
        const hosts = await response.json();
        await route.fulfill({ json: [
          ...hosts, { ...hosts[0], id: 'host_synthetic2', name: 'Synthetic second host' },
        ] });
      });
      await page.goto(`${base}/projects/${thread.projectId}/threads/${thread.id}`);
      assert.equal(await homepage.count(), 0);
      const existingPermission = page.locator('[data-follow-up-composer-footer] button[aria-label="Permission mode"]');
      const existingProject = page.locator('[data-follow-up-composer-footer] [data-option-display][title^="Project: "]');
      if (width >= 500) {
        await existingPermission.waitFor();
        await existingProject.waitFor();
      }
      const initialPermission = width >= 500 ? await existingPermission.textContent() : null;
      const branch = page.locator('[data-promptbox-hide-branch-compact]').first();
      if (width >= 500) await branch.waitFor({ state: 'attached' });
      const changes = page.getByRole('button', { name: /Changed files:/ });
      await changes.waitFor();
      const diff = page.getByRole('button', { name: /Show diff panel/ });
      if (!await diff.isVisible()) {
        await page.getByRole('button', { name: /Show right panel/ }).first().click();
      }
      await diff.waitFor();
      const info = page.getByRole('button', { name: /Show thread info panel/ });
      await info.click();
      const infoRows = page.locator('[data-bb-plugin="core"] > div > dl dt');
      const infoRow = label => infoRows.filter({ hasText: new RegExp(`^${label}$`) });
      const codingLabels = ['Project', 'Environment', 'Machine', 'Directory'];
      const environmentAdd = page.getByRole('button', { name: 'New thread in environment', exact: true });
      const copyBranch = page.getByRole('button', { name: 'Copy branch name' });
      const uncommitted = page.getByRole('button', { name: /Uncommitted files/ });
      for (const label of codingLabels) await infoRow(label).waitFor();
      await environmentAdd.waitFor();
      await copyBranch.waitFor();
      await uncommitted.waitFor();
      await infoRow('Parent').evaluate(term => {
        const plugin = document.createElement('div');
        plugin.setAttribute('data-bb-plugin', 'synthetic-links');
        plugin.innerHTML = '<section data-info-section><h3>Project links</h3><a href="#synthetic">Synthetic project note</a></section>';
        term.closest('dl').firstElementChild.append(plugin);
      });
      const kept = [
        infoRow('Parent'),
        page.getByText('Child threads', { exact: true }),
        page.getByText('Thread storage', { exact: true }),
        page.getByRole('link', { name: 'Synthetic project note' }),
      ];
      for (const item of kept) await item.waitFor();
      const beforeInfoSwitch = navigations;
      await page.screenshot({ path: join(artifacts, `info-builder-${width}.png`) });
      await cli('pa-mode', 'set', 'simple');
      for (const label of codingLabels) {
        const row = infoRow(label).locator('..');
        await row.waitFor({ state: 'hidden' });
        assert.equal(await row.getAttribute('data-pa-mode-hidden'), '');
      }
      await environmentAdd.waitFor({ state: 'hidden' });
      await diff.waitFor({ state: 'hidden' });
      await copyBranch.waitFor({ state: 'hidden' });
      await uncommitted.waitFor({ state: 'hidden' });
      for (const item of kept) await item.waitFor();
      let report;
      for (let attempt = 0; attempt < 25 && !report; attempt++) {
        const { diagnostics } = JSON.parse(await cli('pa-mode', 'get', '--diagnostics'));
        report = Object.values(diagnostics).find(entry =>
          codingLabels.every(label => entry.hidden.includes(`info_${label.toLowerCase()}`)));
        if (!report) await setTimeout(200);
      }
      assert.ok(report, 'All four Info rows appear in window diagnostics');
      assert.ok(!report.failed.includes('info_row_unrecognized'));
      await page.screenshot({ path: join(artifacts, `info-simple-${width}.png`) });
      await cli('pa-mode', 'set', 'builder');
      for (const label of codingLabels) await infoRow(label).waitFor();
      await environmentAdd.waitFor();
      await copyBranch.waitFor();
      for (const item of kept) await item.waitFor();
      assert.equal(navigations, beforeInfoSwitch);
      assert.equal(await info.getAttribute('aria-pressed'), 'true');
      console.log(`${width}px: Info rows, retained sections, restoration and diagnostics verified`);
      await diff.click();
      await page.locator('[data-testid="git-diff-toolbar-layout"]').waitFor();
      await cli('pa-mode', 'set', 'simple');
      if (width >= 500) {
        await page.locator('[data-promptbox-hide-branch-compact][data-pa-mode-hidden]').first().waitFor({ state: 'attached' });
      }
      if (width >= 500) {
        await existingPermission.waitFor({ state: 'hidden' });
        await existingProject.waitFor({ state: 'hidden' });
      }
      await page.locator('[id="thread-prompt-banner-git-toggle"][data-pa-mode-hidden]').waitFor({ state: 'attached' });
      await changes.waitFor({ state: 'hidden' });
      await diff.waitFor({ state: 'hidden' });
      await page.locator('[data-testid="git-diff-toolbar-layout"]').waitFor({ state: 'hidden' });
      await page.screenshot({ path: join(artifacts, `coding-simple-${width}.png`) });

      await cli('pa-mode', 'set', 'builder');
      await diff.waitFor();
      await page.locator('[data-testid="git-diff-toolbar-layout"]').waitFor();
      if (width >= 500) {
        await existingPermission.waitFor();
        assert.equal(await existingPermission.textContent(), initialPermission);
      }
      await page.screenshot({ path: join(artifacts, `coding-builder-${width}.png`) });
      console.log(`${width}px: branch, Changes and Diff verified`);
      await page.getByRole('button', { name: /Open new tab/ }).first().click();
      await page.getByRole('button', { name: 'Start terminal', exact: true }).click();
      const terminal = page.locator('[data-app-terminal]');
      await terminal.waitFor();
      console.log(`${width}px: synthetic terminal opened`);
      await cli('thread', 'tell', thread.id, 'PA_MODE_REVIEW_SET_SIMPLE');
      await cli('thread', 'wait', thread.id, '--status', 'idle', '--timeout', '20s');
      await terminal.waitFor({ state: 'hidden' });
      const terminalIcon = page.locator('[data-icon="Terminal"]');
      await page.locator('[data-tab-pill][data-pa-mode-hidden]').filter({ has: terminalIcon })
        .first().waitFor({ state: 'attached' });
      await page.locator('[data-tab-pill]:not([data-pa-mode-hidden])').filter({ has: terminalIcon })
        .first().waitFor({ state: 'detached' });

      console.log(`${width}px: agent changed the open window and Terminal was hidden`);
      await page.goto(`${base}/settings/keyboard`);
      await page.getByRole('textbox', { name: 'Search keyboard shortcuts' }).fill('PA Mode');
      await page.getByText('PA Mode: switch Simple/Builder', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `keyboard-${width}.png`) });
      if (width === 390) {
        await page.goto(base);
        await page.locator('[data-pa-mode-hidden][data-promptbox-project-control]').waitFor({ state: 'attached' });
        await cli('plugin', 'disable', 'pa-mode', '--json');
        await projectPicker.waitFor();
        await page.locator('.pa-mode-homepage-switch').waitFor({ state: 'detached' });
      }
      assert.deepEqual(errors, []);
      await page.goto('about:blank');
      await page.close();
      console.log(`${width}px: switch, shortcut, palette, fail-open, CLI delivery, and reload verified`);
    }
    console.log(`Evidence: ${artifacts}`);
  });
});
