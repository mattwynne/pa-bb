import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ExportError, MAX_PDF_BYTES } from './errors.ts';

const maxFrameBytes = 1024 * 1024;

// No credentials or host HOME reach Chrome. The isolated PID namespace reaps
// descendants when its init exits. Children cannot see thread storage, and
// only the private tmpfs and the minimal device files are writable.
export const isolationArgs = [
  '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts', '--die-with-parent',
  '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'XDG_RUNTIME_DIR', '/tmp',
  '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
  '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
  '--ro-bind', '/opt/google/chrome', '/opt/google/chrome', '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
  '--ro-bind-try', '/etc/fonts', '/etc/fonts', '--ro-bind-try', '/var/cache/fontconfig', '/var/cache/fontconfig',
  '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--chdir', '/tmp',
];
const chromeArgs = [
  '--headless', '--remote-debugging-pipe', '--user-data-dir=/tmp/chrome',
  '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', '--disable-gpu',
  '--disable-background-networking', '--disable-component-update', '--disable-extensions',
  '--disable-sync', '--no-pings', '--disable-breakpad', '--disable-crash-reporter',
  'about:blank',
];

type Reply = Record<string, unknown>;
function stringField(reply: Reply, field: string) {
  if (typeof reply[field] !== 'string' || !reply[field]) throw new ExportError('render_failed');
  return reply[field];
}
function record(value: unknown): Reply {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ExportError('render_failed');
  return value as Reply;
}

// CDP over inherited file descriptors needs no listening socket or port.
// Chrome's pipe protocol is JSON with NUL-delimited frames.
function debuggingPipe(input: Writable, output: Readable, signal: AbortSignal) {
  let next = 0, frameSize = 0, closed = false;
  let fragments: Buffer[] = [];
  const pending = new Map<number, { resolve(value: Reply): void; reject(error: unknown): void }>();
  const fail = () => {
    closed = true;
    for (const { reject } of pending.values()) reject(new ExportError('render_failed'));
    pending.clear();
  };
  const frame = (part: Buffer) => {
    frameSize += part.length;
    if (frameSize > maxFrameBytes) throw new ExportError('render_failed');
    fragments.push(part);
  };
  output.on('data', (chunk: Buffer) => {
    if (closed) return;
    try {
      let offset = 0;
      for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, offset)) {
        frame(chunk.subarray(offset, end));
        const message = record(JSON.parse(Buffer.concat(fragments, frameSize).toString('utf8')));
        fragments = [];
        frameSize = 0;
        offset = end + 1;
        if (typeof message.id !== 'number') continue;
        const call = pending.get(message.id);
        if (!call) continue;
        const result = message.error ? null : record(message.result);
        pending.delete(message.id);
        if (result) call.resolve(result);
        else call.reject(new ExportError('render_failed'));
      }
      if (offset < chunk.length) frame(chunk.subarray(offset));
    } catch { fail(); }
  });
  output.on('error', fail).on('end', fail);
  input.on('error', fail);
  signal.addEventListener('abort', fail, { once: true });
  return {
    async send(method: string, params: Reply = {}, sessionId?: string) {
      signal.throwIfAborted();
      if (closed) throw new ExportError('render_failed');
      const id = ++next;
      return new Promise<Reply>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      });
    },
    close() {
      signal.removeEventListener('abort', fail);
      fail();
    },
  };
}

async function pageInContext(pipe: ReturnType<typeof debuggingPipe>, browserContextId: string) {
  const target = await pipe.send('Target.createTarget', { browserContextId, url: 'about:blank' });
  const attached = await pipe.send('Target.attachToTarget', { targetId: stringField(target, 'targetId'), flatten: true });
  const id = stringField(attached, 'sessionId');
  return (method: string, args?: Reply) => pipe.send(method, args, id);
}

async function verifyChromeSandbox(page: Awaited<ReturnType<typeof pageInContext>>, signal: AbortSignal) {
  const nav = await page('Page.navigate', { url: 'chrome://sandbox/' });
  if (nav.errorText) throw new ExportError('renderer_unavailable');
  for (let attempt = 0; attempt < 40; attempt++) {
    const answer = await page('Runtime.evaluate', {
      expression: "location.href === 'chrome://sandbox/' ? document.body?.innerText : ''",
      returnByValue: true,
    });
    const status = record(answer.result).value;
    if (typeof status === 'string' && /(?:Namespace|PID namespaces)\s*(?:Sandbox\s*)?Yes/i.test(status) &&
        /Seccomp-BPF sandbox\s*Yes/i.test(status) && /You are adequately sandboxed/i.test(status)) return;
    await delay(50, undefined, { signal });
  }
  throw new ExportError('renderer_unavailable');
}

export async function chromePdf(document: string, requestSignal: AbortSignal) {
  requestSignal.throwIfAborted();
  if (process.platform !== 'linux' || process.getuid?.() === 0) throw new ExportError('renderer_unavailable');
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]);
  // The sandbox and kernel network isolation must start successfully before
  // anything from the original message is sent to this process.
  const child = spawn('/usr/bin/bwrap', [...isolationArgs, '--', '/opt/google/chrome/chrome', ...chromeArgs], {
    detached: true, env: {}, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>(resolve => {
    child.once('close', () => resolve());
  });
  child.on('error', () => {});
  const pipe = debuggingPipe(child.stdio[3] as Writable, child.stdio[4] as Readable, signal);
  let sandboxVerified = false;
  try {
    const probe = await pipe.send('Target.createBrowserContext');
    const probeId = stringField(probe, 'browserContextId');
    await verifyChromeSandbox(await pageInContext(pipe, probeId), signal);
    await pipe.send('Target.disposeBrowserContext', { browserContextId: probeId });
    sandboxVerified = true;

    const context = await pipe.send('Target.createBrowserContext');
    const page = await pageInContext(pipe, stringField(context, 'browserContextId'));
    await page('Page.enable');
    await page('Network.enable');
    await page('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'file://*', 'ftp://*', 'ws://*', 'wss://*', 'blob:*', 'filesystem:*', 'chrome://*', 'chrome-extension://*'] });
    await page('Network.setBypassServiceWorker', { bypass: true });
    await page('ServiceWorker.disable');
    await page('Emulation.setScriptExecutionDisabled', { value: true });
    const tree = await page('Page.getFrameTree');
    const frameId = stringField(record(record(tree.frameTree).frame), 'id');
    await page('Page.setDocumentContent', { frameId, html: document });
    const printed = await page('Page.printToPDF', { printBackground: true, displayHeaderFooter: false, preferCSSPageSize: true, transferMode: 'ReturnAsStream' });
    const handle = stringField(printed, 'stream');
    const chunks: Buffer[] = [];
    let size = 0;
    while (true) {
      const chunk = await page('IO.read', { handle, size: 64 * 1024 });
      if (chunk.eof === true && chunk.data === '') break;
      if (chunk.base64Encoded !== true || typeof chunk.data !== 'string') throw new ExportError('render_failed');
      const bytes = Buffer.from(chunk.data, 'base64');
      size += bytes.length;
      if (size > MAX_PDF_BYTES) throw new ExportError('too_large');
      chunks.push(bytes);
      if (chunk.eof === true) break;
      if (!bytes.length) throw new ExportError('render_failed');
    }
    await page('IO.close', { handle });
    return Buffer.concat(chunks, size);
  } catch (error) {
    requestSignal.throwIfAborted();
    if (!sandboxVerified) throw new ExportError('renderer_unavailable');
    if (signal.aborted) throw new ExportError('render_failed');
    throw error;
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
    pipe.close();
    await exited;
  }
}
