import assert from 'node:assert/strict';
import test from 'node:test';
import { destinationAudienceLabel, destinationInitials } from '../destination.ts';
import { grainAudiences } from '../grain-audiences.ts';

const group = { did: 'did:web:group.example.test' };
const account = { did: 'did:web:admin.example.test', handle: 'admin.example.test' };
const moderator = { did: 'did:web:moderator.example.test', handle: 'moderator.example.test',
  displayName: '  Taylor Reed  ', avatar: 'https://photos.example.test/avatar.webp' };
const member = { did: 'did:web:member.example.test', handle: 'member.example.test',
  displayName: 'Casey', avatar: 'https://elsewhere.example.test/private-image.png' };
const session = { endpoint: 'https://photos.example.test/mcp', account, access: 'fixture-access' };
const signal = new AbortController().signal;

test('signed-in member pages merge admins, moderators and members by DID and omit join requests', async () => {
  const calls = [];
  const audiences = grainAudiences(async (config, tool, args) => {
    assert.equal(config.token, session.access);
    if (tool === 'describe_method') return { view: { view: { service: 'did:web:photos.example.test#grain_appview', launch: [] } } };
    calls.push(args);
    assert.deepEqual(args.params, { group: group.did, limit: 100 });
    return { response: { group, viewer: { member: true }, admins: [{ ...account, displayName: 'Avery Nguyen' },
      { ...moderator, role: 'Moderator' }], members: args.cursor ? [member] : [moderator],
    requests: [{ ...member, displayName: 'Private join request' }], cursor: args.cursor ? null : 'next' } };
  }, async () => session, assert.fail);
  assert.deepEqual(await audiences.get(group.did, account.did, signal), [
    { ...account, displayName: 'Avery Nguyen', avatar: null },
    { ...moderator, displayName: 'Taylor Reed' },
    { ...member, avatar: null },
  ]);
  assert.deepEqual(calls.map(args => args.cursor), [undefined, 'next']);
});

test('audience reads are coalesced, expire after three minutes and are scoped to the signed-in connection', async () => {
  let active = session;
  let clock = 100;
  let discovery = 0;
  let reads = 0;
  const audiences = grainAudiences(async (config, tool, args) => {
    if (tool === 'describe_method') {
      discovery++;
      return { view: { view: { service: 'did:web:photos.example.test#grain_appview', launch: [] } } };
    }
    assert.equal(config.endpoint, active.endpoint);
    assert.equal(args.method, 'social.grain.actor.getProfile');
    assert.equal(args.params.actor, active.account.did);
    reads++;
    return { response: { ...active.account, avatarThumb: 'https://cdn.bsky.app/small.webp', avatar: 'https://cdn.bsky.app/large.webp' } };
  }, async () => active, assert.fail, () => clock);
  const get = () => audiences.get('profile', active.account.did, signal);
  const [first, second] = await Promise.all([get(), get()]);
  assert.deepEqual(first, [{ ...account, displayName: null, avatar: 'https://cdn.bsky.app/small.webp' }]);
  assert.deepEqual(second, first);
  clock += 179_999;
  await get();
  assert.deepEqual([discovery, reads], [1, 1]);
  clock++;
  await get();
  assert.deepEqual([discovery, reads], [2, 2]);
  active = { ...session, endpoint: 'https://another.example.test/mcp', account: moderator };
  await assert.rejects(audiences.get('profile', account.did, signal), { category: 'grain_sign_in' });
  assert.equal((await get())[0].did, moderator.did);
  audiences.invalidate();
  await get();
  assert.deepEqual([discovery, reads], [4, 4]);
});

test('a withheld or incomplete roster reports a safe failure and does not populate the cache', async () => {
  const logs = [];
  let viewer = { member: false };
  let cursor = 'private-provider-cursor';
  const audiences = grainAudiences(async (_config, tool) => {
    if (tool === 'describe_method') return { view: { view: { service: 'did:web:photos.example.test#grain_appview', launch: [] } } };
    return { response: { group, viewer, members: [member], admins: [], cursor } };
  }, async () => session, message => logs.push(message));
  const get = () => audiences.get(group.did, account.did, signal);
  await assert.rejects(get(), { category: 'audience_result' });
  viewer = { member: true };
  await assert.rejects(get(), { category: 'audience_incomplete' });
  cursor = null;
  assert.equal((await get()).length, 1);
  assert.deepEqual(logs, ['Photos destination_audience audience_result', 'Photos destination_audience audience_incomplete']);
});

test('fallback initials and accessible descriptions use member names or handles', () => {
  assert.equal(destinationInitials({ ...account, displayName: 'Avery Nguyen' }), 'AN');
  assert.equal(destinationInitials({ ...account, displayName: 'E\u0301lodie Nguyen' }), 'E\u0301N');
  assert.equal(destinationInitials({ ...account, displayName: '📷' }), 'A');
  assert.equal(destinationInitials({ ...account, displayName: null }), 'A');
  const people = [{ ...moderator, displayName: 'Taylor Reed' }, { ...account, displayName: null, avatar: null }];
  assert.equal(destinationAudienceLabel('group', people), 'Members: Taylor Reed, @admin.example.test');
  assert.equal(destinationAudienceLabel('profile', people.slice(0, 1)), 'Profile: Taylor Reed');
  assert.equal(destinationAudienceLabel('group', null), 'Member list unavailable');
  assert.equal(destinationAudienceLabel('group', []), 'No members');
});
