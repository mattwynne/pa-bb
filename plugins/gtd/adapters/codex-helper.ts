import { spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const model = 'gpt-6.1-terra';
const outputLimit = 64 * 1024;

export type CodexHelperCategory = 'helper_timeout' | 'helper_not_found' | 'helper_output_limit' | 'helper_rate_limited' |
  'helper_not_isolated' | 'helper_failed';
/** Why the helper gave no answer, as a bounded category: Codex's own words never leave this file. */
export class CodexHelperFailure extends Error {
  readonly category: CodexHelperCategory;
  constructor(category: CodexHelperCategory) { super('The Codex helper gave no answer.'); this.category = category; }
}

/** Everything in Codex that would give the model a tool, a connection or the user's own context. */
const disabled = ['shell_tool', 'unified_exec', 'unified_exec_tty', 'view_image', 'code_mode_host', 'code_mode_interrupt', 'apps',
  'plugins', 'remote_plugin', 'hooks', 'multi_agent', 'multi_agent_v2', 'image_generation', 'computer_use', 'browser_use',
  'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'goals', 'memories', 'sleep_tool', 'tool_suggest',
  'standalone_web_search', 'skill_mcp_dependency_install', 'shell_snapshot', 'workspace_dependencies', 'external_agent_memory_import'];

/**
 * The model as Codex should see it for this call. Codex gives this model a JavaScript tool, file patches and sub-agents
 * through its catalog entry, whatever the features say, so the call brings an entry that has none of them.
 */
const catalog = (instruction: string) => ({ models: [{
  slug: model, display_name: 'GPT-6.1 Terra', description: null, base_instructions: instruction,
  default_reasoning_level: 'low', supported_reasoning_levels: ['low', 'medium'].map(effort => ({ effort, description: effort })),
  supports_reasoning_summaries: false, support_verbosity: true, default_verbosity: 'low',
  shell_type: 'disabled', tool_mode: 'direct', apply_patch_tool_type: null, experimental_supported_tools: [],
  supports_parallel_tool_calls: false, supports_search_tool: false, input_modalities: ['text'], use_responses_lite: true,
  truncation_policy: { mode: 'tokens', limit: 10_000 }, context_window: 500_000,
  visibility: 'list', supported_in_api: true, priority: 1,
}] });

// Codex keeps its own state database in its home: in a fresh one it first indexes every saved session, which took 50 seconds.
function codexArguments(directory: string) {
  const settings: Record<string, unknown> = {
    // Medium effort answered the synthetic evaluation no better.
    model_reasoning_effort: 'low', model_catalog_json: join(directory, 'catalog.json'),
    'history.persistence': 'none',
    approval_policy: 'never', allow_login_shell: false, web_search: 'disabled', 'tools.experimental_request_user_input.enabled': false,
    project_doc_max_bytes: 0, include_environment_context: false, include_permissions_instructions: false,
    include_apps_instructions: false, include_collaboration_mode_instructions: false,
    'skills.include_instructions': false, 'skills.bundled.enabled': false,
    'memories.use_memories': false, 'memories.generate_memories': false,
    'analytics.enabled': false, check_for_update_on_startup: false,
  };
  return ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--strict-config', '--no-subagents',
    '--color', 'never', '--json', '--model', model, '--sandbox', 'read-only',
    ...disabled.flatMap(feature => ['--disable', feature]),
    '-c', 'mcp_servers={}', ...Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]), '-'];
}

/** Codex adds a global AGENTS.md to every conversation and has no setting against it, so its presence rules the call out. */
async function refuseGlobalInstructions() {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
    try { await access(join(home, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; }
    throw new CodexHelperFailure('helper_not_isolated');
  }
}

/**
 * Asks GPT-6.1 Terra one question through the Codex CLI and its existing sign-in. The call has no tools, MCP servers,
 * user configuration, instructions files or saved session; the evidence goes in on standard input and is never written
 * to disk. A call that tries anything but an answer is stopped. It ends at its limit or with its signal, with every
 * process it started and its temporary folder.
 */
export async function askCodexHelper(instruction: string, evidence: unknown, signal: AbortSignal,
  { timeoutMs }: { timeoutMs: number }): Promise<string> {
  signal.throwIfAborted();
  await refuseGlobalInstructions();
  const directory = await mkdtemp(join(tmpdir(), 'gtd-codex-'));
  try {
    await writeFile(join(directory, 'catalog.json'), JSON.stringify(catalog(instruction)), { mode: 0o600 });
    return await run(codexArguments(directory), directory, JSON.stringify(evidence), signal, timeoutMs);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

function run(args: string[], cwd: string, input: string, signal: AbortSignal, timeoutMs: number) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const { PATH, HOME, CODEX_HOME } = process.env;
    // Its own process group, since the Codex launcher starts the real binary as a child.
    const child = spawn('codex', args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: { PATH, HOME, CODEX_HOME } });
    let failure: unknown, answer: string | undefined, finished = false, size = 0, pending = '';
    const stop = (reason: unknown) => {
      failure ??= reason;
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Every process in the group has already ended. */ }
    };
    const abort = () => stop(signal.reason);
    const deadline = setTimeout(() => stop(new CodexHelperFailure('helper_timeout')), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    const event = (line: string) => {
      if (!line.trim()) return;
      const { type, item, message, error } = JSON.parse(line);
      const limited = (text: unknown) => /usage limit|rate limit|too many requests|\b429\b/i.test(String(text));
      if (type === 'turn.completed') finished = true;
      else if (type === 'turn.failed' || type === 'error') {
        // Codex also reports a reconnection it goes on to make as an error; only the exit says whether it recovered.
        if (limited(error?.message ?? message)) stop(new CodexHelperFailure('helper_rate_limited'));
      } else if (item?.type === 'agent_message') { if (type === 'item.completed') answer = item.text; }
      else if (item && item.type !== 'reasoning' && item.type !== 'error') stop(new CodexHelperFailure('helper_not_isolated'));
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (failure) return;
      size += chunk.length;
      if (size > outputLimit) return stop(new CodexHelperFailure('helper_output_limit'));
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      try { lines.forEach(event); } catch { stop(new CodexHelperFailure('helper_failed')); }
    });
    child.stdin.on('error', () => { /* A child that ended early is answered by its exit. */ });
    child.stdin.end(input);
    const settle = (reason?: unknown) => {
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      stop(reason);
      if (failure) reject(failure);
      else resolve(answer!);
    };
    child.once('error', error => settle(new CodexHelperFailure((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'helper_not_found' : 'helper_failed')));
    child.once('close', code => settle(code === 0 && finished && answer !== undefined ? undefined : new CodexHelperFailure('helper_failed')));
  });
}
