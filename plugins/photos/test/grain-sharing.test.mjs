import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { grainOAuth, grainRedirect, grainSessionFile, callbackPath } from '../grain-oauth.ts';
import { appleRenditions, galleryPipeline, grainJpeg } from '../gallery-pipeline.ts';
import { rpcContract } from '../contract.ts';
import { shareGallery } from '../share.ts';
import { registerPhotos } from '../dist/server.js';

const origin = 'https://grain.example.test';
const endpoint = origin + '/mcp';
const bbOrigin = 'https://bb.example.test';
const redirect = bbOrigin + callbackPath;
const fixedNow = Date.parse('2026-12-01T00:00:00Z');
const account = { did: 'did:plc:abcdefghijklmnopqrstuvwx', handle: 'person.example.test' };
const group = { did: 'did:plc:bcdefghijklmnopqrstuvwxy', handle: 'pix.example.test' };
const service = 'did:web:appview.example.test#grain_appview';
const recent = 'at://did:web:appview.example.test/social.grain.feed.generator/recent';
const privateUri = `at:space/${group.did}/social.grain.group.pool/self/${account.did}/social.grain.gallery/3mb2ss55bck2i`;
const secret = 'FAKE_OAUTH_ONLY_SECRET';
const fakeCode = 'fake-authorization-code';
const photoTicket = '11111111-1111-4111-8111-111111111111';
const signal = new AbortController().signal;
const oauthMetadata = {
  issuer: origin, authorization_endpoint: origin + '/oauth/authorize', token_endpoint: origin + '/oauth/token',
  registration_endpoint: origin + '/oauth/register', revocation_endpoint: origin + '/oauth/revoke',
  scopes_supported: ['hud'], token_endpoint_auth_methods_supported: ['none'], response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
  authorization_response_iss_parameter_supported: true,
};
const oauthReply = index => ({ token_type: 'Bearer', access_token: secret + '-access-' + index,
  refresh_token: secret + '-refresh-' + index, expires_in: 3600, scope: 'hud' });
const session = { endpoint, provider: oauthMetadata, clientId: 'client-fixture',
  access: oauthReply(0).access_token, refresh: oauthReply(0).refresh_token, expires: Date.now() + 3600_000, account };
const freshStore = initial => {
  let data = initial ?? null;
  return { async get() { return data; }, async set(value) { data = value; } };
};

function mockOAuth() {
  const calls = [];
  let issue = 0;
  let failRefresh = false;
  let metadata = oauthMetadata;
  const fetcher = async (input, init) => {
    assert.equal(init.redirect, 'error');
    const url = new URL(input);
    assert.equal(url.origin, origin);
    calls.push([url.pathname, init.body]);
    switch (url.pathname) {
      case '/.well-known/oauth-authorization-server': return Response.json(metadata);
      case '/oauth/register': return Response.json({ ...JSON.parse(init.body), client_id: session.clientId });
      case '/oauth/token': {
        assert.equal(init.body.get('resource'), endpoint);
        assert.equal(init.body.get('client_id'), session.clientId);
        if (init.body.get('grant_type') === 'refresh_token') {
          assert.equal(init.body.get('refresh_token'), oauthReply(issue - 1).refresh_token);
          if (failRefresh) return Response.json({ error: 'invalid_grant', error_description: secret }, { status: 400 });
        }
        return Response.json(oauthReply(issue++));
      }
      case '/oauth/revoke': return new Response(null, { status: 200 });
      default: assert.fail(url.pathname);
    }
  };
  return { calls, fetcher, expire: () => { failRefresh = true; }, setMetadata: value => { metadata = value; } };
}

