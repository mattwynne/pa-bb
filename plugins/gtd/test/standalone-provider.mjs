// Generated file-backed peer for the stock BB restart and interrupted-delivery rehearsal.
import { access, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export default function fixture(bb) {
  const root = dirname(new URL(import.meta.url).pathname);
  const vault = join(root, 'vault');
  const source = 'generated';
  const fingerprint = '8'.repeat(64);
  const hash = text => createHash('sha256').update(text).digest('hex');
  const present = path => access(path).then(() => true, () => false);
  const note = async path => {
    if (!await present(join(vault, path))) return null;
    const text = await readFile(join(vault, path), 'utf8');
    const frontmatter = /^---\n([^]*?)\n---(?:\n|$)/.exec(text)?.[1] ?? '';
    const props = Object.fromEntries([...frontmatter.matchAll(/^(id|area|defer-until): (.+)$/gm)].map(match => [match[1], match[2]]));
    const section = /(?:^|\n)## TODO\n+([^]*?)(?=\n## |$)/.exec(text)?.[1]?.trimEnd();
    return { text, hash: hash(text), properties: props, section, sectionNewline: '\n', receipt: null };
  };
  const receipt = async id => {
    const file = join(root, 'receipts', id + '.json');
    return await present(file) ? JSON.parse(await readFile(file, 'utf8')) : null;
  };
  const record = async (id, value) => {
    await mkdir(join(root, 'receipts'), { recursive: true });
    await writeFile(join(root, 'receipts', id + '.json'), JSON.stringify(value));
  };
  async function inventory(input) {
    const notes = [], folders = [];
    async function walk(path) {
      for (const item of await readdir(join(vault, path), { withFileTypes: true })) {
        if (item.name.startsWith('.')) continue;
        const child = path ? path + '/' + item.name : item.name;
        if (item.isDirectory()) { folders.push(child); await walk(child); }
        else if (item.name.endsWith('.md')) notes.push({ path: child, properties: (await note(child)).properties, malformed: false });
      }
    }
    if (input.folders?.length !== 0) await walk('');
    const inScope = path => !input.folders || input.folders.some(folder => path === folder || path.startsWith(folder + '/'));
    return { source: { vaultId: source, name: 'Generated vault', cloudConnected: false, enabled: false,
      phase: 'paused', lastSuccess: null, failure: null }, notes: notes.filter(note => inScope(note.path)),
      folders: folders.filter(inScope), incomplete: false };
  }
  async function move(input) {
    const { vaultId, path, destination, operationId, kind, expectedHash } = input;
    const result = { vaultId, path, destination, operationId, outcome: 'moved_locally_pending_sync',
      ...(expectedHash && { localExpectedHash: expectedHash }) };
    if (kind === 'folder' && await present(join(root, 'hold-folder'))) throw new Error('synthetic private folder dispatch failure');
    if (kind === 'note' && await present(join(root, 'refuse-note'))) {
      const refused = { ...result, outcome: 'not_moved' };
      await record(operationId, refused);
      return refused;
    }
    if (await present(join(vault, destination)) ||
        expectedHash && (await note(path))?.hash !== expectedHash) return { ...result, outcome: 'not_moved' };
    await rename(join(vault, path), join(vault, destination));
    await record(operationId, result);
    return result;
  }
  async function save(input) {
    const before = await note(input.path);
    if (await present(join(root, 'hold-save'))) throw new Error('synthetic private save dispatch failure');
    if (before.hash !== input.expectedHash) return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
    const section = '## TODO\n\n' + input.text.trim() + '\n';
    const text = before.section === undefined ? before.text + '\n' + section
      : before.text.replace(/(?:^|(?<=\n))## TODO\n+[^]*?(?=\n## |$)/, section);
    await writeFile(join(vault, input.path), text);
    const result = { outcome: 'saved_locally_pending_sync', hash: hash(text), previousHash: before.hash };
    await record(input.operationId, result);
    return { operationId: input.operationId, outcome: result.outcome };
  }
  const handlers = {
    vaultLocations: () => ({ vaults: [{ id: source, name: 'Generated vault', root: '' }], incomplete: false }),
    vaultInventory: inventory,
    gtdOwnershipScope: () => ({ state: 'granted', fingerprint }),
    gtdOwnershipEvidence: () => ({ fingerprint, pending: false }),
    vaultDirectoryEvidence: () => ({ fingerprint, legacyPending: false }),
    gtdVaultStatus: async () => (await inventory({ folders: [] })).source,
    noteEvidence: async ({ path }) => {
      const row = await note(path);
      if (!row) return null;
      const { text, ...result } = row;
      return row.section === undefined ? { ...result, section: '', sectionMissing: true } : result;
    },
    readNoteSection: async ({ path }) => {
      const row = await note(path);
      return { text: row.section ?? '', hash: row.hash };
    },
    readSectionTask: async ({ path }) => ({
      text: /^- \[[ /]\] (.*)$/m.exec((await note(path))?.section ?? '')?.[1] ?? null,
    }),
    inventoryRevision: () => null,
    movePath: move,
    writeNoteSection: save,
    replayLocalMutation: input => input.type === 'section' ? save(input) : move(input),
    noteSaveReceipt: ({ operationId }) => receipt(operationId),
    async moveReceipt({ operationId }) {
      const result = await receipt(operationId);
      if (result?.destination.startsWith('Projects/Done/') && result.path.endsWith('.md') &&
          await present(join(root, 'hold-note-receipt'))) return null;
      return result;
    },
    async gtdExplicitMove({ path, operationId }) {
      const lookup = join(root, 'origin-lookup.json');
      if (!operationId && await present(lookup)) operationId = JSON.parse(await readFile(lookup, 'utf8'))[path];
      if (!operationId) return null;
      const result = await receipt(operationId);
      return result?.path === path && result.explicit ? result.explicit : null;
    },
    async manualMove(input) {
      const result = await move(input);
      if (result.outcome === 'moved_locally_pending_sync') {
        const { localExpectedHash, ...publicResult } = result;
        await record(input.operationId, { ...result, explicit: { ...publicResult, kind: input.kind, expectedHash: input.expectedHash } });
      }
      return result;
    },
  };
  bb.rpc.register(defineRpcContract(Object.fromEntries(Object.keys(handlers).map(name => [name, { input: z.unknown(), output: z.unknown() }]))), handlers);
}
