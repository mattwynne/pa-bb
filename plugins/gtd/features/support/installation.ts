import { randomUUID } from 'node:crypto';
import { afterEach } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../../server.ts';
import { answer, type PersonWrite, type StandInVault } from './obsidian-stand-in.ts';
import { StandInLimit } from './obsidian-stand-in-notes.ts';

type Call = { pluginId: string; method: string; input: any; signal?: AbortSignal };
/** Every form of note any installation's stand-in was asked about and does not model, until a scenario's end takes them. */
export const standInLimitsMet: string[] = [];
// Under node's test runner, such a form fails the test that met it, as it fails a scenario (Plan 071).
if (process.env.NODE_TEST_CONTEXT) afterEach(() => {
  const limits = standInLimitsMet.splice(0);
  if (limits.length) throw new Error(limits.join('\n'));
});
export type InstallationOptions = {
  /** Answers a plugin RPC before the synthetic vault does. Return `undefined` to let the vault answer. */
  rpc?: (call: Call) => unknown;
  /** Replaces parts of the fake BB SDK, such as `threads`. */
  sdk?: Record<string, unknown>;
  dependencies?: NonNullable<Parameters<typeof plugin>[1]>;
  /** GTD's clock for local calendar days. */
  clock?: () => number;
  /** GTD settings beside the synthetic vault. */
  settings?: Record<string, unknown>;
};
/**
 * A synthetic installation: the GTD plugin in the SDK's fake host, which keeps its database in a real SQLite file,
 * over a synthetic vault answering the Obsidian plugin's RPCs.
 */
export class Installation implements StandInVault {
  constructor(private options: InstallationOptions = {}) {
    this.ownClock = !!options.clock;
    // A scenario that gives GTD no clock gets one it can move on, so a TODO edit can settle between two minutes.
    if (!options.clock) this.options = { ...options, clock: () => Date.now() + this.skew };
    this.host = this.start();
    this.ready = this.load(this.host.bb);
  }
  /** Whether the scenario gave GTD its clock, which the scenario then moves itself. */
  readonly ownClock: boolean;
  /** How far GTD's clock has been moved on, when the scenario gave it none. */
  skew = 0;
  /** GTD's minute job, run a minute after the last by GTD's clock: a TODO edit seen a minute before settles now. */
  async nextMinute() {
    if (this.ownClock) throw new Error('This scenario moves GTD\'s clock itself');
    this.skew += 60_000;
    await this.host.harness.behavior.runSchedule('production-action-delivery');
  }
  vaultId = 'vault';
  name = 'Synthetic';
  notes = new Map<string, string>();
  attachments = new Map<string, Uint8Array>();
  personWrites: PersonWrite[] = [];
  folders = ['Projects', 'Projects/Active', 'Projects/Deferred', 'Projects/Someday', 'Projects/Done', 'Areas'];
  /** Thread ID → linked Project reference, as BB stores it in thread metadata. */
  links = new Map<string, string>();
  writes: string[] = [];
  /** The notes whose properties were written. */
  propertyWrites: string[] = [];
  /** Section save receipts by operation ID, as Obsidian keeps them. */
  receipts = new Map<string, { outcome: 'saved_locally_pending_sync'; hash: string; previousHash: string }>();
  incomplete = false;
  /** Obsidian refuses the next folder move once. */
  refuseFolderMove = false;
  /** Obsidian's section writer refuses every section save, as it does a section it cannot store exactly. */
  refuseSections = false;
  /** Obsidian refuses to create any note. */
  refuseNotes = false;
  /** Obsidian refuses every property write. */
  refuseProperties = false;
  /** Obsidian refuses to move or rename any note. */
  refuseMoves = false;
  /** Paths with an unresolved sync conflict in Obsidian. */
  conflictedNotes = new Set<string>();
  /** Each checked read Obsidian refused for a sync conflict, by path. */
  conflictReads: string[] = [];
  /** Each path GTD asked Obsidian to create a note at, in order. */
  createAttempts: string[] = [];
  folderAttempts: string[] = [];
  lacksFolderCreate = false;
  /** The mail status Fastmail reports for each conversation URL. */
  mailbox = new Map<string, unknown>();
  /** Obsidian is not running: every call to it fails. */
  offline = false;
  /** Each checked read of a whole note, by path: the read the conflict check and the ID write make (Plan 073). */
  checkedReads: string[] = [];
  /** Every call GTD made to the Obsidian plugin, by method, whether it was refused or answered. */
  vaultCalls: string[] = [];
  /** When set and true at the time of a call, the call goes to `wokenCalls` instead: one made after a change committed. */
  committed?: () => boolean;
  wokenCalls: string[] = [];
  /** Runs before each note read, to stop GTD part-way through an import. */
  gate?: () => Promise<void> | void;
  /** How Obsidian answers its counter of changes under folders. */
  folderCounter?: StandInVault['folderCounter'];
  /** Obsidian refuses every check of a note's version. */
  versionsRefused = false;
  /** Notes whose version Obsidian declines to show. */
  declinedNotes = new Set<string>();
  host: ReturnType<Installation['start']>;
  ready: Promise<unknown>;

