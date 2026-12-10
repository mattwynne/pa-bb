import { createHash, randomUUID } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../../server.ts';

type Call = { pluginId: string; method: string; input: any };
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
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const props = (text: string) => {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  return Object.fromEntries(front.split('\n').filter(Boolean).map(line => {
    const [key, ...rest] = line.split(': ');
    const value = rest.join(': ');
    try { return [key, JSON.parse(value)]; } catch { return [key, value]; }
  }));
};
/** The note's single `## <heading>` section, as the Obsidian plugin exposes it. */
const todo = (note: string, name = 'TODO') => {
  const heading = new RegExp(`^## ${name}\\r?$`, 'mi').exec(note);
  const start = heading ? heading.index + heading[0].length + 1 : note.length;
  const end = /^#{1,2} /m.exec(note.slice(start))?.index ?? note.length - start;
  const trim = (text: string) => text.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');
  return {
    section: heading ? trim(note.slice(start, start + end)) : '', valid: !!heading,
    put: (draft: string) => heading ? note.slice(0, start) + '\n' + (trim(draft) ? trim(draft) + '\n\n' : '') + note.slice(start + end)
      : note + `\n## ${name}\n\n` + trim(draft) + '\n',
  };
};

/**
 * A synthetic installation: the GTD plugin in the SDK's fake host, which keeps its database in a real SQLite file,
 * over a synthetic vault answering the Obsidian plugin's RPCs.
 */
