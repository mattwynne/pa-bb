import { createHash } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../../server.ts';

// The synthetic installation has no model, so the emoji helper is unavailable.
const load = (bb: Parameters<typeof plugin>[0]) => plugin(bb, { chooseEmoji: async () => { throw new Error('No model'); } });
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
      : note + '\n## TODO\n\n' + trim(draft) + '\n',
  };
};

/**
 * A synthetic installation: the GTD plugin in the SDK's fake host, which keeps its database in a real SQLite file,
 * over a synthetic vault answering the Obsidian plugin's RPCs.
 */
export class Installation {
  notes = new Map<string, string>();
  folders = ['Projects', 'Projects/Active', 'Projects/Deferred', 'Projects/Someday', 'Projects/Done', 'Areas'];
  /** Thread ID → linked Project reference, as BB stores it in thread metadata. */
  links = new Map<string, string>();
  writes: string[] = [];
  incomplete = false;
  /** Runs before each note read, to stop GTD part-way through an import. */
  gate?: () => Promise<void> | void;
  host = this.start();
  ready = load(this.host.bb);

  private start() {
    const vault = this;
    return createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'vault' }, sdk: {
      threads: {
        async list({ offset, archived }: { offset?: number; archived?: boolean } = {}) { return offset || archived ? [] : [...vault.links.keys()].map(id => ({ id }) as never); },
        async experimental_listPluginMetadata({ threadIds }: { threadIds?: string[] } = {}) {
          return { threads: [...vault.links].filter(([id]) => !threadIds || threadIds.includes(id))
            .map(([threadId, id]) => ({ threadId, metadata: { project: { source: 'vault', id } } })) };
        },
        async getPluginMetadata({ threadId }: { threadId: string }) { return { project: { source: 'vault', id: vault.links.get(threadId)! } }; },
      },
      plugins: { callRpc: async ({ method, input }: { method: string; input: any }) => vault.rpc(method, input) },
    } as never });
  }
  async restart() { this.host = await this.host.harness.lifecycle.reload(load); }

  private async rpc(method: string, input: any): Promise<unknown> {
    const fingerprint = sha('synthetic vault');
    switch (method) {
      case 'vaultLocations': return { vaults: [{ id: 'vault', root: '', name: 'Synthetic' }], incomplete: false };
      case 'vaultDirectoryEvidence': return { fingerprint, legacyPending: false };
      case 'gtdOwnershipScope': return { state: 'granted', fingerprint };
      case 'gtdOwnershipEvidence': return { fingerprint, pending: false };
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
      if (index < 0 || this.folders.includes(input.destination)) return { operationId: input.operationId, outcome: 'not_moved' };
      this.writes.push('movePath');
      this.folders[index] = input.destination;
      return { operationId: input.operationId, outcome: 'moved_locally_pending_sync' };
    }
    if (method === 'noteEvidence') await this.gate?.();
    const note = this.notes.get(input.path);
    if (method === 'noteSaveReceipt') return null;
    if (note === undefined) {
      if (method === 'noteEvidence' && input.reportMissing) return null;
      throw new Error(`Synthetic vault has no note for ${method}`);
    }
    switch (method) {
      case 'noteEvidence': {
        const proof = { hash: sha(note), properties: props(note), receipt: null };
        if (!input.requiredSection) return proof;
        const { section, valid } = todo(note);
        if (!valid && !input.allowMissingSection) throw new Error('Synthetic note has no TODO section');
        return { ...proof, section, ...(input.allowMissingSection && { sectionNewline: '\n', ...(!valid && { sectionMissing: true }) }) };
      }
      case 'readNoteSection': return { hash: sha(note), text: todo(note, input.heading).section };
      case 'readSectionLinks': {
        const links = [...todo(note, input.heading).section.matchAll(/^- \[(.+)\]\((\S+)\)$/gm)].map(([, title, url]) => ({ title, url }));
        return { hash: sha(note), links, incomplete: false };
      }
      case 'writeNoteSection': {
        if (sha(note) !== input.expectedHash) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
        this.writes.push(method);
        this.notes.set(input.path, todo(note).put(input.text));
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
        const properties = { ...props(note), ...input.set };
        for (const key of input.remove ?? []) delete properties[key];
        const front = Object.entries(properties).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
        this.notes.set(input.path, note.replace(/^---\n[\s\S]*?\n---\n/, `---\n${front.join('\n')}\n---\n`));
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
      if (status.state === 'imported' || status.state === 'waiting') return status;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Import did not settle');
  }
  /** Wait for the projection to have nothing marked. */
  async projected() {
    for (let attempt = 0; attempt < 400; attempt++) {
      const status = await this.cli('catalog', 'status');
      if (status.awaitingObsidian === 0) return status;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Projection did not settle');
  }
}
