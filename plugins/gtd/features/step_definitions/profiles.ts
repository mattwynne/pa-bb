import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import { Installation } from '../support/installation.ts';
import { png } from '../support/people-source.ts';
import type { GtdWorld } from '../support/world.ts';

type ProfilesWorld = GtdWorld & { fillResult?: { state: string; reason?: string; problems?: { reason: string }[] };
  shown?: unknown; installation?: Installation; panel?: Record<string, unknown>; unreadable?: string };
const path = (name: string) => `People/${name}.md`;
const note = (world: GtdWorld, name: string) => world.peopleSource.notes.get(path(name))!;
const personId = (world: GtdWorld, name: string) => world.ids.get('person:' + name) ?? world.people.find(path(name))!.id;
const shown = (world: GtdWorld, name: string) => world.profiles.view(personId(world, name))!;
/** Everything GTD shows about everyone, from its copy. */
const everyone = (world: GtdWorld) => world.profiles.directory().map(({ person }) => world.profiles.view(person.id))
  .map(view => ({ ...view, profile: view?.profile && { ...view.profile, copiedAt: 0 } }));
const refresh = async (world: GtdWorld, checkVersions: boolean) => {
  try { await world.profiles.refresh(world.peopleSource, AbortSignal.timeout(5000), checkVersions); }
  catch { /* A source that cannot be reached changes nothing. */ }
};
const newPhoto = Buffer.concat([Buffer.from(png, 'base64'), Buffer.from([0])]).toString('base64');

