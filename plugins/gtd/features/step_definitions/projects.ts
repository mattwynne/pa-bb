import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import { inNextActions } from '../../application/projects.ts';
import { areaId, type GtdWorld } from '../support/world.ts';

Given('a GTD catalog with the Areas {string} and {string}', function (this: GtdWorld, _first: string, _second: string) {
  this.open();
});
Given('Obsidian is not connected', function (this: GtdWorld & { installation?: { offline: boolean } }) {
  if (this.vault) this.vault.connected = false;
  if (this.installation) this.installation.offline = true;
});

Given('the Project {string}', function (this: GtdWorld, title: string) {
  this.create(title);
});
Given('the Project {string} in {string}', function (this: GtdWorld, title: string, area: string) {
  this.create(title, [area]);
});
Given('the Active Project {string}', function (this: GtdWorld, title: string) {
  this.create(title);
});
Given('the Active Project {string} with the open Action {string}', function (this: GtdWorld, title: string, action: string) {
  this.create(title);
  this.addAction(title, action);
});
Given('the Project {string} with the Action {string}', function (this: GtdWorld, title: string, action: string) {
  this.create(title, ['Home']);
  this.addAction(title, action);
});
Given('the Project {string} with the Action {string} and a linked thread', function (this: GtdWorld, title: string, action: string) {
  const project = this.create(title);
  this.addAction(title, action);
  this.threads.set('thread-1', project.id);
});
Given('the Project {string} deferred until {word}', function (this: GtdWorld, title: string, date: string) {
  const project = this.create(title);
  assert.equal(this.projects.defer({ requestId: randomUUID(), id: project.id, date }).state, 'applied');
});

When('I create the Project {string} in {string}', async function (this: GtdWorld, title: string, area: string) {
  this.outcome = this.projects.create({ requestId: randomUUID(), title, areaIds: [areaId(area)] });
  await this.catchUp();
});
When('I rename it to {string}', function (this: GtdWorld, title: string) {
  const [project] = this.store.transaction(() => this.store.list());
  this.outcome = this.projects.rename({ requestId: randomUUID(), id: project.id, title });
});
When('I rename {string} to {string}', async function (this: GtdWorld, from: string, title: string) {
  this.outcome = this.projects.rename({ requestId: randomUUID(), id: this.byTitle(from).id, title });
  await this.catchUp();
});
function only(world: GtdWorld) {
  const projects = world.store.transaction(() => world.store.list());
  assert.equal(projects.length, 1);
  return projects[0];
}
When('I mark it Done', function (this: GtdWorld) {
  this.outcome = this.projects.setStatus({ requestId: randomUUID(), id: only(this).id, status: 'done' });
});
When('I reopen it', function (this: GtdWorld) {
  this.outcome = this.projects.setStatus({ requestId: randomUUID(), id: only(this).id, status: 'active' });
});
When('I move it to Someday', function (this: GtdWorld) {
  this.outcome = this.projects.setStatus({ requestId: randomUUID(), id: only(this).id, status: 'someday' });
});
When('I defer it until {word}', function (this: GtdWorld, date: string) {
  this.outcome = this.projects.defer({ requestId: randomUUID(), id: only(this).id, date });
});
When('the date is {word}', function (this: GtdWorld, date: string) {
  this.projects.reactivateDue(date);
});
When('I assign it to {string} and {string}', function (this: GtdWorld, first: string, second: string) {
  this.outcome = this.projects.assign({ requestId: randomUUID(), id: only(this).id, areaIds: [areaId(first), areaId(second)] });
});
When('I add the Action {string}', function (this: GtdWorld, title: string) {
  this.addAction(only(this).title, title);
});
When('I complete {string}', function (this: GtdWorld, title: string) {
  const project = only(this).title;
  const outcome = this.actions.commands.execute({ kind: 'edit', requestId: randomUUID(), owner: this.owner(project),
    actionId: this.ids.get(title)!, patch: { status: 'done' } });
  assert.equal(outcome.status, 'committed');
});
When('I turn {string} into a Project', function (this: GtdWorld, title: string) {
  const source = this.store.transaction(() => this.store.list()).find(project => this.action(project.title, title))!;
  this.outcome = this.projects.convertAction({ requestId: randomUUID(), projectId: source.id, actionId: this.ids.get(title)! });
});