test('Redirects use the HTTPS browser origin or the configured public BB URL', () => {
  const request = (origin, site = 'same-origin') => new Request('http://127.0.0.1/internal', {
    headers: { ...(origin && { origin }), 'sec-fetch-site': site },
  });
  const publicUrl = 'https://public-bb.example.test';
  assert.equal(grainRedirect(request(bbOrigin), publicUrl), redirect);
  for (const origin of ['http://192.0.2.1:38886', 'http://localhost:1234'])
    assert.equal(grainRedirect(request(origin), publicUrl), publicUrl + callbackPath);
  assert.equal(grainRedirect(request('http://localhost:1234'), null), 'http://localhost:1234' + callbackPath);
  for (const origin of [undefined, 'null', 'bb://desktop', 'https://other.example.test/path', 'https://user@bb.example.test'])
    assert.throws(() => grainRedirect(request(origin), publicUrl), /HTTPS/);
  for (const url of [null, 'http://public-bb.example.test', 'https://user@public-bb.example.test', 'invalid'])
    assert.throws(() => grainRedirect(request('http://192.0.2.1:38886'), url), /HTTPS/);
  assert.throws(() => grainRedirect(request(bbOrigin, 'cross-site'), publicUrl), /HTTPS/);
});

test('OAuth exchanges PKCE and state for one callback without a browser cookie', async () => {
  const directory = await mkdtemp('/tmp/photos-oauth-');
  try {
    const root = join(directory, 'grain');
    const store = grainSessionFile(root);
    const mock = mockOAuth();
    const logs = [];
    let now = fixedNow;
    const flow = grainOAuth({ storage: store, fetcher: mock.fetcher, log: value => logs.push(value),
      now: () => now, identify: async (resource, token) => {
        assert.equal(resource, endpoint); assert.equal(token, oauthReply(0).access_token); return account;
      } });
    assert.deepEqual(await flow.status(endpoint), { state: 'signed_out' });
    const started = await flow.start(endpoint, redirect);
    assert.deepEqual(await flow.status(endpoint), { state: 'signing_in' });
    const auth = new URL(started.authorizationUrl);
    const params = auth.searchParams;
    assert.equal(auth.origin + auth.pathname, oauthMetadata.authorization_endpoint);
    assert.deepEqual([params.get('redirect_uri'), params.get('resource'), params.get('scope'), params.get('code_challenge_method')],
      [redirect, endpoint, 'hud', 'S256']);
    const registration = JSON.parse(mock.calls[1][1]);
    assert.equal(registration.token_endpoint_auth_method, 'none');
    assert.deepEqual(registration.redirect_uris, [redirect]);
    const callback = new URLSearchParams({ state: params.get('state'), code: fakeCode, iss: origin });
    await assert.rejects(flow.complete(endpoint, new URLSearchParams({ state: 'a'.repeat(43), code: fakeCode })), /sign-in/);
    const duplicate = new URLSearchParams(callback);
    duplicate.append('state', callback.get('state'));
    await assert.rejects(flow.complete(endpoint, duplicate), /sign-in/);
    assert.equal(mock.calls.length, 2);
    await flow.complete(endpoint, callback);
    const exchange = mock.calls[2][1];
    assert.equal(exchange.get('redirect_uri'), redirect);
    assert.equal(exchange.get('code'), fakeCode);
    assert.equal(createHash('sha256').update(exchange.get('code_verifier')).digest('base64url'), params.get('code_challenge'));
    assert.deepEqual(await flow.status(endpoint), { state: 'signed_in', handle: account.handle });
    await assert.rejects(flow.complete(endpoint, callback), /sign-in/);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(join(root, 'oauth-session.json'))).mode & 0o777, 0o600);

    now += 3600_000;
    const requests = await Promise.all(Array.from({ length: 8 }, () => flow.session(endpoint)));
    assert.ok(requests.every(value => value.access === oauthReply(1).access_token));
    assert.equal(mock.calls.filter(([path]) => path === '/oauth/token').length, 2);
    assert.equal((await store.get()).refresh, oauthReply(1).refresh_token);

    now += 3600_000;
    mock.expire();
    assert.deepEqual(await flow.status(endpoint), { state: 'expired' });
    assert.equal(await flow.session(endpoint), null);
    assert.equal(mock.calls.filter(([path]) => path === '/oauth/token').length, 3);
    const restarted = grainOAuth({ storage: store, fetcher: mock.fetcher, log: value => logs.push(value),
      now: () => now, identify: async () => account });
    assert.deepEqual(await restarted.status(endpoint), { state: 'expired' });
    assert.equal(mock.calls.filter(([path]) => path === '/oauth/token').length, 3);
    await restarted.signOut();
    assert.equal(await store.get(), null);
    assert.deepEqual(await restarted.status(endpoint), { state: 'signed_out' });
    restarted.dispose();
    assert.equal(mock.calls.at(-1)[0], '/oauth/revoke');
    assert.equal(mock.calls.at(-1)[1].get('token'), oauthReply(1).refresh_token);
    assert.doesNotMatch(JSON.stringify(logs), /FAKE_OAUTH_ONLY_SECRET|fake-authorization-code|https/);
    flow.dispose();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('A newer attempt, expiry or cancellation invalidates pending OAuth state', async () => {
  const mock = mockOAuth();
  const storage = freshStore(session);
  const logs = [];
  let now = fixedNow;
  const flow = grainOAuth({ storage, fetcher: mock.fetcher, log: message => logs.push(message),
    now: () => now, identify: async () => assert.fail('No code should be exchanged') });
  const start = async () => new URLSearchParams({
    state: new URL((await flow.start(endpoint, redirect)).authorizationUrl).searchParams.get('state'), code: fakeCode,
  });
  const superseded = await start();
  const expired = await start();
  await assert.rejects(flow.complete(endpoint, superseded), /sign-in/);
  assert.deepEqual(await flow.status(endpoint), { state: 'signing_in' });
  now += 10 * 60_000;
  await assert.rejects(flow.complete(endpoint, expired), /sign-in/);
  assert.ok(logs.includes('Grain oauth_callback expired_state'));
  const cancelled = await start();
  await flow.cancel();
  await assert.rejects(flow.complete(endpoint, cancelled), /sign-in/);
  assert.deepEqual(await storage.get(), session);
  assert.ok(mock.calls.every(([path]) => path !== '/oauth/token' && path !== '/oauth/revoke'));
  assert.doesNotMatch(logs.join(), /fake-authorization-code|https/);
  flow.dispose();
});

test('OAuth refuses mismatched endpoints, provider errors, invalid issuer and unverifiable identity', async () => {
  const mock = mockOAuth();
  const store = freshStore();
  const logs = [];
  const flow = grainOAuth({ storage: store, fetcher: mock.fetcher, log: value => logs.push(value),
    identify: async () => ({ handle: secret }) });
  mock.setMetadata({ ...oauthMetadata, token_endpoint: 'https://unrelated.example.test/token' });
  await assert.rejects(flow.start(endpoint, redirect), /sign-in/);
  assert.equal(mock.calls.length, 1);
  mock.setMetadata(oauthMetadata);
  for (const form of [{ error: 'access_denied', error_description: secret },
    { iss: 'https://unrelated.example.test', code: fakeCode }, { iss: origin, code: fakeCode }]) {
    const started = await flow.start(endpoint, redirect);
    const state = new URL(started.authorizationUrl).searchParams.get('state');
    await assert.rejects(flow.complete(endpoint, new URLSearchParams({ ...form, state })), /sign-in/);
    assert.equal(await store.get(), null);
  }
  assert.equal(mock.calls.filter(([path]) => path === '/oauth/token').length, 1);
  assert.equal(mock.calls.filter(([path]) => path === '/oauth/revoke').length, 1);
  assert.deepEqual(await flow.status(endpoint), { state: 'error' });
  assert.doesNotMatch(logs.join(), /FAKE_OAUTH_ONLY_SECRET|fake-authorization-code|https/);
});

test('Apple large/medium tickets are streamed from BB loopback and JPEG output is bounded and auto-oriented', async () => {
  const image = await sharp(randomBytes(2200 * 1700 * 3), { raw: { width: 2200, height: 1700, channels: 3 } })
    .withMetadata({ orientation: 6 }).jpeg({ quality: 100 }).toBuffer();
  const jpeg = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const same = await grainJpeg(jpeg, signal);
  assert.equal(same.bytes, jpeg);
  assert.ok(image.length > 1_000_000);
  const encoded = await grainJpeg(image, signal);
  const info = await sharp(encoded.bytes).metadata();
  assert.equal(info.format, 'jpeg'); assert.equal(info.orientation, undefined);
  assert.deepEqual([info.width, info.height], [encoded.width, encoded.height]);
  assert.ok(info.width < info.height && info.height <= 2000);
  assert.ok(encoded.bytes.length <= 1_000_000);

  const calls = [];
  const prepare = appleRenditions({
    base: () => 'http://127.0.0.1:4321',
    tickets: async input => {
      calls.push(input);
      return { ok: true, tickets: { b: input.version === 'medium' ? photoTicket : null } };
    },
    fetcher: async (input, init) => {
      const url = new URL(input);
      assert.equal(url.origin, 'http://127.0.0.1:4321');
      assert.equal(url.pathname, '/api/v1/plugins/icloud/http/photo-version');
      assert.equal(url.searchParams.get('ticket'), photoTicket);
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers, undefined);
      return new Response(jpeg);
    },
  });
  const rendition = await prepare('library-fixture', ['b'], signal);
  assert.deepEqual((await rendition('b')).bytes, jpeg);
  assert.deepEqual(calls.map(call => [call.library, call.version, call.ids]), [
    ['library-fixture', 'large', ['b']], ['library-fixture', 'medium', ['b']],
  ]);
});

