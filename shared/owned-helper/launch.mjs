import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const outcomes = new Set(['ready', 'stopped', 'unsupported', 'missing', 'launch_failed',
  'cancelled', 'owner_active', 'identity_unverified', 'stop_unconfirmed']);

export class OwnedHelperError extends Error {
  constructor(outcome) {
    super('Managed helper unavailable');
    this.outcome = outcome;
  }
}

// Undefined preserves the existing launch path on unsupported hosts.
export async function startOwnedHelper(storage, plugin, command, args, options, diagnose, signal) {
  if (process.platform !== 'linux') return;
  signal?.throwIfAborted();
  const root = join(storage, 'owned-helper');
  const child = spawn('/usr/bin/python3', ['-I', '-c', supervisor, root, plugin, String(process.pid), command, ...args],
    { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  let startup, finished, missingInterpreter = false, pending = '';
  let resolveStart, resolveExit;
  const started = new Promise(resolve => { resolveStart = resolve; });
  const exit = new Promise(resolve => { resolveExit = resolve; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    pending += chunk;
    while (pending.includes('\n')) {
      const newline = pending.indexOf('\n');
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      const outcome = outcomes.has(line) ? line : 'identity_unverified';
      if (!startup) {
        startup = outcome;
        resolveStart(outcome);
      }
      if (outcome !== 'ready') finished = outcome;
    }
    if (pending.length > 64) {
      finished = 'identity_unverified';
      child.stdin.end();
      pending = '';
    }
  });
  child.once('error', error => { missingInterpreter = error.code === 'ENOENT'; });
  child.once('close', () => {
    resolveStart('identity_unverified');
    if (startup === 'ready' && finished !== 'stopped') diagnose(finished ?? 'stop_unconfirmed');
    resolveExit(finished);
  });

  const cancel = () => child.stdin.end();
  const deadline = new AbortController();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    const outcome = await Promise.race([started, delay(16_000, 'stop_unconfirmed', { signal: deadline.signal })]);
    if (outcome === 'ready' && !signal?.aborted) {
      let closing;
      return {
        exit,
        close() {
          return closing ??= (async () => {
            cancel();
            const timer = new AbortController();
            try {
              const stopped = await Promise.race([exit, delay(11_000, null, { signal: timer.signal })]);
              if (stopped !== 'stopped') {
                if (stopped === null) diagnose('stop_unconfirmed');
                throw new OwnedHelperError('stop_unconfirmed');
              }
            } finally { timer.abort(); }
          })();
        },
      };
    }
    cancel();
    if (signal?.aborted) throw new OwnedHelperError('cancelled');
    if (outcome === 'unsupported') return;
    if (missingInterpreter) {
      // A missing runtime must not bypass an existing managed slot.
      const absent = await lstat(root).then(() => false, error => error.code === 'ENOENT');
      if (absent) return;
    }
    if (outcome !== 'missing') diagnose(outcome);
    throw new OwnedHelperError(outcome);
  } finally {
    deadline.abort();
    signal?.removeEventListener('abort', cancel);
  }
}
