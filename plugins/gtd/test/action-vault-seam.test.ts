import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { memoryActionStore } from '../adapters/action-memory.ts';
import { ObsidianBackend } from '../adapters/obsidian.ts';
import { actionApplication } from '../application/actions.ts';
import { listActions } from '../core/actions.ts';
import { splitActionContexts } from '../core/contexts.ts';
import type { BoundAction } from '../domain/action.ts';

test('the GTD vault adapter supplies semantic observations only with complete scoped evidence', async () => {
  const ref = { kind: 'project', source: 'vault', id: 'Life/Projects/Paint.md' } as const;
  const owner = { kind: 'project', id: 'project-paint' } as const;
  let incomplete = false, malformed = false, unavailable = false;
  let text = '- [ ] Buy paint [[Contexts/Errands]]';
  const sdk = { plugins: { async callRpc({ pluginId, method, input }) {
    assert.equal(pluginId, 'obsidian');
    if (method === 'vaultInventory') {
      assert.ok(input && typeof input === 'object' && !Array.isArray(input));
      assert.equal(input.vaultId, ref.source);
      assert.equal(input.root, 'Life');
      return {
        source: { vaultId: ref.source, name: 'Fixture', lastSuccess: null, cloudConnected: false, enabled: false, phase: 'paused', failure: null },
        notes: [{ path: ref.id, properties: {}, malformed }],
        folders: ['Life', 'Life/Projects', 'Life/Areas'], incomplete,
      };
    }
    assert.equal(method, 'readNoteSection');
    assert.deepEqual(input, { vaultId: ref.source, path: ref.id, heading: 'TODO' });
    if (unavailable) throw new Error('synthetic_unavailable');
    return { text, hash: createHash('sha256').update(text).digest('hex') };
  } } } satisfies { plugins: { callRpc: (args: Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]) => Promise<unknown> } };
  const backend = new ObsidianBackend(sdk as unknown as BbPluginApi['sdk'],
    { vaultId: ref.source, root: 'Life', folder: 'Projects', areasFolder: 'Areas' });
  let id = 0;
  const app = actionApplication(memoryActionStore(), () => 'action-' + ++id);
  let baseline: readonly BoundAction[] | undefined;

  // Fixture glue only. An actual importer needs persisted owner and revision
  // bindings and a classification of whole-note conflicts and missing files.
  async function observe() {
    const signal = AbortSignal.timeout(1000);
    const snapshot = await backend.readProjects(signal);
    if (!snapshot.complete || !snapshot.projects.some(row => row.id === ref.id)) return;
    const section = await backend.readActions(ref, signal);
    const actions = listActions(section.text).map(({ text, status }) => {
      const { body, names } = splitActionContexts(text);
      return { title: body, status, contexts: names };
    });
    const outcome = app.commands.execute({ kind: 'reconcile', requestId: section.hash, owner, baseline, actions });
    if ((outcome.status === 'committed' || outcome.status === 'unchanged') && outcome.baseline) baseline = outcome.baseline;
    return outcome;
  }

  assert.equal((await observe())?.status, 'committed');
  const [paint] = app.queries.list(owner);
  assert.equal(paint.title, 'Buy paint');
  assert.deepEqual(paint.contexts, ['Errands']);
  app.commands.execute({ kind: 'edit', requestId: 'bb-edit', owner, actionId: paint.id, patch: { status: 'done' } });
  text += '\n- [ ] Wash the brushes';
  assert.equal((await observe())?.status, 'committed');
  assert.deepEqual(app.queries.list(owner).map(action => [action.title, action.status]),
    [['Buy paint', 'done'], ['Wash the brushes', 'todo']]);

  text = '';
  incomplete = true;
  assert.equal(await observe(), undefined);
  incomplete = false;
  malformed = true;
  assert.equal(await observe(), undefined);
  malformed = false;
  unavailable = true;
  await assert.rejects(observe(), /synthetic_unavailable/);
  assert.equal(app.queries.list(owner).length, 2);
  unavailable = false;
  assert.equal((await observe())?.status, 'committed');
  assert.deepEqual(app.queries.list(owner), []);
});
