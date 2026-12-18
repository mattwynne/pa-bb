import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { withPreview } from './preview.mjs';

const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? join(tmpdir(), 'pa-mode-email-evidence');
const pluginDir = fileURLToPath(new URL('../', import.meta.url));
await mkdir(artifacts, { recursive: true });

async function installFixture(root, cli) {
  const dir = join(root, 'pa-mode');
  await mkdir(dir);
  for (const name of ['app.tsx', 'app.css', 'navigation.tsx', 'mode.ts', 'selectors.ts', 'window-mode.ts', 'server.ts',
    'shared-mode.ts', 'diagnostics.ts', 'agent-email.ts', 'agent-email-approval.tsx', 'skills']) {
    await cp(join(pluginDir, name), join(dir, name), { recursive: true });
  }
  await symlink(join(pluginDir, 'node_modules'), join(dir, 'node_modules'));
  const manifest = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'));
  manifest.bb.server = './preview-server.ts';
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest));
  // Drive the actual tool handler with a disposable BB thread and native form.
  await writeFile(join(dir, 'preview-server.ts'), `
    import { z } from 'zod';
    import activate from './server.ts';
    import { agentEmailTool } from './agent-email.ts';
    export default async bb => {
      let execute;
      await activate({ ...bb, agents: { ...bb.agents, registerTool(tool) {
        if (tool.name === agentEmailTool) execute = tool.execute;
        bb.agents.registerTool(tool);
      } } });
      bb.rpc.register({ previewApproval: { input: z.string(), output: z.string() } }, {
        previewApproval: threadId => execute({ draftOnly: false }, { threadId, signal: AbortSignal.timeout(60_000) }),
      });
    };
  `);
  await cli('plugin', 'install', dir, '--yes', '--json');
}

await withPreview(async ({ browser, base, cli, root, app, env }) => {
  await installFixture(root, cli);
  const read = async () => JSON.parse(await cli('plugin', 'rpc', 'call', 'pa-mode', 'agentEmailPolicy', '--json')).draftOnly;
  async function expectPolicy(wanted) {
    for (let tries = 0; tries < 20; tries++) {
      if (await read() === wanted) return;
      await setTimeout(100);
    }
    assert.equal(await read(), wanted);
  }
  assert.equal(await read(), false);
  const daemon = spawn(process.execPath, [join(app, 'dist/bb-app.js'), 'host-daemon', 'join', '--server-url', base],
    { cwd: root, env, stdio: 'ignore' });
  try {
    for (let tries = 0; tries < 50; tries++) {
      if (JSON.parse(await cli('machine', 'list', '--json')).some(machine => machine.status === 'connected')) break;
      await setTimeout(200);
    }
    await review();
  } finally { daemon.kill('SIGTERM'); }

  async function review() {
    const { id } = JSON.parse(await cli('thread', 'spawn', '--project', 'proj_personal', '--provider', 'codex',
      '--model', 'synthetic', '--prompt', 'Synthetic email policy review', '--send-at', '3h', '--json'));
    const input = join(root, 'thread-id.json');
    await writeFile(input, JSON.stringify(id));

    for (const width of [390, 1280]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 }, hasTouch: width < 500, isMobile: width < 500, reducedMotion: 'reduce',
      });
      page.setDefaultTimeout(15000);
      const pageErrors = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      await page.goto(base + '/settings/plugins/pa-mode');
      const toggle = page.getByRole('switch', { name: 'Draft-only agent email', exact: true });
      await toggle.waitFor();
      await page.getByText(/Xero invoice email and Email Unsubscribe keep their existing approvals/).waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      await toggle.focus();
      assert.ok(await toggle.evaluate(element => element.matches(':focus-visible')));
      await page.keyboard.press('Space');
      await expectPolicy(true);
      await page.reload();
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      assert.ok(await page.locator('html').evaluate(element => element.scrollWidth <= element.clientWidth));
      await page.screenshot({ path: join(artifacts, `settings-${width}.png`) });

      const errorRoute = '**/api/v1/plugins/pa-mode/settings';
      const refuseSave = route => route.request().method() === 'PUT'
        ? route.fulfill({ status: 503, json: { error: 'Could not save this setting' } })
        : route.continue();
      await page.route(errorRoute, refuseSave);
      await toggle.click();
      await page.getByRole('alert').filter({ hasText: 'Could not save this setting' }).waitFor();
      await expectPolicy(true);
      await page.screenshot({ path: join(artifacts, `settings-error-${width}.png`) });
      await page.unroute(errorRoute, refuseSave);

      await page.goto(base + '/threads/' + id);
      for (const label of ['Keep draft-only', 'Allow sending']) {
        const approval = cli('plugin', 'rpc', 'call', 'pa-mode', 'previewApproval', '--input-file', input, '--json');
        const button = page.getByRole('button', { name: label, exact: true });
        try {
          await button.waitFor();
          await expectPolicy(true);
          await page.screenshot({ path: join(artifacts, `approval-${width}.png`) });
          await button.focus();
          await page.keyboard.press('Enter');
          await expectPolicy(label === 'Keep draft-only');
        } finally {
          await approval;
        }
      }
      assert.deepEqual(pageErrors, []);
      await page.close();
      console.log(`${width}px: default, keyboard, persistence, failed save, cancelled and accepted owner confirmation verified`);
    }
    console.log(`Evidence: ${artifacts}`);
  }
});