  // The synthetic installation has no model, so the emoji helper is unavailable.
  private load(bb: Parameters<typeof plugin>[0]) {
    return plugin(bb, { chooseEmoji: async () => { throw new Error('No model'); }, ...this.options.dependencies }, this.options.clock);
  }
  private start() {
    const vault = this;
    return createFakePluginHost({ pluginId: 'gtd', agentSkillIds: ['gtd-projects', 'gtd-review-relationships', 'gtd-review-waiting-for'],
      settings: { vaultId: 'vault', ...this.options.settings }, sdk: {
      threads: {
        async list({ offset, archived }: { offset?: number; archived?: boolean } = {}) { return offset || archived ? [] : [...vault.links.keys()].map(id => ({ id }) as never); },
        async experimental_listPluginMetadata({ threadIds }: { threadIds?: string[] } = {}) {
          return { threads: [...vault.links].filter(([id]) => !threadIds || threadIds.includes(id))
            .map(([threadId, id]) => ({ threadId, metadata: { project: { source: 'vault', id } } })) };
        },
        async getPluginMetadata({ threadId }: { threadId: string }) { return { project: { source: 'vault', id: vault.links.get(threadId)! } }; },
        async spawn() { return { id: 'thread-' + randomUUID() }; },
      },
      plugins: { callRpc: async (call: Call) => {
        if (call.pluginId === 'obsidian') (vault.committed?.() ? vault.wokenCalls : vault.vaultCalls).push(call.method);
        if (call.pluginId === 'obsidian' && call.method === 'noteEvidence' && call.input?.requireUnconflicted && !call.input.requiredSection)
          vault.checkedReads.push(call.input.path);
        if (vault.offline && call.pluginId === 'obsidian') throw new Error('Obsidian is not connected');
        // Fastmail answers from the synthetic mailbox: a conversation it does not have is not found.
        return await vault.options.rpc?.(call) ?? (call.pluginId === 'fastmail' ? vault.mailbox.get(call.input.url) ?? { status: 'not_found' }
          : vault.rpc(call.method, call.input));
      } },
      ...vault.options.sdk,
    } as never });
  }
  async restart() { this.host = await this.host.harness.lifecycle.reload(bb => this.load(bb)); }
  /** Add a Project note with a stable ID, as an installation that has not yet imported has it. Returns the ID. */
  project(path: string, body = '## TODO\n\n', properties: Record<string, unknown> = {}) {
    const id = 'project-' + randomUUID();
    const front = Object.entries({ id, ...properties }).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    this.notes.set(path, `---\n${front.join('\n')}\n---\n\n${body}`);
    return id;
  }

  /** The Obsidian plugin's answers, from the one stand-in the rendered review also installs. */
  private async rpc(method: string, input: any) {
    try { return await answer(this, method, input); }
    catch (error) {
      // A form the stand-in does not model fails the scenario or test, whatever GTD makes of the refusal (Plan 070).
      if (error instanceof StandInLimit) { this.standInLimits.push(error.message); standInLimitsMet.push(error.message); console.error(error.message); process.exitCode = 1; }
      throw error;
    }
  }
  /** Each form of note the stand-in was asked about and does not model. */
  readonly standInLimits: string[] = [];

  async cli(...argv: string[]) {
    const result = await this.host.harness.behavior.runCli(argv);
    return JSON.parse(result.stdout ?? 'null');
  }
  async tool(name: string, input: unknown) {
    const result = await this.host.harness.behavior.callAgentTool(name, input, { threadId: 'operator' });
    if (typeof result === 'string') throw new Error(result);
    const [content] = result.content as { type: 'text'; text: string }[];
    return JSON.parse(content.text);
  }
  rpcCall(method: string, input: unknown) {
    return this.host.harness.behavior.callRpc(method, input, { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } });
  }
  /** Start the import service and wait until it has settled. */
  async startImport() {
    await this.ready;
    this.host.harness.behavior.runService('project-catalog-import');
    for (let attempt = 0; attempt < 400; attempt++) {
      const status = await this.cli('catalog', 'status');
      // Projects import first, then Areas, then People, then GTD copies their profiles.
      const people = status.people;
      if (status.state === 'waiting' || status.state === 'imported' && (status.areas?.state === 'waiting' ||
        status.areas?.state === 'imported' && (people?.state === 'waiting' ||
          people?.state === 'imported' && ['filled', 'waiting'].includes(people.profiles?.state)))) return status;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Import did not settle');
  }
  /** Import the catalog and let the first projection settle, as an installation that has upgraded. */
  async imported() {
    const status = await this.startImport();
    if (status.state !== 'imported' || status.areas.state !== 'imported' || status.people.state !== 'imported' ||
        status.people.profiles.state !== 'filled')
      throw new Error('Import waited: ' + JSON.stringify(status));
    await this.projected();
    return this;
  }
  /** Wait for the projection to have nothing marked. */
  async projected() {
    for (let attempt = 0; attempt < 400; attempt++) {
      const status = await this.cli('catalog', 'status');
      // A held Standard waits for the owner, not for the projection.
      const areas = status.areas, standards = areas?.standards, conversations = status.conversations;
      // So does an Area held for something in Obsidian, such as the note of one that was only a folder.
      const heldAreas = (areas?.notUpdated ?? []).reduce((sum: number, row: { count: number }) => sum + row.count, 0);
      const held = (standards?.notUpdated ?? []).length;
      if (status.awaitingObsidian === 0 && (areas?.awaitingObsidian ?? 0) <= heldAreas && !status.people?.awaitingObsidian &&
          (standards?.awaitingObsidian ?? 0) <= held &&
          (conversations?.awaitingObsidian ?? 0) <= (conversations?.notUpdated ?? []).length) return status;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Projection did not settle');
  }
}