Given('the People note {string} has the bio {string} and a photo', function (this: GtdWorld, name: string, bio: string) {
  Object.assign(note(this, name), { bio, photo: png });
});
Given('the People note {string} has the bio {string}', function (this: GtdWorld, name: string, bio: string) {
  note(this, name).bio = bio;
});
Given('the People note {string} has the organisation {string}', function (this: GtdWorld, name: string, organization: string) {
  note(this, name).organization = organization;
});
Given('the People note {string} has a photo that cannot be opened', function (this: GtdWorld, name: string) {
  note(this, name).photo = 'unavailable';
});
Given('the People note {string} cannot be read', function (this: GtdWorld, name: string) {
  note(this, name).unreadable = true;
});
When('the People note {string} can be read again', function (this: GtdWorld, name: string) {
  note(this, name).unreadable = false;
});
Given('the People note {string} declares its Person ID and has the bio {string}', function (this: GtdWorld, name: string, bio: string) {
  const id = this.people.find(path(name))!.id;
  this.ids.set('person:' + name, id);
  Object.assign(note(this, name), { id, bio });
});
When('GTD fills the People profiles', async function (this: ProfilesWorld) {
  this.fillResult = await this.fill();
});
Given('GTD has copied the People profiles', async function (this: ProfilesWorld) {
  assert.equal((await this.fill()).state, 'filled');
  this.shown = everyone(this);
  this.peopleSource.profileReads = [];
});
When('GTD restarts and fills the People profiles', async function (this: ProfilesWorld) {
  this.open();
  this.peopleSource.profileReads = [];
  this.fillResult = await this.fill();
});
Then('no profile was read', function (this: GtdWorld) {
  assert.deepEqual(this.peopleSource.profileReads, []);
});
Then('{string} is shown with the bio {string} and a photo', function (this: GtdWorld, name: string, bio: string) {
  const { profile } = shown(this, name);
  assert.deepEqual([profile?.bio, profile?.photo?.base64, profile?.photoUnavailable], [bio, png, false]);
});
Then('{string} is shown with the organisation {string} and no bio or photo', function (this: GtdWorld, name: string, organization: string) {
  const { profile } = shown(this, name);
  assert.deepEqual([profile?.organization, profile?.bio, profile?.photo], [organization, null, null]);
});
Then('the directory lists {string} and {string}', function (this: GtdWorld, first: string, second: string) {
  assert.deepEqual(directory(this), [first, second]);
});
Then('the directory lists {string}, {string} and {string}', function (this: GtdWorld, first: string, second: string, third: string) {
  assert.deepEqual(directory(this), [first, second, third]);
});
/** The directory's rows, by name, with the organisation where there is one. Its rows carry no photo. */
function directory(world: GtdWorld) {
  const rows = world.profiles.directory();
  assert.ok(rows.every(row => row.profile?.photo == null));
  return rows.map(({ person, profile }) => (profile?.name ?? person.name) + (profile?.organization ? ` (${profile.organization})` : '')).sort();
}
Then('the fill waits because of {word} and nothing is copied', function (this: ProfilesWorld, category: string) {
  assert.deepEqual([this.fillResult?.state, this.fillResult?.problems?.map(problem => problem.reason)], ['waiting', [category]]);
  assert.equal(this.filled, false);
  assert.ok(this.profiles.directory().every(row => !row.profile));
});
Then('{string} is shown with the photo marked unavailable', function (this: GtdWorld, name: string) {
  const { profile } = shown(this, name);
  assert.deepEqual([profile?.photo, profile?.photoUnavailable], [null, true]);
});
When('the People source cannot be reached', function (this: GtdWorld) {
  this.peopleSource.reachable = false;
});
When('a refresh runs that checks versions', async function (this: GtdWorld) { await refresh(this, true); });
When('a refresh runs that does not check versions', async function (this: GtdWorld) { await refresh(this, false); });
Then('everyone is shown as before', function (this: ProfilesWorld) {
  assert.deepEqual(everyone(this), this.shown);
});
When('someone changes the bio of {string} to {string} in Obsidian', function (this: GtdWorld, name: string, bio: string) {
  note(this, name).bio = bio;
});
Then('{string} is shown with the bio {string}', function (this: GtdWorld, name: string, bio: string) {
  assert.equal(shown(this, name).profile?.bio, bio);
});
Then('only the profile of {string} was read again', function (this: GtdWorld, name: string) {
  assert.deepEqual(this.peopleSource.profileReads, [path(name)]);
});
When('someone adds the People note {string} with the bio {string} in Obsidian', function (this: GtdWorld, name: string, bio: string) {
  this.peopleSource.notes.set(path(name), { bio });
});
When('someone renames the People note {string} to {string} in Obsidian', function (this: GtdWorld, from: string, to: string) {
  const notes = this.peopleSource.notes;
  notes.set(path(to), notes.get(path(from))!);
  notes.delete(path(from));
});
Then('the Person who was {string} is shown as {string} with the bio {string}', function (this: GtdWorld, was: string, name: string, bio: string) {
  const { person, profile } = this.profiles.view(this.ids.get('person:' + was)!)!;
  assert.deepEqual([person.path, profile?.name, profile?.bio], [path(name), name, bio]);
});
When('someone sets the contact_id of {string} to {string} in Obsidian', function (this: GtdWorld, name: string, contact: string) {
  note(this, name).contact = contact;
});
When('someone removes the contact_id of {string} in Obsidian', function (this: GtdWorld, name: string) {
  delete note(this, name).contact;
});
Then('{string} stands for the contact {string}', function (this: GtdWorld, name: string, contact: string) {
  assert.equal(shown(this, name).person.contact, contact);
});
Then('{string} stands for no contact', function (this: GtdWorld, name: string) {
  assert.equal(shown(this, name).person.contact, null);
});
When('the People source confirms it saved a new {word} for {string}, and the note {word} be read straight after',
  async function (this: GtdWorld, field: string, name: string, read: string) {
    const saved = note(this, name);
    if (field === 'bio') saved.bio = 'A new bio.'; else saved.photo = newPhoto;
    saved.unreadable = read === 'cannot';
    const change = field === 'bio' ? { bio: 'A new bio.' }
      : { photo: { mime: 'image/png' as const, base64: newPhoto, path: path(name).replace(/\.md$/, '.png'), source: null }, photoUnavailable: false };
    await this.profiles.saved(personId(this, name), path(name), change, () => this.peopleSource.readProfile(path(name)));
  });