const input = { job: randomUUID(), library: 'fixture-library', ids: ['b', 'a'], group,
  title: 'Late summer', words: 'A day outside' };

function pipelineFixture(mode = 'success', initial = new Map()) {
  const events = [];
  const logs = [];
  let write;
  const pipeline = galleryPipeline({
    lookup: async () => session,
    groupSetting: async () => group,
    log: line => logs.push(line),
    receipts: {
      get: key => initial.get(key),
      begin: receipt => { assert.ok(!initial.has(receipt.key)); initial.set(receipt.key, { ...receipt }); },
      confirm: (key, uri) => { initial.get(key).uri = uri; },
    },
    prepare: async (library, ids) => {
      assert.equal(library, input.library); assert.deepEqual(ids, input.ids);
      return async id => { events.push(id); return { bytes: Buffer.from(id), width: id === 'a' ? 120 : 300, height: 200 }; };
    },
    fetcher: async (url, request) => {
      assert.equal(url.href, origin + '/xrpc/place.hud.uploadBlob');
      assert.equal(request.redirect, 'error'); assert.equal(request.method, 'POST');
      assert.equal(new Headers(request.headers).get('authorization'), 'Bearer ' + session.access);
      assert.equal(new Headers(request.headers).get('content-type'), 'image/jpeg');
      const letter = Buffer.from(request.body).toString();
      events.push('upload-' + letter);
      if (mode === 'upload-failure' && letter === 'a') return new Response(secret, { status: 502 });
      return Response.json({ blob: { $type: 'blob', ref: { $link: letter.repeat(32) }, mimeType: 'image/jpeg', size: 1 } });
    },
    call: async (_config, name, args, _signal, dispatch) => {
      events.push(name === 'query' ? args.method : name);
      if (name === 'describe_method') return { view: { view: { service, launch: [{ params: { feed: recent } }] } } };
      if (args.method === 'social.grain.group.listGroups') {
        assert.equal(args.params.member, account.did);
        assert.equal(args.service, service);
        return { response: { groups: mode === 'missing-group' ? [] :
          [{ ...group, galleries: mode === 'public' ? 'public' : 'members',
            viewer: { member: true, canPost: true, spacesUnsupported: mode === 'spaces' } }] } };
      }
      if (name === 'apply_writes') {
        if (mode === 'before-dispatch') throw new Error(secret);
        dispatch();
        write = args;
        if (mode === 'success') return { results: [0, 1, 2, 3, 4].map(i => ({ uri: i === 2 ? privateUri : 'at:fixture', cid: 'b'.repeat(32) })) };
        throw new Error(secret);
      }
      assert.deepEqual(args.params, { feed: recent, group: group.did, limit: 15 });
      const committed = initial.values().next().value;
      return { response: { items: mode === 'recovered' && committed ? [{ uri: privateUri,
        record: { createdAt: committed.createdAt, title: input.title, description: input.words } }] : [] } };
    },
  });
  return { pipeline, events, logs, initial, write: () => write };
}

