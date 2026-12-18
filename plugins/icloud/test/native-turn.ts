import type { MirrorRuntime } from '../adapters/mirror-runtime.ts';
import type { CommandRunner } from '../adapters/rclone-process.ts';

// Exercise directory-read overlap against a local copy, with no cloud job.
export function fixtureCommand(runtime: MirrorRuntime, args: string[], capture?: boolean, report?: Parameters<CommandRunner>[2]) {
  return runtime['turn'](() => runtime['nativeCommand'](args, capture, report));
}
