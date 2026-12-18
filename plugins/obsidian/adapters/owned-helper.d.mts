export class OwnedHelperError extends Error {
  readonly outcome: string;
}

export function startOwnedHelper(storage: string, plugin: string, command: string, args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string }, diagnose: (outcome: string) => void,
  signal?: AbortSignal): Promise<{ exit: Promise<unknown>; close(): Promise<void> } | undefined>;
