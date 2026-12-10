import assert from 'node:assert/strict';
import { After, Given, Then, When } from '@cucumber/cucumber';
import { makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import type { GtdWorld } from '../support/world.ts';
import type { Installation } from '../support/installation.ts';
import { actionCommits, classification, cliClassification, cliGroup, fixture, offlineInstallation, offlineNotes, projectionAfter, registered,
  registeredCli, run }
  from '../support/offline.ts';

type OfflineWorld = GtdWorld & { installation?: Installation; twin?: Installation; notes?: Map<string, string>;
  results?: { key: string; online?: unknown; offline: unknown; calls: string[]; requestId?: string; woken?: string[]; committed?: boolean }[]; extra?: string; relationships?: unknown };
const keys = (group: string) => Object.entries(classification).filter(([, entry]) =>
  (entry.group === 'source' ? `source:${entry.source}` : entry.group) === group).map(([key]) => key);
const otherSources = () => Object.entries(classification).filter(([, entry]) => entry.group === 'source' && entry.source !== 'obsidian')
  .map(([key]) => key);
/** A result with what each run generates afresh set aside: request and operation IDs, Project IDs, hashes, refs and times. */
const comparable = (value: unknown) => JSON.stringify(value ?? null)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
  .replace(/\b[0-9a-f]{64}\b/g, '<hash>')
  .replace(/(\/plugins\/gtd\/(?:areas|projects|people)\/)[A-Za-z0-9_-]+/g, '$1<ref>')
  .replace(/\b1[6-9]\d{11}\b|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>');
const unclassified = (world: OfflineWorld) => [...registered(world.installation!).filter(key => !classification[key]),
  ...registeredCli(world.installation!).filter(name => !cliClassification[name]).map(name => `cli:${name}`)];

After(async function (this: OfflineWorld) {
  await this.twin?.host.harness.lifecycle.dispose();
});

Given('GTD is installed over a vault with one of everything a page shows', async function (this: OfflineWorld) {
  this.notes = offlineNotes();
  this.installation = await offlineInstallation(this.notes);
});
Given('Obsidian refuses every call', function (this: OfflineWorld) { this.installation!.offline = true; });
Given('a second installation over the same vault with Obsidian refusing every call', async function (this: OfflineWorld) {
  this.twin = await offlineInstallation(this.notes!);
  this.twin.offline = true;
});

Then('every RPC method, agent tool, mention provider and CLI command GTD registers is in the offline table', function (this: OfflineWorld) {
  assert.deepEqual(unclassified(this), []);
});
Then('every entry in the offline table is registered', function (this: OfflineWorld) {
  const names = new Set(registered(this.installation!)), cli = new Set(registeredCli(this.installation!));
  assert.deepEqual([...Object.keys(classification).filter(key => !names.has(key)),
    ...Object.keys(cliClassification).filter(name => !cli.has(name))], []);
});
Then('every agent tool GTD registers is offered to agents', async function (this: OfflineWorld) {
  const { behavior, inspection } = this.installation!.host.harness;
  const offered = new Set((await behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext())).tools.map(tool => tool.name));
  assert.deepEqual(inspection.registrations.agentTools.map(tool => tool.name).filter(name => !offered.has(name)), []);
});
When('GTD registers a tool the offline table does not name', function (this: OfflineWorld) {
  this.extra = 'gtd_unclassified_probe';
  this.installation!.host.bb.agents.registerTool({ name: this.extra, description: 'Probe.', parameters: {} as never,
    execute: async () => ({ content: [] }) } as never);
});
Then('the offline table check names that tool as unclassified', function (this: OfflineWorld) {
  assert.deepEqual(unclassified(this), [`tool:${this.extra}`]);
});

When('each entry that shows is read with Obsidian connected and again with Obsidian refusing every call', async function (this: OfflineWorld) {
  const installation = this.installation!, fx = await fixture(installation);
  // The request reads name a request GTD has queued, so they read a real one.
  const request = classification['rpc:addAction']!.input(fx) as { requestId: string };
  installation.offline = true;
  await run(installation, 'rpc:addAction', request);
  await installation.host.harness.behavior.runSchedule('deliver-mutations');
  fx.earlier.request = request.requestId;
  this.results = [];
  for (const key of keys('shows')) {
    const input = classification[key]!.input(fx);
    installation.offline = false;
    const online = await run(installation, key, input);
    installation.offline = true;
    installation.vaultCalls = [];
    const offline = await run(installation, key, input);
    this.results.push({ key, online, offline, calls: installation.vaultCalls });
  }
});
Then('the reads with Obsidian refusing made no call to Obsidian', function (this: OfflineWorld) {
  assert.deepEqual(this.results!.filter(row => row.calls.length).map(row => `${row.key}: ${row.calls.join(',')}`), []);
});
Then('each read with Obsidian refusing equals the read with Obsidian connected', function (this: OfflineWorld) {
  for (const row of this.results!) assert.equal(comparable(row.offline), comparable(row.online), row.key);
  assert.deepEqual(this.results!.filter(row => 'error' in (row.offline as object) || comparable(row.offline).includes('not_found'))
    .map(row => row.key), []);
});

When('each change GTD owns runs in the same order on both installations', async function (this: OfflineWorld) {
  const both = [this.installation!, this.twin!], earlier = both.map(() => ({}) as Record<string, any>);
  this.results = [];
  for (const key of keys('changes')) {
    const outcomes: unknown[] = [];
    let calls: string[] = [], requestId: string | undefined;
    for (const [index, installation] of both.entries()) {
      const fx = await fixture(installation, earlier[index]);
      installation.vaultCalls = [];
      const input = classification[key]!.input(fx) as { requestId?: string };
      const outcome = await run(installation, key, input);
      // A queued request is delivered before the next change, so each is applied to the GTD it was made against.
      if ((outcome as { ok?: unknown }).ok === 'accepted') await installation.host.harness.behavior.runSchedule('deliver-mutations');
      if (index === 1) { calls = [...installation.vaultCalls]; requestId = (outcome as { ok?: unknown }).ok === 'accepted' ? input.requestId : undefined; }
      outcomes.push(outcome);
      // Later entries name what an earlier change returned, such as its undo token.
      const value = (outcome as { ok?: any }).ok;
      earlier[index]![key] = value?.content ? JSON.parse(value.content[0].text) : value;
    }
    this.results.push({ key, online: outcomes[0], offline: outcomes[1], calls, requestId });
  }
});
Then('the installation with Obsidian refusing made no call to Obsidian while each change ran', function (this: OfflineWorld) {
  assert.deepEqual(this.results!.filter(row => row.calls.length).map(row => `${row.key}: ${row.calls.join(',')}`), []);
});
Then('each change has the same outcome on both installations', function (this: OfflineWorld) {
  for (const row of this.results!) assert.equal(comparable(row.offline), comparable(row.online), row.key);
  assert.deepEqual(this.results!.filter(row => 'error' in (row.offline as object) || /"isError":true/.test(comparable(row.offline)))
    .map(row => row.key), []);
});
Then('GTD applied each queued request with Obsidian refusing, without calling it', async function (this: OfflineWorld) {
  const twin = this.twin!, queued = this.results!.flatMap(({ key, requestId }) => requestId ? [{ key, requestId }] : []);
  assert.ok(queued.length > 0);
  const outcomes = await Promise.all(queued.map(async row => `${row.key}: ${await twin.host.harness.behavior.callRpc('mutationOutcome',
    { requestId: row.requestId }, { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } })}`));
  assert.deepEqual(outcomes, queued.map(row => `${row.key}: applied`));
});

When('each entry that needs a source other than Obsidian runs', async function (this: OfflineWorld) {
  const installation = this.installation!, fx = await fixture(installation);
  this.results = [];
  for (const key of otherSources()) {
    installation.vaultCalls = [];
    installation.wokenCalls = [];
    // A call to Obsidian before the entry commits a change counts against it; the delivery a commit wakes afterwards does not.
    const before = actionCommits(installation), started = Date.now();
    installation.committed = () => actionCommits(installation) > before;
    const offline = await run(installation, key, classification[key]!.input(fx));
    const committed = installation.committed();
    // The projection a commit wakes runs within this entry, so a later entry is not charged with its calls.
    if (committed) await projectionAfter(installation, started);
    installation.committed = undefined;
    this.results.push({ key, offline, calls: [...installation.vaultCalls], woken: [...installation.wokenCalls], committed });
  }
});
Then('starting a thread from an action committed it in progress, and the delivery it woke called Obsidian only afterwards', function (this: OfflineWorld) {
  const start = this.results!.find(row => row.key === 'rpc:startActionThread')!;
  assert.deepEqual({ committed: start.committed, called: start.woken!.length > 0, before: start.calls }, { committed: true, called: true, before: [] });
});
Then('those entries made no call to Obsidian', function (this: OfflineWorld) {
  assert.ok(this.results!.length > 0);
  assert.deepEqual(this.results!.filter(row => row.calls.length).map(row => `${row.key}: ${row.calls.join(',')}`), []);
});

When('each CLI command that shows or changes GTD runs', async function (this: OfflineWorld) {
  const installation = this.installation!, earlier = {};
  this.results = [];
  for (const [name, entry] of Object.entries(cliClassification)) {
    if (!('argv' in entry) || !['shows', 'changes'].includes(cliGroup(entry))) continue;
    // Each command names the versions the commands before it left.
    const fx = await fixture(installation, earlier);
    installation.vaultCalls = [];
    const result = await installation.host.harness.behavior.runCli(entry.argv(fx));
    this.results.push({ key: name, offline: result.exitCode === 0 ? 'ok' : result.stderr ?? result.stdout, calls: [...installation.vaultCalls] });
  }
});
Then('each of those commands succeeded without calling Obsidian', function (this: OfflineWorld) {
  assert.deepEqual(this.results!.filter(row => row.offline !== 'ok' || row.calls.length)
    .map(row => `${row.key}: ${row.offline} ${row.calls.join(',')}`), []);
});

When('an agent gives the unlisted People note {string} a role on the Project', async function (this: OfflineWorld, path: string) {
  const installation = this.installation!, fx = await fixture(installation);
  this.relationships = await installation.tool('gtd_list_relationships', { kind: 'project', source: fx.source, id: fx.project });
  this.results = [{ key: 'update', calls: [], offline: await installation.tool('gtd_update_relationships', { kind: 'project', source: fx.source,
    id: fx.project, requestId: crypto.randomUUID(), changes: [{ person: path, operation: 'set', role: 'Painter' }] }) }];
});
Then('the role change is not saved because Obsidian is unavailable', function (this: OfflineWorld) {
  assert.deepEqual(this.results![0]!.offline, { outcome: 'not_saved', reason: 'unavailable' });
});
Then("the Project's relationships are unchanged", async function (this: OfflineWorld) {
  const fx = await fixture(this.installation!);
  assert.deepEqual(await this.installation!.tool('gtd_list_relationships', { kind: 'project', source: fx.source, id: fx.project }), this.relationships);
});
