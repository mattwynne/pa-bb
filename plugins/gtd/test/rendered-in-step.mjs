// Rendered review of the GTD Obsidian view and the page status lines, with synthetic readInStep results in the contract's shape.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { doneFromNoteWords, droppedWords, holdWords, jobWords } from '../domain/hold-words.ts';

const minute = 60_000;
const page64 = (panel, id) => `/plugins/gtd/${panel}/${Buffer.from(JSON.stringify(['one', id])).toString('base64url')}`;
const panels = { project: 'projects', area: 'areas', person: 'people' };
const intervals = { listings: minute, projection: minute, people_follow: minute, people_versions: 5 * minute, standards: 5 * minute,
  todo_audit: minute, conversations: minute, imports: minute, reactivation: minute, history: 60 * minute };
const unrecorded = ['reactivation', 'history'];

/** The view GTD returns in each state the review covers. */
export function inStepView(state, now = Date.now()) {
  const jobs = Object.entries(intervals).map(([job, intervalMs]) => {
    const late = state === 'holds' && job === 'listings', done = job === 'imports';
    const finishedAt = done ? now - 60 * minute : late ? now - 2 * minute : now - 20_000;
    return { job, intervalMs, startedAt: finishedAt - 400, finishedAt, covered: unrecorded.includes(job) ? null : 12, ms: 400,
      result: late ? 'unavailable' : unrecorded.includes(job) ? 'not_recorded' : 'complete',
      okAt: late ? now - 9 * minute : finishedAt, overdue: late };
  });
  const hold = (owner, id, name, part, reason) => ({ owner, id, name, part, reason, words: holdWords(owner, part, reason),
    href: page64(panels[owner], id) });
  const empty = { holds: [], gone: [], unfollowed: [], writing: { count: 0, waiting: 0 }, notListed: [], overdue: [], dropped: [], doneFromNotes: [] };
  const view = { checkedAt: now - 20_000, agree: true, attention: 0, ...empty, jobs, auditRotation: { owners: 12, perMinute: 16, minutes: 1 } };
  if (state === 'agree') return view;
  if (state === 'holds') {
    const holds = [
      hold('area', 'area-learning', 'Learning', 'standard', 'standard_invalid'),
      hold('area', 'area-learning', 'Learning', 'todo', 'section_unreadable'),
      hold('project', 'project-woodworking', 'Learn woodworking', 'relationships', 'relationships_edited'),
      hold('project', 'project-woodworking', 'Learn woodworking', 'conversations', 'conversations_edited'),
      hold('project', 'project-trim', 'Order the trim', 'note', 'destination_occupied'),
      hold('person', 'person-avery', 'Avery Chen', 'person', 'duplicate_note'),
    ];
    const gone = [{ owner: 'project', id: 'project-shed', name: 'Paint the shed', words: holdWords('project', 'note', 'note_missing'),
      href: page64('projects', 'project-shed') }];
    const unfollowed = [{ folder: 'projects', path: 'Projects/Stray idea.md', name: 'Stray idea' },
      { folder: 'areas', path: 'Areas/Garden.md', name: 'Garden' }, { folder: 'people', path: 'People/Sam Unlisted.md', name: 'Sam Unlisted' }];
    const overdue = jobs.filter(job => job.overdue).map(job => ({ job: job.job, okAt: job.okAt, words: jobWords[job.job] }));
    return { ...view, agree: false, attention: holds.length + gone.length + unfollowed.length + 1 + overdue.length, holds, gone, unfollowed,
      writing: { count: 2, waiting: 1 }, overdue };
  }
  // A Project, Area and People note whose properties Obsidian cannot read, each held on its note (Plan 071).
  if (state === 'unreadable') {
    const holds = [hold('area', 'area-garden', 'Garden', 'note', 'properties_unreadable'),
      hold('project', 'project-gate', 'Fix the gate', 'note', 'properties_unreadable'),
      hold('person', 'person-avery', 'Avery Chen', 'person', 'properties_unreadable')];
    return { ...view, agree: false, attention: holds.length, holds };
  }
  // An Area, defer date, name or folder given to a Project note that GTD could not take in (Plans 058, 059): one of each, and one note held
  // for a projection failure and a field at once. A value GTD replaced, back in the note, is no longer held (Plan 075), nor a
  // note back in Done after a reopen (Plan 076).
  if (state === 'note-edits') {
    const holds = [
      hold('project', 'project-dishwasher', 'Replace the dishwasher', 'note', 'area_unmatched'),
      hold('project', 'project-reunion', 'Plan the reunion', 'note', 'area_refused'),
      hold('project', 'project-camp', 'Book summer camp', 'note', 'defer_unreadable'),
      hold('project', 'project-fence', 'Fix the fence', 'note', 'defer_passed'),
      hold('project', 'project-ukulele', 'Learn the ukulele', 'note', 'defer_status'),
      hold('project', 'project-hallway', 'Paint the hallway', 'note', 'note_differs_area'),
      hold('project', 'project-trip', 'Plan the trip', 'note', 'note_differs_defer'),
      // A Project note's name GTD could not take in (Plan 059).
      hold('project', 'project-passport', 'Renew passport', 'note', 'note_differs_name'),
      hold('project', 'project-garden', 'Plan the garden', 'note', 'name_unusable'),
      // A Project note moved in Obsidian whose folder GTD did not take in as its status (Plan 060).
      hold('project', 'project-shed', 'Build the shed', 'note', 'note_differs_status'),
      hold('project', 'project-bikes', 'Sell the bikes', 'note', 'status_folder_renamed'),
      hold('project', 'project-garage', 'Tidy the garage', 'note', 'save_refused,area_unmatched'),
    ];
    return { ...view, agree: false, attention: holds.length, holds };
  }
  // Edits GTD's own later change replaced (Plan 058): GTD and Obsidian agree, and each is listed for a week.
  if (state === 'replaced') {
    const entry = (id, name, field, typed, ago) => ({ owner: 'project', id, name, field, typed, at: now - ago, words: droppedWords(field, typed),
      href: page64('projects', id) });
    const dropped = [entry('project-dishwasher', 'Replace the dishwasher', 'area', 'Budget, Kitchen', 2 * 60 * minute),
      entry('project-camp', 'Book summer camp', 'defer_date', '2027-05-01', 26 * 60 * minute),
      entry('project-fence', 'Fix the fence', 'area', '', 3 * 24 * 60 * minute),
      entry('project-passport', 'Renew passport', 'name', 'Passport stuff', 4 * 24 * 60 * minute),
      entry('project-shed', 'Build the shed', 'status', 'Someday', 5 * 24 * 60 * minute),
      // A move into Done that GTD replaced can be made again in the note (Plan 076).
      entry('project-quilt', 'Finish the quilt', 'status', 'Done', 6 * 24 * 60 * minute)];
    return { ...view, attention: dropped.length, dropped };
  }
  // Projects marked Done because their notes moved into the Done folder (Plan 077), beside an edit GTD replaced: information,
  // counted in the tab as replaced edits are, and GTD and Obsidian still agree.
  if (state === 'done-from-notes') {
    const done = (id, name, threads, ago) => ({ id, name, at: now - ago, words: doneFromNoteWords(threads), href: page64('projects', id) });
    const counts = (linked, archived) => ({ linked, archived, already: 0, leftOpen: 0 });
    const doneFromNotes = [done('project-fence', 'Fix the fence', counts(3, 3), 5 * minute),
      done('project-camp', 'Book summer camp', counts(0, 0), 26 * 60 * minute),
      done('project-passport', 'Renew passport', { unconfirmed: true }, 3 * 24 * 60 * minute),
      done('project-trim', 'Compare custom window treatments for the living room and both upstairs bedrooms', null, 6 * 24 * 60 * minute)];
    const dropped = [{ owner: 'project', id: 'project-shed', name: 'Build the shed', field: 'status', typed: 'Someday', at: now - 60 * minute,
      words: droppedWords('status', 'Someday'), href: page64('projects', 'project-shed') }];
    return { ...view, attention: dropped.length + doneFromNotes.length, dropped, doneFromNotes };
  }
  // A long list: many holds with long names, as after a vault-wide edit.
  const holds = Array.from({ length: 60 }, (_, index) => hold('project', `project-${index}`,
    `Compare custom window treatments for the living room and both upstairs bedrooms, option ${index + 1}`,
    index % 2 ? 'relationships' : 'todo', index % 3 ? 'relationships_edited' : 'conflict'));
  return { ...view, agree: false, attention: holds.length, holds };
}