Then('{string} is shown with the new {word}', function (this: GtdWorld, name: string, field: string) {
  const { profile } = shown(this, name);
  if (field === 'bio') assert.equal(profile?.bio, 'A new bio.');
  else assert.equal(profile?.photo?.base64, newPhoto);
});
When('someone deletes the People note {string} in Obsidian', function (this: GtdWorld, name: string) {
  this.peopleSource.notes.delete(path(name));
});
Then('{string} is shown with the bio {string} and marked {word}', function (this: GtdWorld, name: string, bio: string, problem: string) {
  const view = shown(this, name);
  assert.deepEqual([view.profile?.bio, view.problem], [bio, problem]);
});

// The installation: the panel and the tools over a synthetic vault.
const alex = path('Alex Example');
const panel = (world: ProfilesWorld) => world.installation!.host.harness.behavior;
const personRef = (world: ProfilesWorld) => ({ source: 'vault', id: (world.panel!.person as string) });
async function shownInPanel(world: ProfilesWorld) {
  const call = (method: string, input: unknown) => panel(world).callRpc(method, input);
  return { directory: await call('listPeople', {}), page: await call('readPerson', personRef(world)),
    portrait: await call('readPersonPortrait', personRef(world)), pills: await call('resolvePeople', { links: ['People/Alex Example'] }) };
}
Given('an installation that has copied the profile of {string} with the bio {string}', async function (this: ProfilesWorld, name: string, bio: string) {
  const installation = this.installation = new Installation({ rpc: ({ method, input }) => {
    // The synthetic vault has no images; this note embeds one.
    if (method === 'readPerson' && input.path === alex)
      return { hash: 'b'.repeat(64), properties: { organization: 'Example Co', bio }, avatar: { path: 'People/alex.png', mime: 'image/png', base64: png } };
  } });
  installation.folders.push('People');
  installation.notes.set(path(name), `# ${name}\n`);
  await installation.imported();
  const listing = await installation.tool('gtd_list_people', {});
  this.panel = { person: listing.people[0].id };
});
Given('action text that links {string}', async function (this: ProfilesWorld, _link: string) {
  this.shown = await shownInPanel(this);
});
Then('the directory, the person page, the photo and the people pills are the same in the panel and the tools', async function (this: ProfilesWorld) {
  const offline = await shownInPanel(this);
  assert.deepEqual(offline, this.shown);
  const { directory, page, portrait, pills } = offline as any;
  assert.deepEqual([directory.people.length, page.bio, page.organization, portrait.base64, pills.people.length], [1, 'Paints fences.', 'Example Co', png, 1]);
  assert.deepEqual(await this.installation!.tool('gtd_list_people', {}), directory);
  const { avatar, ...rest } = page;
  assert.deepEqual(await this.installation!.tool('gtd_read_person', personRef(this)), { ...rest, avatar: { path: avatar.path } });
});
Then('saving a photo for {string} is not confirmed and the person page is unchanged', async function (this: ProfilesWorld, _name: string) {
  const saved = await panel(this).callRpc('savePersonAvatar', { ...personRef(this), expectedHash: 'b'.repeat(64), operationId: randomUUID(),
    attachmentOperationId: randomUUID(), selection: { kind: 'image', base64: png } }) as { outcome: string };
  // GTD cannot tell whether Obsidian received the save, so it is reported as unconfirmed, as before this slice.
  assert.equal(saved.outcome, 'uncertain');
  assert.deepEqual(await panel(this).callRpc('readPerson', personRef(this)), (this.shown as { page: unknown }).page);
});
Given('an installation whose People note {string} cannot be read', async function (this: ProfilesWorld, name: string) {
  this.unreadable = path(name);
  const installation = this.installation = new Installation({ rpc: ({ method, input }) => {
    if (method === 'readPerson' && input.path === this.unreadable) throw new Error('The note cannot be read');
  } });
  installation.folders.push('People');
  installation.notes.set(path(name), `# ${name}\n`);
  const status = await installation.startImport();
  assert.equal(status.people.profiles.state, 'waiting');
});
Then('the directory and the person page say GTD is waiting to copy People profiles because of {word}', async function (this: ProfilesWorld, category: string) {
  const waiting = { waiting: { stage: 'profiles', reason: 'profiles', categories: [category] } };
  assert.deepEqual(await panel(this).callRpc('listPeople', {}), waiting);
  assert.deepEqual(await panel(this).callRpc('readPerson', { source: 'vault', id: alex }), waiting);
  assert.deepEqual(await this.installation!.tool('gtd_list_people', {}), waiting);
  assert.deepEqual(await this.installation!.tool('gtd_read_person', { source: 'vault', id: alex }), waiting);
  assert.equal(await panel(this).callRpc('readPersonPortrait', { source: 'vault', id: alex }), null);
});
When('the People note {string} can be read again and the scheduled pass runs', async function (this: ProfilesWorld, _name: string) {
  this.unreadable = undefined;
  await panel(this).runSchedule('production-action-delivery');
});
Then('the directory lists {string} in the panel and the tools', async function (this: ProfilesWorld, name: string) {
  const listed = await panel(this).callRpc('listPeople', {}) as { people: { name: string }[] };
  assert.deepEqual(listed.people.map(person => person.name), [name]);
  assert.deepEqual(await this.installation!.tool('gtd_list_people', {}), listed);
});