test('Share uploads photos in order and posts with the private pool template once', async () => {
  const { pipeline, write, events } = pipelineFixture();
  const progress = [];
  assert.deepEqual(await pipeline(input, p => progress.push(p), signal), { state: 'shared', url: null });
  assert.deepEqual(events, ['describe_method', 'social.grain.group.listGroups', 'b', 'upload-b', 'a', 'upload-a', 'apply_writes']);
  assert.deepEqual(progress.map(p => [p.state, p.current ?? null]), [
    ['preparing', 1], ['preparing', 1], ['uploading', 1], ['preparing', 2], ['uploading', 2], ['posting', null],
  ]);
  const { values, writes } = write();
  assert.equal(values.to, group.did);
  assert.equal(values.description, input.words);
  assert.deepEqual(values.photos.map(p => [p.blob.ref.$link[0], p.aspectRatio]), [
    ['b', { width: 300, height: 200 }], ['a', { width: 120, height: 200 }],
  ]);
  assert.deepEqual(writes.map(w => w.collection), [
    'social.grain.photo', 'social.grain.photo.exif', 'social.grain.gallery', 'social.grain.gallery.item',
  ]);
  for (const w of writes) assert.deepEqual(w.space, { type: 'social.grain.group.pool', at: { $value: 'to' } });
  assert.deepEqual(writes[3].record, { gallery: { $uri: 'gallery' }, item: { $uri: 'photo' },
    position: { $index: true }, createdAt: { $now: true } });
  assert.deepEqual(writes[0].record, { photo: { $item: 'blob' }, aspectRatio: { $item: 'aspectRatio' },
    alt: { $item: 'alt' }, createdAt: { $now: true } });
  assert.deepEqual(writes[1].record, { $merge: [{ $item: 'exif' }, { photo: { $uri: 'photo' }, createdAt: { $now: true } }] });
  assert.equal(writes[1].whenItem, 'exif');
  assert.deepEqual(writes[2].record, { title: { $value: 'title' }, description: { $value: 'description' },
    facets: { $facets: 'description' },
    location: { $when: ['place'], value: { name: { $value: 'place.name' }, value: { $value: 'place.value' } } },
    address: { $value: 'place.address' },
    labels: { $when: ['labels'], value: { $type: 'com.atproto.label.defs#selfLabels', values: { $value: 'labels' } } },
    createdAt: { $value: 'createdAt' },
  });
  assert.deepEqual(await pipeline({ ...input, job: randomUUID() }, () => {}, signal), { state: 'shared', url: null });
  assert.equal(events.filter(e => e === 'apply_writes').length, 1);
});