export class Installation {
  constructor(private options: InstallationOptions = {}) {
    this.host = this.start();
    this.ready = this.load(this.host.bb);
  }
  notes = new Map<string, string>();
  folders = ['Projects', 'Projects/Active', 'Projects/Deferred', 'Projects/Someday', 'Projects/Done', 'Areas'];
  /** Threads GTD started, by ID, with their title and linked Project. */
  spawned = new Map<string, { title: string; project?: string }>();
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
  /** The mail status Fastmail reports for each conversation URL. */
  mailbox = new Map<string, unknown>();
  /** Obsidian is not running: every call to it fails. */
  offline = false;
  /** Every call GTD made to the Obsidian plugin, by method, whether it was refused or answered. */
  vaultCalls: string[] = [];
  /** Runs before each note read, to stop GTD part-way through an import. */
  gate?: () => Promise<void> | void;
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
        // A thread started from GTD, recorded with its title and the Project it links.
        async spawn({ title, pluginMetadata }: { title: string; pluginMetadata: { project?: { id: string } } }) {
          const id = 'thread-' + randomUUID();
          vault.spawned.set(id, { title, project: pluginMetadata.project?.id });
          return { id };
        },
      },
      plugins: { callRpc: async (call: Call) => {
        if (call.pluginId === 'obsidian') vault.vaultCalls.push(call.method);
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

  private async rpc(method: string, input: any): Promise<unknown> {
    const fingerprint = sha('synthetic vault');
    switch (method) {
      case 'vaultLocations': return { vaults: [{ id: 'vault', root: '', name: 'Synthetic' }], incomplete: false };
      case 'vaultDirectoryEvidence': return { fingerprint, legacyPending: false };
      case 'gtdOwnershipScope': return { state: 'granted', fingerprint };
      case 'gtdOwnershipEvidence': return { fingerprint, pending: false, ...(input.requireAreaIdentityExclusions && { areaIdentityExclusions: true }) };
      case 'inventoryRevision': return null;
      case 'vaultInventory': {
        const keep = (path: string) => !input.folders || input.folders.some((folder: string) => path === folder || path.startsWith(folder + '/'));
        const fields = new Set<string>(input.fields ?? []);
        return {
          source: { vaultId: 'vault', name: 'Synthetic', cloudConnected: false, enabled: true, phase: 'idle', lastSuccess: null, failure: null },
          folders: this.folders.filter(keep), incomplete: this.incomplete,
          notes: [...this.notes].filter(([path]) => keep(path)).map(([path, text]) => ({ path, malformed: false,
            properties: Object.fromEntries(Object.entries(props(text)).filter(([key]) => fields.has(key))) })),
        };
      }
    }
    if (method === 'movePath' && input.kind === 'folder') {
      const index = this.folders.indexOf(input.path);
      if (index < 0 || this.folders.includes(input.destination) || this.refuseFolderMove)
        return this.refuseFolderMove = false, { operationId: input.operationId, outcome: 'not_moved' };
      this.writes.push('movePath');
      // A folder takes everything in it along.
      const inside = (path: string) => path.startsWith(input.path + '/') ? input.destination + path.slice(input.path.length) : path;
      this.folders = this.folders.map(folder => folder === input.path ? input.destination : inside(folder));
      this.notes = new Map([...this.notes].map(([path, text]) => [inside(path), text]));
      return { operationId: input.operationId, outcome: 'moved_locally_pending_sync' };
    }
    if (method === 'createNote') {
      if (this.notes.has(input.path)) return { operationId: input.operationId, outcome: 'not_saved', reason: 'conflict' };
      this.writes.push(method);
      this.notes.set(input.path, input.text);
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    }
    if (method === 'noteEvidence') await this.gate?.();
    const note = this.notes.get(input.path);
    if (method === 'noteSaveReceipt') return this.receipts.get(input.operationId) ?? null;
    if (note === undefined) {
      if (method === 'noteEvidence' && input.reportMissing) return null;
      throw new Error(`Synthetic vault has no note for ${method}`);
    }
    switch (method) {
      case 'noteEvidence': {
        const proof = { hash: sha(note), properties: props(note), receipt: null };
        if (!input.requiredSection) return proof;
        // Obsidian cannot read a section exactly when the note has two headings with its name.
        if ((note.match(new RegExp(`^#+ ${input.requiredSection}[ \\t]*$`, 'gmi')) ?? []).length > 1)
          throw new Error(`Synthetic note has two ${input.requiredSection} sections`);
        const { section, valid } = todo(note, input.requiredSection);
        if (!valid && !input.allowMissingSection) throw new Error(`Synthetic note has no ${input.requiredSection} section`);
        return { ...proof, section, ...(input.allowMissingSection && { sectionNewline: '\n', ...(!valid && { sectionMissing: true }) }) };
      }
      case 'readNoteSection': return { hash: sha(note), text: todo(note, input.heading).section };
      // A People note's profile, as the Obsidian plugin reads it. The synthetic vault has no images.
      case 'readPerson': {
        const properties = Object.fromEntries(Object.entries(props(note)).filter(([key]) =>
          ['name', 'organization', 'organisation', 'email'].includes(key) && typeof props(note)[key] === 'string'));
        const bio = todo(note, 'Bio').section;
        return { hash: sha(note), properties: { ...properties, ...(bio && { bio }) }, avatar: null };
      }
      // The section's first open task, as Obsidian reads it.
      case 'readSectionTask': return { text: /^- \[[ /]\] (.+)$/m.exec(todo(note, input.heading).section)?.[1] ?? null };
      case 'writeNoteSection': {
        if (this.refuseSections) return { operationId: input.operationId, outcome: 'not_saved', reason: 'invalid_section' };
        if (sha(note) !== input.expectedHash) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
        this.writes.push(method);
        this.notes.set(input.path, todo(note, input.heading).put(input.text));
        this.receipts.set(input.operationId, { outcome: 'saved_locally_pending_sync', hash: sha(this.notes.get(input.path)!), previousHash: sha(note) });
        return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
      }
      case 'movePath': {
        if (sha(note) !== input.expectedHash || this.notes.has(input.destination))
          return { operationId: input.operationId, outcome: 'not_moved' };
        this.writes.push(method);
        this.notes.delete(input.path);
        this.notes.set(input.destination, note);
        return { operationId: input.operationId, outcome: 'moved_locally_pending_sync' };
      }
      case 'writeProperties': {
        if (sha(note) !== input.expectedHash) return { operationId: input.operationId, outcome: 'not_saved' };
        this.writes.push(method);
        this.propertyWrites.push(input.path);
        // As the Obsidian plugin does: change only the named properties' lines, adding new ones last.
        const line = (key: string, value: unknown) => `${key}: ${JSON.stringify(value)}`;
        const [, front = null, rest = note] = /^---\n([\s\S]*?\n)?---\n([\s\S]*)$/.exec(note) ?? [];
        const lines = (front ?? '').split('\n').slice(0, -1).filter(row => !(input.remove ?? []).includes(row.split(':')[0]));
        for (const [key, value] of Object.entries(input.set ?? {})) {
          const at = lines.findIndex(row => row.split(':')[0] === key);
          if (at < 0) lines.push(line(key, value)); else lines[at] = line(key, value);
        }
        this.notes.set(input.path, `---\n${lines.map(row => row + '\n').join('')}---\n${rest}`);
        return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
      }
      default: throw new Error(`Synthetic vault does not support ${method}`);
    }
  }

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
      const standards = status.areas?.standards, conversations = status.conversations;
      const held = (standards?.notUpdated ?? []).length;
      if (status.awaitingObsidian === 0 && !status.people?.awaitingObsidian && (standards?.awaitingObsidian ?? 0) <= held &&
          (conversations?.awaitingObsidian ?? 0) <= (conversations?.notUpdated ?? []).length) return status;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Projection did not settle');
  }
}