/** Navigate to the view by its tab, then check each state by keyboard, by accessible name and at the page width. */
export async function renderedInStep({ page, base, width, artifacts, nav, state, projectPath }) {
  const capture = name => page.screenshot({ path: join(artifacts, `in-step-${name}-${width}.png`), fullPage: true });
  const tabs = page.getByRole('navigation', { name: 'GTD views' });
  // The name a screen reader reads for the Obsidian tab, with the count in words.
  const named = async words => {
    const link = tabs.getByRole('link', { name: new RegExp(`^Obsidian\\s?, ${words}$`) });
    await link.waitFor();
    names.push((await link.ariaSnapshot()).split("\n")[0]);
  };
  const names = [];
  const fits = async () => assert.equal(await nav.evaluate(el => el.scrollWidth > el.clientWidth), false);
  const refresh = nav.getByRole('button', { name: 'Refresh', exact: true });

  state.value = 'agree';
  await page.goto(base + '/plugins/gtd/areas');
  const tab = tabs.getByRole('link', { name: 'Obsidian', exact: true });
  await tab.waitFor();
  for (let i = 0; i < 40 && !(await tab.evaluate(el => el.matches(':focus'))); i++) await page.keyboard.press('Tab');
  assert.equal(await tab.evaluate(el => el.matches(':focus-visible')), true, 'The Obsidian tab is reached by Tab');
  assert.notEqual(await tab.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
  await page.keyboard.press('Enter');
  await page.waitForURL('**/plugins/gtd/obsidian');
  const heading = nav.getByRole('heading', { name: 'Obsidian', level: 1 });
  await heading.waitFor();
  assert.equal(await heading.evaluate(el => document.activeElement === el), true, 'Focus moves to the view heading');
  await nav.getByRole('status').filter({ hasText: /^GTD and Obsidian agree\. Checked / }).waitFor();
  assert.equal(await tabs.getByRole('link', { name: 'Obsidian', exact: true }).getAttribute('aria-current'), 'page');
  // The scheduled checks open by keyboard and say in words how each run ended, including those GTD does not record.
  const summary = nav.getByText('Scheduled checks', { exact: true });
  await summary.focus();
  await page.keyboard.press('Enter');
  await nav.getByText(/^Reactivating deferred projects: ran; GTD does not record how it ended, /).waitFor();
  await nav.getByText(/^Listing the Contexts and Areas folders: finished, /).waitFor();
  await fits();
  await capture('agree');

  state.value = 'holds';
  await refresh.click();
  await nav.getByRole('heading', { name: 'Not shown in Obsidian (6)' }).waitFor();
  // The tab's count is read as words, not as a bare number.
  await named('12 to check');
  const status = nav.locator('[role="status"]').first();
  await status.getByText(/^GTD has not finished listing the Contexts and Areas folders since /).waitFor();
  await status.getByText('GTD is writing 2 changes to Obsidian. 1 has waited more than a few minutes.').waitFor();
  for (const words of [holdWords('area', 'standard', 'standard_invalid'), holdWords('person', 'person', 'duplicate_note'),
    holdWords('project', 'note', 'note_missing')]) await nav.getByText(words, { exact: true }).first().waitFor();
  await nav.getByRole('heading', { name: 'Notes missing (1)' }).waitFor();
  await nav.getByRole('heading', { name: 'Notes GTD does not follow (3)' }).waitFor();
  assert.equal(await nav.getByText('Projects folder', { exact: true }).count(), 1);
  // Each held entry links to its page, reached by Tab and opened by Enter.
  const avery = nav.getByRole('link', { name: 'Avery Chen', exact: true });
  for (let i = 0; i < 60 && !(await avery.evaluate(el => el.matches(':focus'))); i++) await page.keyboard.press('Tab');
  assert.equal(await avery.evaluate(el => el.matches(':focus-visible')), true, 'A held entry is reached by Tab');
  assert.equal(await avery.getAttribute('href'), page64('people', 'person-avery'));
  assert.equal(await nav.locator('code').count(), 0, 'No category code is shown');
  await fits();
  await capture('holds');

  state.value = 'long';
  await refresh.click();
  await nav.getByRole('heading', { name: 'Not shown in Obsidian (60)' }).waitFor();
  await named('60 to check');
  await fits();
  await capture('long');

  state.value = 'note-edits';
  await refresh.click();
  await nav.getByRole('heading', { name: 'Not shown in Obsidian (12)' }).waitFor();
  await named('12 to check');
  for (const reason of ['area_unmatched', 'area_refused', 'defer_unreadable', 'defer_passed', 'defer_status', 'note_differs_area', 'note_differs_defer',
    'note_differs_name', 'name_unusable', 'note_differs_status', 'status_folder_renamed', 'save_refused,area_unmatched']) await nav.getByText(holdWords('project', 'note', reason), { exact: true }).waitFor();
  assert.equal(await nav.locator('code').count(), 0, 'No category code is shown');
  await fits();
  await capture('note-edits');

  state.value = 'replaced';
  await refresh.click();
  await nav.getByRole('heading', { name: 'Edits GTD replaced (6)' }).waitFor();
  await nav.getByRole('status').filter({ hasText: /^GTD and Obsidian agree\. Checked / }).waitFor();
  await named('6 to check');
  for (const [field, typed] of [['area', 'Budget, Kitchen'], ['defer_date', '2027-05-01'], ['area', ''], ['name', 'Passport stuff'], ['status', 'Someday'], ['status', 'Done']])
    await nav.getByText(droppedWords(field, typed), { exact: true }).waitFor();
  await fits();
  await capture('replaced');

  state.value = 'done-from-notes';
  await refresh.click();
  await nav.getByRole('heading', { name: 'Projects marked Done from Obsidian (4)' }).waitFor();
  await nav.getByRole('status').filter({ hasText: /^GTD and Obsidian agree\. Checked / }).waitFor();
  await named('5 to check');
  await nav.getByText('GTD marked these projects Done because their notes were moved into the Done folder in Obsidian. Each is listed for seven days.', { exact: true }).waitFor();
  for (const threads of [{ linked: 3, archived: 3, already: 0, leftOpen: 0 }, { linked: 0, archived: 0, already: 0, leftOpen: 0 },
    { unconfirmed: true }, null]) await nav.getByText(doneFromNoteWords(threads), { exact: true }).waitFor();
  const fence = nav.getByRole('link', { name: 'Fix the fence', exact: true });
  assert.equal(await fence.getAttribute('href'), page64('projects', 'project-fence'));
  // Start from the refresh control and reach the Project through the rendered view's tab order.
  await refresh.focus();
  for (let i = 0; i < 40 && !(await fence.evaluate(el => el.matches(':focus'))); i++) await page.keyboard.press('Tab');
  assert.equal(await fence.evaluate(el => el.matches(':focus-visible')), true, 'The Done Project link is reached by Tab');
  assert.notEqual(await fence.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
  // After the edits GTD replaced.
  assert.ok(await nav.getByRole('heading', { name: 'Edits GTD replaced (1)' }).evaluate((replaced, done) =>
    !!(replaced.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING), await nav.getByRole('heading', { name: 'Projects marked Done from Obsidian (4)' }).elementHandle()));
  console.log(`in-step ${width}: done from notes as read: ${JSON.stringify(await nav.locator('#gtd-in-step-done').locator('..').innerText())}`);
  await fits();
  await capture('done-from-notes');
  await page.keyboard.press('Enter');
  await page.waitForURL(base + page64('projects', 'project-fence'));
  await nav.getByRole('heading', { name: 'Fix the fence', exact: true }).waitFor();
  await tabs.getByRole('link', { name: /^Obsidian/ }).click();
  await page.waitForURL('**/plugins/gtd/obsidian');

  state.value = 'unreadable';
  await refresh.click();
  await nav.getByRole('heading', { name: 'Not shown in Obsidian (3)' }).waitFor();
  await named('3 to check');
  for (const owner of ['area', 'project', 'person'])
    await nav.getByText(holdWords(owner, owner === 'person' ? 'person' : 'note', 'properties_unreadable'), { exact: true }).waitFor();
  assert.equal(await nav.locator('code').count(), 0, 'No category code is shown');
  console.log(`in-step ${width}: unreadable note words as read: ${JSON.stringify(holdWords('project', 'note', 'properties_unreadable'))}`);
  await fits();
  await capture('unreadable');

  state.value = 'error';
  await refresh.click();
  const alert = nav.getByRole('alert');
  await alert.getByText("Could not read GTD's records, so whether GTD and Obsidian agree is unknown.").waitFor();
  await named('state unknown');
  assert.equal(await tabs.locator('.gtd-tab-count [aria-hidden="true"]').textContent(), '?');
  await fits();
  await capture('error');
  state.value = 'agree';
  await alert.getByRole('button', { name: 'Retry' }).click();
  await nav.getByRole('status').filter({ hasText: /^GTD and Obsidian agree\./ }).waitFor();

  // The Project page's held sections say so in the same words.
  state.value = 'page';
  await page.goto(base + projectPath);
  await nav.getByText(holdWords('project', 'todo', 'section_unreadable'), { exact: true }).waitFor();
  await nav.getByText(holdWords('project', 'relationships', 'relationships_edited'), { exact: true }).waitFor();
  await fits();
  await capture('project-page');
  state.value = 'page-unreadable';
  await page.reload();
  await nav.getByText(holdWords('project', 'todo', 'properties_unreadable'), { exact: true }).waitFor();
  await fits();
  await capture('project-page-unreadable');
  state.value = 'agree';
  console.log(`in-step ${width}: tab text as read: ${JSON.stringify(names)}`);
  console.log(`in-step ${width}: tab by keyboard, heading focus, agree with job outcomes, a hold of each kind with links, a long list, each note-edit notice, notes whose properties cannot be read, error with Retry, page status lines`);
}