// What the copy keeps right when the note's text does not change, or changes while GTD reads it.
When('the photo of {string} can be opened again', function (this: GtdWorld, name: string) {
  note(this, name).photo = png;
});
Then('{string} is shown with a photo', function (this: GtdWorld, name: string) {
  const { profile } = shown(this, name);
  assert.deepEqual([profile?.photo?.base64, profile?.photoUnavailable], [png, false]);
});
Given('the version of the People note {string} cannot be checked on its own', function (this: GtdWorld, name: string) {
  note(this, name).versionless = true;
});
When('a refresh that checks versions, run again, leaves no note unread', async function (this: GtdWorld) {
  const { unread } = await this.profiles.refresh(this.peopleSource, AbortSignal.timeout(5000), true);
  assert.equal(unread, 0);
});
When('someone duplicates the People note {string} as {string} in Obsidian', function (this: GtdWorld, name: string, copy: string) {
  this.peopleSource.notes.set(path(copy), { ...note(this, name) });
});
When('someone deletes the People notes {string} and {string} in Obsidian', function (this: GtdWorld, one: string, other: string) {
  this.peopleSource.notes.delete(path(one));
  this.peopleSource.notes.delete(path(other));
});
Then('{string} is marked {word}', function (this: GtdWorld, name: string, problem: string) {
  assert.equal(shown(this, name).problem, problem);
});
When('GTD saves the bio {string} for {string} while a refresh that checks versions is still reading their note',
  async function (this: GtdWorld, bio: string, name: string) {
    let release!: () => void;
    this.peopleSource.hold = new Promise(resolve => { release = resolve; });
    const reads = this.peopleSource.profileReads.length;
    const refreshing = this.profiles.refresh(this.peopleSource, AbortSignal.timeout(5000), true);
    while (this.peopleSource.profileReads.length === reads) await new Promise(resolve => setImmediate(resolve));
    note(this, name).bio = bio;
    this.peopleSource.hold = undefined;
    await this.profiles.saved(personId(this, name), path(name), { bio }, () => this.peopleSource.readProfile(path(name)));
    release();
    await refreshing;
  });