test('Share refuses missing/unsupported groups and stops before apply_writes on upload failure', async () => {
  for (const mode of ['missing-group', 'public', 'spaces', 'upload-failure', 'before-dispatch']) {
    const fixture = pipelineFixture(mode);
    const result = await fixture.pipeline(input, () => {}, signal);
    assert.equal(result.state, 'failed', mode);
    assert.equal(fixture.write(), undefined, mode);
    assert.equal(fixture.initial.size, 0);
    assert.doesNotMatch(JSON.stringify([fixture.logs, result]), /FAKE_OAUTH_ONLY_SECRET/);
    if (mode === 'spaces') assert.match(result.message, /private group/);
    if (mode === 'upload-failure') assert.match(result.message, /upload/);
  }
});

test('An ambiguous write survives restart, checks the private feed and never dispatches again', async () => {
  const first = pipelineFixture('uncertain');
  assert.equal((await first.pipeline(input, () => {}, signal)).state, 'uncertain');
  assert.deepEqual(first.events.slice(-2), ['apply_writes', 'social.grain.feed.getFeed']);
  const retry = pipelineFixture('uncertain', first.initial);
  assert.equal((await retry.pipeline({ ...input, job: randomUUID(), checkOnly: true }, () => {}, signal)).state, 'uncertain');
  assert.deepEqual(retry.events, ['describe_method', 'social.grain.feed.getFeed']);
  const later = pipelineFixture('recovered', first.initial);
  assert.deepEqual(await later.pipeline(input, () => {}, signal), { state: 'shared', url: null });
  assert.deepEqual(later.events, ['describe_method', 'social.grain.feed.getFeed']);
  const absent = pipelineFixture('success');
  assert.deepEqual(await absent.pipeline({ ...input, checkOnly: true }, () => {}, signal), { state: 'not_sent' });
  assert.deepEqual(absent.events, []);
});

