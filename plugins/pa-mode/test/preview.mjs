import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';

async function port() {
  return new Promise((resolve, reject) => {
    const socket = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const address = socket.address().port;
      socket.close(() => resolve(address));
    });
  });
}

export async function withPreview(review) {
  const app = process.env.BB_REVIEW_APP_ROOT;
  assert.ok(app, 'Set BB_REVIEW_APP_ROOT to an installed BB app package.');
  const root = await mkdtemp(join(tmpdir(), 'pa-mode-review-'));
  const serverPort = await port();
  const base = `http://127.0.0.1:${serverPort}`;
  const env = {
    PATH: '/usr/bin:/bin', HOME: join(root, 'home'), NODE_ENV: 'production',
    BB_DATA_DIR: join(root, 'data'), BB_SERVER_PORT: String(serverPort),
    BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(await port()),
    npm_config_cache: process.env.npm_config_cache,
  };
  await mkdir(env.HOME);
  const log = openSync(join(root, 'server.log'), 'w', 0o600);
  const server = spawn(process.execPath, [join(app, 'server/dist/index.js')], {
    env, cwd: root, stdio: ['ignore', log, log],
  });
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [
    join(app, 'host-daemon/dist/bb'), ...args,
  ], { env, cwd: root, timeout: 120_000 })).stdout;

  let browser;
  let failed = false;
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      assert.equal(server.exitCode, null);
      if (await fetch(base).then(response => response.ok, () => false)) {
        ready = true;
        break;
      }
      await setTimeout(100);
    }
    assert.ok(ready, 'Disposable BB server started');
    await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
    browser = await chromium.launch({ executablePath: process.env.BB_REVIEW_CHROME, headless: true });
    await review({ browser, base, cli, root, app, env });
  } catch (error) {
    failed = true;
    console.error(`Disposable review logs: ${root}`);
    throw error;
  } finally {
    await browser?.close();
    closeSync(log);
    server.kill('SIGTERM');
    if (!failed) await rm(root, { recursive: true, force: true });
  }
}
