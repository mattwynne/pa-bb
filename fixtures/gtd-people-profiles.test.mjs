import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { plugin as obsidian } from '../plugins/obsidian/server.ts';
import { CatalogFake, FilesFake, MemoryState } from '../plugins/obsidian/test/fakes.ts';
import { receiptsFixture } from '../plugins/obsidian/test/receipt-fixture.ts';
import { plugin as gtd } from '../plugins/gtd/server.ts';

const require = createRequire(new URL('../plugins/gtd/package.json', import.meta.url));
const { createFakePluginHost } = await import(pathToFileURL(require.resolve('@get-bb/plugin-sdk/testing')).href);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=', 'base64');

// A file system can keep a note's name decomposed (e + combining diaeresis) while the vault listing, and so GTD,
// names it composed. GTD's copy is filled through the Obsidian plugin's real file reader, which finds the note.
test('a People note whose file name is stored decomposed is copied from the composed name GTD knows', async () => {
  const source = 'one';
  const composed = 'People/Zoë Example.md';
  const decomposed = composed.normalize('NFD');
  assert.notEqual(composed, decomposed);
  const text = '---\nid: person-00000000-0000-4000-8000-0000000000aa\norganization: Example Arts Council\n---\n\n' +
    '![Avatar](<./avatar.png>)\n\n## Bio\n\nCoordinates venues for the Example Arts Council.\n';
  const dir = await mkdtemp(join(tmpdir(), 'gtd-people-profiles-'));
  const root = join(dir, 'vault');
  await mkdir(join(root, 'People'), { recursive: true });
  await writeFile(join(root, decomposed), text);
  await writeFile(join(root, 'People/avatar.png'), png);
  assert.deepEqual((await readdir(join(root, 'People'))).filter(name => name.endsWith('.md')), [decomposed.slice('People/'.length)]);

  const files = new FilesFake();
  const fakeInventory = files.vaultInventory.bind(files);
  files.vaultInventory = async (input, revision) => {
    const inventory = await fakeInventory(input, revision);
    if (!input.tags) for (const note of inventory.notes) Reflect.deleteProperty(note, 'tags');
    return inventory;
  };
  // The listing names every note composed; their text and the photo are read from the directory.
  const put = async (path, note) => {
    files.notes.set(source + '/' + path, note);
    if (path === composed) return;
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), note);
  };
  await put(composed, text);
  await put('Areas/Community.md', '# Community\n');
  await put('Projects/Workshop.md', '---\nid: project-00000000-0000-4000-8000-000000000001\narea: Areas/Community.md\n---\n');
  const real = receiptsFixture(root, join(dir, 'receipts.db'));
  const reads = [];
  files.read = async (id, revision, path, options) => { reads.push(path); return real.fs.read(id, revision, path, options); };
  files.readAttachment = (id, revision, path, signal) => real.fs.readAttachment(id, revision, path, signal);

  const fingerprint = 'f'.repeat(64);
  const grant = {
    vaultDirectoryEvidence: () => ({ fingerprint, legacyPending: false }),
    gtdOwnershipScope: () => ({ state: 'granted', fingerprint }),
    gtdOwnershipEvidence: input => ({ fingerprint, pending: false, ...(input.requireAreaIdentityExclusions && { areaIdentityExclusions: true }) }),
  };
  const vault = createFakePluginHost({ pluginId: 'obsidian' });
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: source }, sdk: { plugins: {
    callRpc: async ({ pluginId, method, input }) => {
      assert.equal(pluginId, 'obsidian');
      if (grant[method]) return grant[method](input);
      return vault.harness.behavior.callRpc(method, input, { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } });
    },
  } } });
  const tool = async (name, input) => {
    const result = await host.harness.behavior.callAgentTool('gtd_' + name, input);
    assert.notEqual(typeof result, 'string');
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
  };
  const cli = async (...argv) => JSON.parse((await host.harness.behavior.runCli(argv)).stdout);
  const settle = async (done) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const status = await cli('catalog', 'status');
      if (done(status)) return status;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('GTD did not settle: ' + JSON.stringify(await cli('catalog', 'status')));
  };

  try {
    await obsidian(vault.bb, { catalog: new CatalogFake(), files, repository: new MemoryState() });
    await vault.harness.behavior.callRpc('connect', { vaultId: source });
    await gtd(host.bb);
    host.harness.behavior.runService('project-catalog-import');
    const status = await settle(status => ['filled', 'waiting'].includes(status.people?.profiles?.state) ||
      status.people?.state === 'waiting' || status.areas?.state === 'waiting');
    assert.equal(status.people?.profiles?.state, 'filled', JSON.stringify(status));
    assert.deepEqual(status.people.profiles, { state: 'filled', profiles: 1, bios: 1, photos: 1, photoBytes: png.length, photosUnavailable: 0 });
    assert.ok(reads.includes(composed), 'The profile was read by the composed name');

    const { people } = await tool('list_people', {});
    assert.deepEqual(people.map(person => [person.notePath, person.problem ?? null]), [[composed, null]]);
    const read = reads.length;
    const person = await tool('read_person', { source, id: people[0].id });
    assert.equal(person.organization, 'Example Arts Council');
    assert.equal(person.bio, 'Coordinates venues for the Example Arts Council.');
    assert.equal(person.avatar?.path, 'People/avatar.png');
    assert.equal(reads.length, read, 'Showing the person read nothing from the vault');
    // The fill wrote nothing to the vault.
    assert.deepEqual(files.saved, []);
    assert.deepEqual((await readdir(join(root, 'People'))).sort(), ['avatar.png', decomposed.slice('People/'.length)].sort());
  } finally {
    await host.harness.lifecycle.dispose();
    await vault.harness.lifecycle.dispose();
    real.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
