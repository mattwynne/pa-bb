import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { recordDestination, readRoute } from '../app-routes.ts';
import { plugin } from '../server.ts';

const person = { source: 'one', id: 'Fixture/People/Avery Chen.md' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=';
const email = 'Avery@Example.test';
const version = 'b'.repeat(64);
const abort = AbortSignal.timeout(5000);

test('exact People routes preserve vault and note identity', () => {
  const id = 'Fixture/People/Nested/Avery 陳 % #.md';
  assert.deepEqual(readRoute('people', recordDestination('people', 'one', id).subPath),
    { kind: 'person', record: { source: 'one', id } });
});

test('UI and agent can review candidates or supply an image using the same exact People note boundary', async () => {
  const requestLog: URL[] = [];
  const changes: Record<string, unknown>[] = [];
  const sentinels = 'provider-api-key-private-sentinel';
  let outcome: 'multiple' | 'none' | 'offline' = 'multiple';
  const contact = { name: 'Avery Chen', organization: 'Example Robotics', email };
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Fixture', braveImageKey: sentinels },
    sdk: { plugins: { async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', name: 'Synthetic', root: 'Fixture' }], incomplete: false };
      assert.equal(input.vaultId, person.source);
      assert.equal(input.path, person.id);
      assert.equal(input.root, 'Fixture');
      if (method === 'readPerson') return { hash: version, properties: contact, avatar: null };
      assert.equal(method, 'savePersonAvatar');
      changes.push(input);
      return { operationId: input.operationId, attachmentOperationId: input.attachmentOperationId, outcome: 'saved_locally_pending_sync' };
    } } } });
  const thumbnail = (id: string) => `https://imgs.search.brave.com/image/${id}`;
  const source = (id: string) => `https://example.org/${id}`;
  const candidate = (id: string, src = thumbnail(id)) => ({ title: 'Avery Chen', url: source(id), thumbnail: { src } });
  await plugin(host.bb, { avatarFetch: async (input, options) => {
    const url = new URL(input.toString());
    requestLog.push(url);
    assert.equal(options?.redirect, 'error');
    if (url.hostname === 'www.gravatar.com') {
      const hash = createHash('sha256').update(email.toLowerCase()).digest('hex');
      assert.equal(url.pathname, '/avatar/' + hash);
      if (outcome !== 'multiple') return new Response(null, { status: 404 });
    } else if (url.hostname === 'api.search.brave.com') {
      assert.equal(url.searchParams.get('q'), 'Avery Chen Example Robotics');
      assert.doesNotMatch(url.href, /avery%40example/i);
      assert.equal(new Headers(options?.headers).get('X-Subscription-Token'), sentinels);
      if (outcome === 'offline') throw new Error(sentinels);
      return Response.json({ results: outcome === 'none' ? [] : [candidate('a'), candidate('b'), candidate('skip', 'https://other.example/image')] });
    } else assert.equal(url.hostname, 'imgs.search.brave.com');
    return new Response(Buffer.from(png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
  } });
  try {
    const call = (method: string, input: unknown = person) => host.harness.behavior.callRpc(method, input) as Promise<any>;
    const details = await call('readPerson');
    assert.equal(details.initials, 'AC');
    assert.equal(details.avatar, null);
    assert.match(details.href, /^\/plugins\/gtd\/people\//);
    assert.equal(requestLog.length, 0);
    await assert.rejects(call('readPerson', { ...person, id: 'Fixture/Other/Avery Chen.md' }));
    assert.equal(changes.length, 0);

    const tool = async (name: string, input: unknown) => {
      const result = await host.harness.behavior.callAgentTool(name, input, { signal: abort });
      assert.ok(typeof result !== 'string' && !result.isError);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const lookup = await tool('gtd_lookup_person_avatar', { ...person, organization: 'Example Robotics ' + email });
    assert.equal(lookup.candidates.length, 3);
    assert.equal(lookup.candidates[2].source, source('b'));
    assert.equal(changes.length, 0);
    assert.equal(requestLog.length, 2);
    const change = { ...person, expectedHash: version, operationId: randomUUID(), attachmentOperationId: randomUUID(),
      selection: { kind: 'candidate', candidateId: lookup.candidates[2].id } };
    const saved = await call('savePersonAvatar', change);
    assert.equal(saved.outcome, 'saved_locally_pending_sync');
    assert.equal(changes[0]?.base64, png);
    assert.equal(changes[0]?.source, source('b'));
    assert.equal(requestLog.at(-1)?.href, thumbnail('b'));
    assert.equal((await call('savePersonAvatar', { ...change, expectedHash: 'a'.repeat(64) })).reason, 'expired');

    outcome = 'none';
    assert.deepEqual(await call('lookupPersonAvatar'), {
      version, candidates: [], providers: { contacts: 'unsupported', gravatar: 'no_match', brave: 'no_match' },
    });
    outcome = 'offline';
    const offline = await call('lookupPersonAvatar');
    assert.equal(offline.providers.brave, 'unavailable');
    assert.equal(offline.candidates.length, 0);
    const supplied = await tool('gtd_save_person_avatar', { ...change, operationId: randomUUID(), attachmentOperationId: randomUUID(),
      selection: { kind: 'image', base64: png, source: source('supplied') } });
    assert.equal(supplied.outcome, 'saved_locally_pending_sync');
    assert.equal(changes[1]?.source, source('supplied'));
    assert.match(JSON.stringify(host.harness.inspection.logEntries), /GTD avatar_brave transport/);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /provider-api-key-private-sentinel|Avery@Example/);
  } finally { await host.harness.lifecycle.dispose(); }
});