Then('{string} is an Active Project in {string}', function (this: GtdWorld, title: string, area: string) {
  const project = this.byTitle(title);
  assert.equal(project.status, 'active');
  assert.deepEqual(project.areaIds, [areaId(area)]);
});
Then('I am told that Project already exists', function (this: GtdWorld) {
  assert.equal(this.outcome?.state, 'exists');
});
Then('there is still one Project called {string}', function (this: GtdWorld, title: string) {
  this.byTitle(title);
});
Then('it is the same Project with the Action {string} and its linked thread', function (this: GtdWorld, action: string) {
  const project = only(this);
  assert.equal(this.outcome?.state, 'applied');
  assert.equal(this.threads.get('thread-1'), project.id);
  assert.ok(this.action(project.title, action));
});
Then('it is listed under Done and {string} is not in Next Actions', function (this: GtdWorld, action: string) {
  const project = only(this);
  assert.equal(project.status, 'done');
  assert.ok(!this.nextActions(project.title).includes(action));
});
Then('it is listed under Active and {string} is in Next Actions', function (this: GtdWorld, action: string) {
  const project = only(this);
  assert.equal(project.status, 'active');
  assert.deepEqual(this.nextActions(project.title), [action]);
});
Then('it is listed under Someday and its Actions are not in Next Actions', function (this: GtdWorld) {
  const project = only(this);
  assert.equal(project.status, 'someday');
  assert.equal(inNextActions(project), false);
});
Then('it is Deferred until {word} and its Actions are not in Next Actions', function (this: GtdWorld, date: string) {
  const project = only(this);
  assert.equal(project.status, 'deferred');
  assert.equal(project.deferUntil, date);
  assert.equal(inNextActions(project), false);
});
Then('it is Active with no deferral date', function (this: GtdWorld) {
  const project = only(this);
  assert.equal(project.status, 'active');
  assert.equal(project.deferUntil, null);
});
Then('it is listed in both {string} and {string}', function (this: GtdWorld, first: string, second: string) {
  assert.deepEqual(only(this).areaIds, [areaId(first), areaId(second)]);
});
Then('{string} is Done on {string}', function (this: GtdWorld, action: string, project: string) {
  assert.equal(this.action(project, action)?.status, 'done');
});
Then('{string} is an Active Project in the same Areas', function (this: GtdWorld, title: string) {
  assert.equal(this.outcome?.state, 'applied');
  const project = this.byTitle(title);
  assert.equal(project.status, 'active');
  assert.deepEqual(project.areaIds, [areaId('Home')]);
});
Then('{string} no longer has that open Action', function (this: GtdWorld, project: string) {
  assert.deepEqual(this.actions.queries.open(this.owner(project)).map(action => action.title), []);
});

Given('I marked {string} Done with request {string}', function (this: GtdWorld, title: string, requestId: string) {
  const project = this.create(title);
  this.firstOutcome = this.projects.setStatus({ requestId, id: project.id, status: 'done' });
});
When('request {string} arrives again', function (this: GtdWorld, requestId: string) {
  this.outcome = this.projects.setStatus({ requestId, id: only(this).id, status: 'done' });
});
Then('the answer is the same as the first time', function (this: GtdWorld) {
  assert.equal(this.firstOutcome?.state, 'applied');
  assert.deepEqual(this.outcome, this.firstOutcome);
});
Then('the journal has one entry for {string}', function (this: GtdWorld, requestId: string) {
  assert.equal(this.journal().filter(entry => entry.requestId === requestId).length, 1);
});
Then("the journal's latest entry records the rename with the old and new titles", function (this: GtdWorld) {
  const [latest] = this.journal();
  assert.equal(latest.command, 'rename');
  assert.equal(latest.before?.title, 'Paint the fence');
  assert.equal(latest.after.title, 'Paint the back fence');
  assert.equal(latest.before?.id, latest.after.id);
});

Given('I renamed, deferred and added an Action to {string}', function (this: GtdWorld, title: string) {
  const project = this.create(title);
  assert.equal(this.projects.rename({ requestId: randomUUID(), id: project.id, title: 'Paint the back fence' }).state, 'applied');
  assert.equal(this.projects.defer({ requestId: randomUUID(), id: project.id, date: '2027-03-01' }).state, 'applied');
  this.addAction('Paint the back fence', 'Buy paint');
  this.firstOutcome = { state: 'applied', project: this.byTitle('Paint the back fence') };
});
When('GTD restarts', function (this: GtdWorld) {
  this.open();
});
Then('the Project has the same ID, title, status, deferral date and Actions', function (this: GtdWorld) {
  const before = this.firstOutcome;
  assert.ok(before?.state === 'applied');
  assert.deepEqual(this.byTitle('Paint the back fence'), before.project);
  assert.deepEqual(this.actions.queries.list(this.owner('Paint the back fence')).map(action => action.title), ['Buy paint']);
});

Given('Inbox Zero asks to add the Action {string} to {string}', function (this: GtdWorld, action: string, project: string) {
  this.create(project);
  this.ids.set('request', action);
});
When('GTD saves the Action', function (this: GtdWorld) {
  const project = only(this).title;
  const outcome = this.addAction(project, this.ids.get('request')!);
  this.ids.set('reported', outcome.status === 'committed' ? 'applied' : 'retry');
});
Then('the request is reported as applied', function (this: GtdWorld) {
  // A committed Action needs nothing further from Obsidian before it is reported.
  assert.equal(this.ids.get('reported'), 'applied');
  assert.ok(this.action(only(this).title, this.ids.get('request')!));
});