test('Journal checks the existing share ID when the start reply is lost', async () => {
  const calls = [];
  const result = await shareGallery({ async call(method, data) {
    calls.push([method, data.job]);
    if (method === 'shareGallery') throw new Error(secret);
    return { state: 'shared', url: null };
  } }, input, () => {}, signal);
  assert.deepEqual(calls, [['shareGallery', input.job], ['galleryProgress', input.job]]);
  assert.deepEqual(result, { state: 'shared', url: null });
});

test('OAuth callback and agent use the same verified account and the host parity tools work', async () => {
  const mock = mockOAuth();
  const photo = await sharp({ create: { width: 20, height: 10, channels: 3, background: 'purple' } }).jpeg().toBuffer();
  const andAbort = { experimental_caller: { kind: 'client' } };
  const host = createFakePluginHost({ pluginId: 'photos', appUrl: bbOrigin, agentSkillIds: ['photos'],
    sdk: { plugins: { async callRpc({ pluginId, method, input }) {
      assert.equal(pluginId, 'icloud');
      if (method === 'photosStatus') return 'shared';
      if (method === 'photoVersionTickets') return { ok: true, tickets: Object.fromEntries(input.ids.map(id => [id, photoTicket])) };
      if (method === 'photoLibraries') return { ok: true, libraries: [{ id: 'fixture-library', name: 'Library', kind: 'personal' }] };
      throw new Error(secret);
    } } } });
  const calls = [];
  const stored = freshStore();
  await registerPhotos(host.bb, {
    grainStorage: freshStore({ endpoint, token: '' }), groupStorage: freshStore(group), sessionStorage: stored,
    photoFetch: async (url, req) => {
      assert.equal(url.pathname, '/api/v1/plugins/icloud/http/photo-version');
      assert.equal(req.headers, undefined);
      return new Response(photo);
    },
    grainFetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path !== '/mcp' && path !== '/xrpc/place.hud.uploadBlob') return mock.fetcher(url, init);
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + oauthReply(0).access_token);
      if (path === '/xrpc/place.hud.uploadBlob') return Response.json({ blob: {
        $type: 'blob', ref: { $link: 'b'.repeat(32) }, mimeType: 'image/jpeg', size: init.body.length,
      } });
      const msg = init.body && JSON.parse(init.body);
      if (!msg) return new Response(null, { status: 405 });
      if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const result = (() => {
        if (msg.method === 'initialize') return { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: 'Fake HUD', version: '1' } };
        if (msg.method === 'tools/list') return { tools: ['describe_repo', 'query', 'describe_method', 'apply_writes']
          .map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) };
        assert.equal(msg.method, 'tools/call');
        calls.push(msg.params.name);
        let structuredContent;
        if (msg.params.name === 'describe_repo') {
          assert.deepEqual(msg.params.arguments, { actor: 'me' }); structuredContent = account;
        } else if (msg.params.name === 'describe_method') structuredContent = { view: { view: { service, launch: [{ params: { feed: recent } }] } } };
        else if (msg.params.name === 'query') structuredContent = { response: { groups: [{ ...group, galleries: 'members' }] } };
        else structuredContent = { results: [0, 1, 2, 3, 4].map(i => ({ uri: i === 2 ? privateUri : 'fixture', cid: 'b'.repeat(32) })) };
        return { content: [], structuredContent };
      })();
      return Response.json({ jsonrpc: '2.0', id: msg.id, result });
    },
  });
  try {
    const { behavior, inspection } = host.harness;
    const rpc = (method, data) => behavior.callRpc(method, data, andAbort);
    const start = (origin, site = 'same-origin') => behavior.fetchHttp('POST', '/grain-start', {
      headers: { origin, 'sec-fetch-site': site, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal((await start(bbOrigin, 'cross-site')).status, 400);
    assert.equal(mock.calls.length, 0);
    async function signIn(origin) {
      const started = await start(origin);
      assert.equal(started.status, 200, await started.clone().text());
      assert.equal(started.headers.get('set-cookie'), null);
      const auth = new URL((await started.json()).authorizationUrl);
      assert.equal(auth.searchParams.get('redirect_uri'), redirect);
      assert.deepEqual(await rpc('grainSignIn', null), { state: 'signing_in' });
      const query = new URLSearchParams({ state: auth.searchParams.get('state'), code: fakeCode, iss: oauthMetadata.issuer });
      return () => behavior.fetchHttp('GET', '/grain-callback?' + query);
    }
    const cancelledInSettings = await signIn('http://127.0.0.1:38886');
    const cancel = await behavior.fetchHttp('POST', '/grain-cancel', {
      headers: { origin: bbOrigin, 'content-type': 'application/json' }, body: '{}',
    });
    assert.deepEqual((await cancel.json()).status.grainSignIn, { state: 'signed_out' });
    assert.match((await cancelledInSettings()).headers.get('location'), /outcome=failed$/);
    const cancelledByAgent = await signIn(bbOrigin);
    const cancelled = await behavior.callAgentTool('photos_grain_settings', { action: 'cancel_sign_in' });
    assert.deepEqual(JSON.parse(cancelled.content[0].text).grainSignIn, { state: 'signed_out' });
    assert.match((await cancelledByAgent()).headers.get('location'), /outcome=failed$/);
    const finish = await signIn(bbOrigin);
    const callback = await finish();
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('set-cookie'), null);
    assert.match(callback.headers.get('location'), /outcome=signed-in$/);
    assert.match((await finish()).headers.get('location'), /outcome=failed$/);
    const status = await rpc('status', null);
    assert.deepEqual(status.grainSignIn, { state: 'signed_in', handle: account.handle });
    assert.doesNotMatch(JSON.stringify(status), /FAKE_OAUTH_ONLY_SECRET/);
    assert.ok(!(await behavior.callAgentTool('grain_list_tools', {})).isError);
    const libraries = await behavior.callAgentTool('photos_list_recent', {});
    assert.deepEqual(JSON.parse(libraries.content[0].text).libraries.map(library => library.id), [input.library]);

    const { job, ...gallery } = input;
    assert.ok(rpcContract.shareGallery.input.safeParse(input).success);
    assert.ok(!rpcContract.shareGallery.input.safeParse({ ...input, ids: ['a', 'a'] }).success);
    assert.ok(!rpcContract.shareGallery.input.safeParse({ ...input, title: 'é'.repeat(51) }).success);
    const shared = await behavior.callAgentTool('photos_share_gallery', gallery);
    assert.deepEqual(JSON.parse(shared.content[0].text), { state: 'shared', url: null, group: group.handle });
    assert.equal(calls.filter(name => name === 'apply_writes').length, 1);
    await rpc('shareGallery', input);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await rpc('galleryProgress', { job }), { state: 'shared', url: null });
    const signedOut = await behavior.callAgentTool('photos_grain_settings', { action: 'sign_out' });
    assert.equal(JSON.parse(signedOut.content[0].text).grainSignIn.state, 'signed_out');
    assert.equal(await stored.get(), null);
    assert.match(JSON.stringify(inspection.logEntries), /Grain oauth_start grain_origin/);
    assert.doesNotMatch(JSON.stringify(inspection.logEntries), /FAKE_OAUTH_ONLY_SECRET|fake-authorization-code/);
  } finally { await host.harness.lifecycle.dispose(); }
});
