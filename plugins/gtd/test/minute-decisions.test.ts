// The minute's decisions, tested directly: no Obsidian, no database, no clock (Plans 058 to 062, and 068).
import assert from 'node:assert/strict';
import test from 'node:test';
import { changeCheck, counterPatience, sweepLimit } from '../application/change-check.ts';
import { frontLimit, minuteBatch, minuteReads, rotationPage, rotationResumes } from '../application/minute-batch.ts';
import { ownWriteLimit, ownWrites } from '../application/own-writes.ts';
import { readAgainHolds, settleTime, todoLook, type LookOwner } from '../application/todo-look.ts';
import { auditPage } from '../application/checks.ts';

const owner = (generation: string, record = 'v0', held = false): LookOwner => ({ generation, record, held });
const rows = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ generation: `${prefix}${i}` }));
const t0 = 1_000_000;

// The batch: order and caps (Plans 058, 061, 062).

test('the batch puts edited notes first, then settled notes, then GTD\'s own writes, then the rotation\'s page', () => {
  const page = rows('p', 3);
  const batch = minuteBatch([{ generation: 'e' }], [{ generation: 's' }, { generation: 'e' }], ['o', 's'], generation => ({ generation }), page);
  assert.deepEqual(batch.rows.map(row => row.generation), ['e', 's', 'o', 'p0', 'p1', 'p2']);
  assert.deepEqual(batch.writing.map(row => row.generation), ['o']);
});

test('the front of the batch takes at most 16, and GTD\'s own writes keep only the places left', () => {
  assert.equal(frontLimit, 16);
  const batch = minuteBatch(rows('e', 10), rows('s', 4), ['o0', 'o1', 'o2', 'o3'], generation => ({ generation }), rows('p', 17));
  assert.equal(batch.front.length, 16);
  assert.deepEqual(batch.writing.map(row => row.generation), ['o0', 'o1']);
  assert.deepEqual(batch.pageRows.length, 16);
  assert.equal(batch.rows.length, 32);
});

test('an owner already in front is not read twice from the rotation\'s page, and an own write is not fetched twice', () => {
  const fetched: string[] = [];
  const page = [{ generation: 'a' }, { generation: 'b' }];
  const batch = minuteBatch([page[0]!], [], ['a', 'c'], generation => { fetched.push(generation); return { generation }; }, page);
  assert.deepEqual(fetched, ['c']);
  assert.deepEqual(batch.rest.map(row => row.generation), ['b']);
});

test('the rotation\'s page is the in-step view\'s page: one number', () => {
  assert.equal(rotationPage, 16);
  assert.equal(auditPage, rotationPage);
});

test('the rotation resumes where it stopped, restarts after its last page, and keeps its place when cut short before reading', () => {
  const page = rows('p', 17);
  const all = minuteBatch([], [], [], () => { throw new Error('unused'); }, page);
  assert.equal(rotationResumes(all, { offset: 32, pageLength: 17, inspected: 16, aborted: false }), 48);
  const last = minuteBatch([], [], [], () => { throw new Error('unused'); }, rows('p', 5));
  assert.equal(rotationResumes(last, { offset: 32, pageLength: 5, inspected: 5, aborted: false }), 0);
  assert.equal(rotationResumes(all, { offset: 32, pageLength: 17, inspected: 6, aborted: true }), 38);
  assert.equal(rotationResumes(all, { offset: 32, pageLength: 17, inspected: 0, aborted: true }), 32);
  assert.equal(rotationResumes(all, { offset: 32, pageLength: 17, inspected: 0, aborted: false }), 0);
  // A minute the edited notes used up resumes where it stopped.
  const crowded = minuteBatch(rows('e', 16), [], [], () => { throw new Error('unused'); }, page);
  assert.equal(rotationResumes(crowded, { offset: 32, pageLength: 17, inspected: 16, aborted: false }), 32);
  assert.equal(rotationResumes(crowded, { offset: 32, pageLength: 17, inspected: 20, aborted: false }), 36);
});

// The minute's own record of what it read (Plan 063, fault 2).

test('the minute\'s record holds only the reads handed it, remembers the last version and TODO section of each owner, and a fresh one knows nothing', () => {
  const minute = minuteReads(() => true);
  assert.deepEqual(minute.reads(), []);
  assert.equal(minute.lastRead('a'), undefined);
  minute.read({ generation: 'a', kind: 'project' }, 'v1', 's1');
  minute.read({ generation: 'b', kind: 'area' }, 'v2', 's2');
  minute.read({ generation: 'a', kind: 'project' }, 'v3', 's3');
  assert.deepEqual(minute.reads(), [{ generation: 'a', version: 'v1' }, { generation: 'b', version: 'v2' }, { generation: 'a', version: 'v3' }]);
  assert.deepEqual(minute.lastRead('a'), { generation: 'a', version: 'v3', section: 's3' });
  assert.equal(minute.lastRead('c'), undefined);
  // The next minute's record starts empty.
  assert.deepEqual(minuteReads(() => true).reads(), []);
});

test('a read by the minute takes in the Area and defer date only for a Project GTD keeps', () => {
  const minute = minuteReads(generation => generation === 'kept');
  assert.equal(minute.read({ generation: 'kept', kind: 'project' }, 'v1', 's1'), true);
  assert.equal(minute.read({ generation: 'other', kind: 'project' }, 'v1', 's1'), false);
  assert.equal(minute.read({ generation: 'kept', kind: 'area' }, 'v1', 's1'), false);
});

// The look: settle, read again, remember (Plans 061, 062).

test('a changed TODO section is queued only when a later look, at least 45 seconds on, finds the same section', () => {
  assert.equal(settleTime, 45_000);
  const look = todoLook(), a = owner('a');
  look.nextLook();
  const prior = look.versionFound(a, 'v1', t0)!;
  assert.ok(prior);
  look.sectionFound(a, prior, 'v1', 's1', false, t0);
  assert.deepEqual(look.queuedOwners(), []);
  assert.equal(look.settlingCount(), 1);
  // The same look, later: still settling.
  assert.equal(look.versionFound(a, 'v1', t0 + 60_000), undefined);
  assert.deepEqual(look.queuedOwners(), []);
  // The next look, too soon.
  look.nextLook();
  assert.equal(look.versionFound(a, 'v1', t0 + 44_999), undefined);
  assert.deepEqual(look.queuedOwners(), []);
  // The look after, 45 seconds on.
  look.nextLook();
  assert.equal(look.versionFound(a, 'v1', t0 + 45_000), undefined);
  assert.deepEqual(look.queuedOwners(), ['a']);
  assert.equal(look.settlingCount(), 0);
});

test('a further change to the TODO section starts the wait again; typing elsewhere in the note does not', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.sectionFound(a, look.versionFound(a, 'v1', t0)!, 'v1', 's1', false, t0);
  look.nextLook();
  // Typing elsewhere: a new version, the same section, keeps the first sighting.
  look.sectionFound(a, look.versionFound(a, 'v2', t0 + 60_000)!, 'v2', 's1', false, t0 + 60_000);
  assert.deepEqual(look.queuedOwners(), ['a']);
  const b = owner('b');
  look.sectionFound(b, look.versionFound(b, 'v1', t0)!, 'v1', 's1', false, t0);
  look.nextLook();
  look.sectionFound(b, look.versionFound(b, 'v2', t0 + 60_000)!, 'v2', 's2', false, t0 + 60_000);
  assert.deepEqual(look.queuedOwners(), ['a']);
  look.nextLook();
  assert.equal(look.versionFound(b, 'v2', t0 + 100_000), undefined);
  assert.deepEqual(look.queuedOwners(), ['a']);
  look.nextLook();
  look.versionFound(b, 'v2', t0 + 105_000);
  assert.deepEqual(look.queuedOwners(), ['a', 'b']);
});

test('a settled note that changes its TODO section again goes back to settling; typing elsewhere keeps it queued', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.sectionFound(a, look.versionFound(a, 'v1', t0)!, 'v1', 's1', false, t0);
  look.nextLook();
  look.versionFound(a, 'v1', t0 + 60_000);
  assert.deepEqual(look.queuedOwners(), ['a']);
  look.nextLook();
  assert.equal(look.versionFound(a, 'v1', t0 + 120_000), undefined);
  look.sectionFound(a, look.versionFound(a, 'v2', t0 + 120_000)!, 'v2', 's1', false, t0 + 120_000);
  assert.deepEqual(look.take(['a']), new Map([['a', { version: 'v2', section: 's1' }]]));
  const b = owner('b');
  look.sectionFound(b, look.versionFound(b, 'v1', t0)!, 'v1', 's1', false, t0);
  look.nextLook();
  look.versionFound(b, 'v1', t0 + 60_000);
  look.sectionFound(b, look.versionFound(b, 'v2', t0 + 60_000)!, 'v2', 's2', false, t0 + 60_000);
  assert.deepEqual(look.queuedOwners(), []);
  assert.equal(look.waiting('b'), true);
});

test('a note at GTD\'s record, or a version already looked at, stops waiting and is not read', () => {
  const look = todoLook(), a = owner('a', 'v0');
  look.nextLook();
  look.sectionFound(a, look.versionFound(a, 'v1', t0)!, 'v1', 's1', false, t0);
  assert.equal(look.versionFound(a, 'v0', t0), undefined);
  assert.equal(look.waiting('a'), false);
  // Its other sections changed: looked at, not read again.
  look.sectionFound(a, look.versionFound(a, 'v2', t0)!, 'v2', 's0', true, t0);
  assert.equal(look.versionFound(a, 'v2', t0), undefined);
  assert.equal(look.waiting('a'), false);
});

test('a held note is read even at GTD\'s record, and read again only when its TODO section changes', () => {
  const look = todoLook(), a = owner('a', 'v0', true);
  look.nextLook();
  const prior = look.versionFound(a, 'v0', t0);
  assert.ok(prior);
  look.take([]);
  // The minute read it and it held on section s1.
  look.afterRead('a', { version: 'v1', section: 's1' }, { version: 'v1', reached: true, hold: 'section' });
  look.sectionFound(a, look.versionFound(a, 'v2', t0)!, 'v2', 's1', false, t0);
  assert.equal(look.waiting('a'), false);
  look.sectionFound(a, look.versionFound(a, 'v3', t0)!, 'v3', 's2', false, t0);
  assert.equal(look.waiting('a'), true);
});

test('a note that has gone or that Obsidian declines stops waiting', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.sectionFound(a, look.versionFound(a, 'v1', t0)!, 'v1', 's1', false, t0);
  look.notShown('a');
  assert.equal(look.waiting('a'), false);
  look.sectionFound(a, look.versionFound(a, 'v2', t0)!, 'v2', 's2', false, t0);
  look.notShown('a', 'v2');
  assert.equal(look.versionFound(a, 'v2', t0), undefined);
});

test('a picked note is taken off the queue, and goes back only when not reached or unanswered before it was read', () => {
  const look = todoLook();
  const settle = (generation: string) => {
    const o = owner(generation);
    look.sectionFound(o, look.versionFound(o, 'v1', t0)!, 'v1', 's1', false, t0);
  };
  look.nextLook(); settle('a'); settle('b'); settle('c'); settle('d');
  look.nextLook(); for (const g of ['a', 'b', 'c', 'd']) look.versionFound(owner(g), 'v1', t0 + 60_000);
  const picked = look.take(['a', 'b', 'c', 'd', 'x']);
  assert.deepEqual([...picked.keys()], ['a', 'b', 'c', 'd']);
  assert.deepEqual(look.queuedOwners(), []);
  look.afterRead('a', picked.get('a')!, { reached: false });
  look.afterRead('b', picked.get('b')!, { reached: true, hold: 'unavailable' });
  look.afterRead('c', picked.get('c')!, { version: 'v2', reached: true });
  look.afterRead('d', picked.get('d')!, { reached: true, hold: 'scope' });
  assert.deepEqual(look.queuedOwners(), ['a', 'b']);
  assert.equal(look.versionFound(owner('c'), 'v2', t0), undefined);
  assert.equal(look.versionFound(owner('d'), 'v1', t0), undefined);
});

/** A look whose note 'a' settled on section s1 at version v1 and has just been picked by the minute's batch. */
function picked(look = todoLook()) {
  look.nextLook();
  look.sectionFound(owner('a'), look.versionFound(owner('a'), 'v1', t0)!, 'v1', 's1', false, t0);
  look.nextLook();
  look.versionFound(owner('a'), 'v1', t0 + 60_000);
  return { look, found: look.take(['a']).get('a')! };
}

test('a picked note held by a change under the read, no answer or an uncertain save is queued again once, read at the next look without settling again, then left', () => {
  assert.deepEqual([...readAgainHolds].sort(), ['observation', 'receipt', 'unavailable']);
  for (const hold of readAgainHolds) {
    const { look, found } = picked();
    const held = owner('a', 'v0', true);
    look.afterRead('a', found, { version: 'v2', reached: true, hold });
    assert.deepEqual(look.queuedOwners(), ['a'], hold);
    // The next look: he wrote elsewhere again (v3), TODO as it settled. It stays queued for this look's batch.
    look.nextLook();
    look.sectionFound(held, look.versionFound(held, 'v3', t0 + 120_000)!, 'v3', 's1', false, t0 + 120_000);
    assert.deepEqual(look.queuedOwners(), ['a'], hold);
    assert.equal(look.settlingCount(), 0);
    // Held the same way again: remembered and left to the rotation, so the note is not read every minute.
    look.afterRead('a', look.take(['a']).get('a')!, { version: 'v3', reached: true, hold });
    assert.deepEqual(look.queuedOwners(), [], hold);
    look.nextLook();
    look.sectionFound(held, look.versionFound(held, 'v4', t0 + 180_000)!, 'v4', 's1', false, t0 + 180_000);
    assert.equal(look.waiting('a'), false, hold);
  }
});

test('a note queued again for its one retry is read only at a look that compared it; other settled notes wait as before', () => {
  const { look, found } = picked();
  look.afterRead('a', found, { version: 'v2', reached: true, hold: 'unavailable' });
  // The next look could not compare it (Obsidian slow, or the look ran out of time): it waits, still queued.
  look.nextLook();
  assert.deepEqual(look.toRead(new Set()), []);
  assert.deepEqual(look.queuedOwners(), ['a']);
  // A look that compared it, with TODO as it settled, reads it.
  assert.deepEqual(look.toRead(new Set(['a'])), ['a']);
  // A settled note the batch did not reach is read at the next minute whether or not that look compared it.
  const other = picked();
  other.look.afterRead('a', other.found, { reached: false });
  other.look.nextLook();
  assert.deepEqual(other.look.toRead(new Set()), ['a']);
});

test('the one retry is given back by a read that does not hold, or by a new section starting to settle; a fresh look has it', () => {
  const { look, found } = picked();
  const held = owner('a', 'v0', true);
  look.afterRead('a', found, { version: 'v2', reached: true, hold: 'observation' });
  look.afterRead('a', look.take(['a']).get('a')!, { version: 'v2', reached: true });
  // A later edit settles and holds the same way: tried again once more.
  look.afterRead('a', picked(look).found, { version: 'v5', reached: true, hold: 'observation' });
  assert.deepEqual(look.queuedOwners(), ['a']);
  // Requeued, then he changes the TODO section: it settles anew, and its read may be tried again once.
  look.nextLook();
  look.sectionFound(held, look.versionFound(held, 'v6', t0 + 300_000)!, 'v6', 's2', false, t0 + 300_000);
  assert.equal(look.settlingCount(), 1);
  look.nextLook();
  look.versionFound(held, 'v6', t0 + 360_000);
  look.afterRead('a', look.take(['a']).get('a')!, { version: 'v6', reached: true, hold: 'observation' });
  assert.deepEqual(look.queuedOwners(), ['a']);
  // After a reload, the first such hold is tried again.
  const fresh = picked();
  fresh.look.afterRead('a', fresh.found, { version: 'v2', reached: true, hold: 'receipt' });
  assert.deepEqual(fresh.look.queuedOwners(), ['a']);
});

test('a held note remembers the TODO section the delivery read, so typing elsewhere afterwards is read once and nothing settles', () => {
  const { look, found } = picked();
  const held = owner('a', 'v0', true);
  // He added a line between the look that queued s1 and the delivery, which read s2 and held on it.
  look.afterRead('a', found, { version: 'v2', section: 's2', reached: true, hold: 'duplicate_action' });
  look.nextLook();
  look.sectionFound(held, look.versionFound(held, 'v3', t0 + 120_000)!, 'v3', 's2', false, t0 + 120_000);
  assert.equal(look.waiting('a'), false);
  assert.equal(look.settlingCount(), 0);
  // The next version is looked at, not read.
  assert.equal(look.versionFound(held, 'v3', t0 + 180_000), undefined);
  // A delivery that held before it read the note keeps the section it queued.
  const before = picked();
  before.look.afterRead('a', before.found, { reached: true, hold: 'binding' });
  before.look.nextLook();
  before.look.sectionFound(held, before.look.versionFound(held, 'v3', t0 + 120_000)!, 'v3', 's1', false, t0 + 120_000);
  assert.equal(before.look.waiting('a'), false);
});

test('a hold that reading will not clear is remembered and left to the rotation, as is an incomplete listing', () => {
  for (const hold of ['section', 'heading_missing', 'first_task', 'duplicate_action', 'conflict', 'scope', 'binding', 'inventory', 'gtd_fault']) {
    const { look, found } = picked();
    look.afterRead('a', found, { version: 'v2', reached: true, hold });
    assert.deepEqual(look.queuedOwners(), [], hold);
  }
});

// Every read takes in a changed TODO section only once it has settled (Plan 068).

test('a read that finds a changed TODO section takes nothing in, and the look settles it from the next look', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  assert.equal(look.readFound(a, 'v1', 's1', t0), false);
  assert.equal(look.settlingCount(), 1);
  assert.deepEqual(look.waitingOwners(), ['a']);
  look.nextLook();
  assert.equal(look.versionFound(a, 'v1', t0 + 60_000), undefined);
  assert.deepEqual(look.queuedOwners(), ['a']);
});

test('a read takes in a settling section only from an earlier look, at least 45 seconds on; until then it keeps the first sighting', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.sectionFound(a, look.versionFound(a, 'v1', t0)!, 'v1', 's1', false, t0);
  // The rotation, later in the same look, and with his typing elsewhere: not yet, and the wait does not start again.
  assert.equal(look.readFound(a, 'v2', 's1', t0 + 5_000), false);
  look.nextLook();
  assert.equal(look.readFound(a, 'v2', 's1', t0 + 44_999), false);
  look.nextLook();
  assert.equal(look.readFound(a, 'v2', 's1', t0 + 45_000), true);
  assert.deepEqual(look.waitingOwners(), []);
  // The look settles a sighting the rotation kept, from its first time.
  const other = todoLook();
  other.nextLook();
  other.sectionFound(a, other.versionFound(a, 'v1', t0)!, 'v1', 's1', false, t0);
  other.readFound(a, 'v2', 's1', t0 + 30_000);
  other.nextLook();
  assert.equal(other.versionFound(a, 'v2', t0 + 50_000), undefined);
  assert.deepEqual(other.queuedOwners(), ['a']);
});

test('a read of a queued note takes in its section and takes it off the queue; another section settles anew', () => {
  const settled = () => {
    const look = todoLook();
    look.nextLook();
    look.sectionFound(owner('a'), look.versionFound(owner('a'), 'v1', t0)!, 'v1', 's1', false, t0);
    look.nextLook();
    look.versionFound(owner('a'), 'v1', t0 + 60_000);
    assert.deepEqual(look.queuedOwners(), ['a']);
    return look;
  };
  const same = settled();
  assert.equal(same.readFound(owner('a'), 'v1', 's1', t0 + 61_000), true);
  assert.deepEqual(same.waitingOwners(), []);
  const changed = settled();
  assert.equal(changed.readFound(owner('a'), 'v2', 's2', t0 + 61_000), false);
  assert.deepEqual(changed.queuedOwners(), []);
  assert.equal(changed.settlingCount(), 1);
});

test('a picked note is taken in only with the section it settled with; another settles again', () => {
  const { look, found } = picked();
  assert.equal(look.readFound(owner('a'), 'v2', 's1', t0 + 61_000, found), true);
  assert.equal(look.readFound(owner('a'), 'v3', 's2', t0 + 61_000, found), false);
  assert.equal(look.settlingCount(), 1);
  look.nextLook();
  assert.equal(look.versionFound(owner('a'), 'v3', t0 + 121_000), undefined);
  assert.deepEqual(look.queuedOwners(), ['a']);
});

test('a held note is taken in on the section it held on, and settles on any other', () => {
  const { look, found } = picked();
  const held = owner('a', 'v0', true);
  look.afterRead('a', found, { version: 'v2', section: 's2', reached: true, hold: 'duplicate_action' });
  assert.equal(look.readFound(held, 'v3', 's2', t0 + 700_000), true);
  assert.deepEqual(look.waitingOwners(), []);
  assert.equal(look.readFound(held, 'v4', 's3', t0 + 700_000), false);
  assert.deepEqual(look.waitingOwners(), ['a']);
});

test('a read that leaves a note forgets that the look had looked at its version, so the next look follows it', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.notShown('a', 'v1');
  assert.equal(look.versionFound(a, 'v1', t0), undefined);
  assert.equal(look.readFound(a, 'v1', 's1', t0), false);
  look.nextLook();
  assert.equal(look.versionFound(a, 'v1', t0 + 60_000), undefined);
  assert.deepEqual(look.queuedOwners(), ['a']);
});

test('a note the look cannot follow is read once at a later look 45 seconds on, and again only while its section keeps changing', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.readFound(a, 'v1', 's1', t0);
  // Not at the same look, nor too soon.
  look.notFollowed('a', t0 + 60_000);
  look.nextLook();
  look.notFollowed('a', t0 + 30_000);
  assert.deepEqual(look.queuedOwners(), []);
  look.nextLook();
  look.notFollowed('a', t0 + 60_000);
  assert.deepEqual(look.queuedOwners(), ['a']);
  // The read finds another section: a new first sighting, read once more at the next look.
  let found = look.take(['a']).get('a')!;
  assert.deepEqual(found, { version: 'v1', section: 's1' });
  assert.equal(look.readFound(a, 'v2', 's2', t0 + 61_000, found), false);
  look.nextLook();
  look.notFollowed('a', t0 + 120_000);
  found = look.take(['a']).get('a')!;
  assert.equal(look.readFound(a, 'v2', 's2', t0 + 121_000, found), true);
  // Taken in: nothing waits, and the look reads nothing more.
  for (let i = 0; i < 5; i++) { look.nextLook(); look.notFollowed('a', t0 + 180_000 + i * 60_000); }
  assert.deepEqual(look.waitingOwners(), []);
});

test('a note the look cannot follow whose read Obsidian does not answer is left to the rotation, not read every minute', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.readFound(a, 'v1', 's1', t0);
  look.nextLook();
  look.notFollowed('a', t0 + 60_000, true);
  // The front was full: not read, so it waits for the next minute, even though Obsidian still declines its version.
  let found = look.take(['a']).get('a')!;
  look.afterRead('a', found, { reached: false });
  look.nextLook();
  look.notFollowed('a', t0 + 120_000, true);
  assert.deepEqual(look.toRead(new Set()), ['a']);
  // Read, and Obsidian did not answer the read: left to the rotation.
  found = look.take(['a']).get('a')!;
  look.afterRead('a', found, { reached: true, hold: 'unavailable' });
  for (let i = 0; i < 5; i++) { look.nextLook(); look.notFollowed('a', t0 + 180_000 + i * 60_000, true); }
  assert.deepEqual(look.waitingOwners(), []);
});

test('a settling note Obsidian does not answer for is read once settled, and waits for the next minute while the read is not answered', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  look.readFound(a, 'v1', 's1', t0);
  look.nextLook();
  look.notFollowed('a', t0 + 60_000);
  const found = look.take(['a']).get('a')!;
  look.afterRead('a', found, { reached: true, hold: 'unavailable' });
  assert.deepEqual(look.queuedOwners(), ['a']);
  // Obsidian answers at the next look: the same section is taken in.
  look.nextLook();
  assert.equal(look.readFound(a, 'v1', 's1', t0 + 120_000, look.take(['a']).get('a')), true);
});

test('a settled note Obsidian declines to show stops waiting, so a read it does not answer is not tried every minute', () => {
  const { look, found } = picked();
  look.afterRead('a', found, { reached: true, hold: 'unavailable' });
  assert.deepEqual(look.queuedOwners(), ['a']);
  look.nextLook();
  look.notFollowed('a', t0 + 120_000, true);
  assert.deepEqual(look.waitingOwners(), []);
  // Obsidian not answering the look is not a refusal: the settled note waits.
  const again = picked();
  again.look.afterRead('a', again.found, { reached: true, hold: 'unavailable' });
  again.look.nextLook();
  again.look.notFollowed('a', t0 + 120_000);
  assert.deepEqual(again.look.queuedOwners(), ['a']);
});

test('a note that is not changing is never read by this: a held note on its section, and a note at GTD\'s record', () => {
  const { look, found } = picked();
  const held = owner('a', 'v0', true);
  look.afterRead('a', found, { version: 'v2', section: 's2', reached: true, hold: 'duplicate_action' });
  // A note at GTD's record: nothing ever settled.
  const b = owner('b');
  for (let i = 0; i < 5; i++) {
    look.nextLook();
    const now = t0 + 120_000 + i * 60_000;
    assert.equal(look.versionFound(b, 'v0', now), undefined);
    look.notFollowed('b', now);
    // Each rotation's read of the held note, and each look that cannot follow it.
    assert.equal(look.readFound(held, 'v2', 's2', now), true);
    look.notFollowed('a', now);
    assert.deepEqual(look.waitingOwners(), []);
  }
});

test('a sighting is forgotten once GTD finds the note as it last read it, so the same cut made again later settles again', () => {
  const look = todoLook(), a = owner('a');
  look.nextLook();
  assert.equal(look.readFound(a, 'v1', 's1', t0), false);
  // He pasted the line back: the note is as GTD last read it.
  look.nextLook();
  assert.equal(look.versionFound(a, 'v0', t0 + 60_000), undefined);
  assert.deepEqual(look.waitingOwners(), []);
  // He cuts it again ten minutes later, and the rotation reads it.
  look.nextLook();
  assert.equal(look.readFound(a, 'v1', 's1', t0 + 600_000), false);
  look.notFollowed('a', t0 + 600_000);
  assert.deepEqual(look.queuedOwners(), []);
});

test('a fresh look takes in no changed section at a read, and reads nothing it cannot follow', () => {
  const look = todoLook();
  look.nextLook();
  look.notFollowed('a', t0);
  assert.deepEqual(look.waitingOwners(), []);
  assert.equal(look.readFound(owner('a', 'v0', true), 'v1', 's1', t0), false);
});

test('GTD may write to a note at its record, with a save pending, or at a version matched to that same record', () => {
  const look = todoLook(), a = owner('a', 'r1');
  assert.equal(look.writableVersion({ ...a, saving: false }, 'r1'), true);
  assert.equal(look.writableVersion({ ...a, saving: true }, 'v9'), true);
  assert.equal(look.writableVersion({ ...a, saving: false }, 'v2'), false);
  assert.equal(look.writableSection(a, 'v2', 's', true, t0), true);
  assert.equal(look.writableVersion({ ...a, saving: false }, 'v2'), true);
  // GTD's record moved on: the match no longer stands.
  assert.equal(look.writableVersion({ ...owner('a', 'r2'), saving: false }, 'v2'), false);
  // A changed TODO section is not written; it settles.
  assert.equal(look.writableSection(owner('b'), 'v3', 's3', false, t0), false);
  assert.equal(look.waiting('b'), true);
});

test('a fresh look knows nothing: after a reload every note is compared and nothing waits', () => {
  const look = todoLook();
  assert.deepEqual(look.waitingOwners(), []);
  assert.deepEqual(look.queuedOwners(), []);
  assert.equal(look.settlingCount(), 0);
  assert.ok(look.versionFound(owner('a', 'v0'), 'v1', t0));
  assert.equal(look.writableVersion({ ...owner('a', 'v0'), saving: false }, 'v1'), false);
});

// GTD's own writes (Plan 062).

test('owners wait oldest first, and are forgotten with their tries once nothing is left to write', () => {
  const writes = ownWrites();
  assert.deepEqual(writes.waiting(['b', 'a']), ['b', 'a']);
  assert.deepEqual(writes.waiting(['a', 'c', 'b']), ['b', 'a', 'c']);
  writes.found(new Map(), 'a', null, () => 'k');
  assert.equal(writes.mayWrite({ generation: 'a', identityHeld: false, settling: false }, () => 'k'), false);
  assert.deepEqual(writes.waiting(['b', 'c']), ['b', 'c']);
  assert.deepEqual(writes.waiting(['a', 'b', 'c']), ['b', 'c', 'a']);
  assert.equal(writes.mayWrite({ generation: 'a', identityHeld: false, settling: false }, () => 'k'), true);
});

test('at most 8 owners are taken to write each look', () => {
  assert.equal(ownWriteLimit, 8);
  const writes = ownWrites(), picked = new Map<string, string>();
  for (let i = 0; i < 10; i++) writes.found(picked, `o${i}`, `v${i}`, () => 'k');
  assert.equal(picked.size, 8);
  assert.equal(writes.full(picked), true);
  assert.deepEqual([...picked.keys()], ['o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7']);
});

test('a note that has gone is tried once, then not again until GTD\'s record differs; a settling note is not taken', () => {
  const writes = ownWrites(), picked = new Map<string, string>();
  writes.waiting(['a', 'b']);
  writes.found(picked, 'a', null, () => 'k1');
  writes.found(picked, 'b', undefined, () => 'k1');
  assert.equal(picked.size, 0);
  assert.equal(writes.mayWrite({ generation: 'a', identityHeld: false, settling: false }, () => 'k1'), false);
  assert.equal(writes.mayWrite({ generation: 'a', identityHeld: false, settling: false }, () => 'k2'), true);
  assert.equal(writes.mayWrite({ generation: 'b', identityHeld: false, settling: true }, () => 'k1'), false);
});

test('a held note is not written by this path, except a note that changed or did not answer', () => {
  const writes = ownWrites();
  const may = (hold?: string, identityHeld = false) => writes.mayWrite({ generation: 'a', identityHeld, hold, settling: false }, () => 'k');
  assert.equal(may('observation'), true);
  assert.equal(may('unavailable'), true);
  assert.equal(may('section'), false);
  assert.equal(may('conflict'), false);
  assert.equal(may(undefined, true), false);
});

test('a write that met a changing note or no answer is retried once, then left; a success clears the retry', () => {
  const writes = ownWrites();
  writes.waiting(['a']);
  const may = (key = 'k') => writes.mayWrite({ generation: 'a', identityHeld: false, hold: 'observation', settling: false }, () => key);
  writes.afterWrite('a', { written: false, reached: true, hold: 'observation' }, () => 'k');
  assert.equal(may(), true);
  writes.afterWrite('a', { written: false, reached: true, hold: 'unavailable' }, () => 'k');
  assert.equal(may(), false);
  assert.equal(may('k2'), true);
  // Not reached, or left for the next look: nothing changes.
  const other = ownWrites();
  other.afterWrite('b', { written: false, reached: false, hold: 'observation' }, () => 'k');
  other.afterWrite('b', { written: false, reached: false, hold: 'observation' }, () => 'k');
  assert.equal(other.mayWrite({ generation: 'b', identityHeld: false, hold: 'observation', settling: false }, () => 'k'), true);
  // A success clears the retry, so a later failure is retried once again.
  const third = ownWrites();
  third.afterWrite('c', { written: false, reached: true, hold: 'observation' }, () => 'k');
  third.afterWrite('c', { written: true, reached: true }, () => 'k');
  third.afterWrite('c', { written: false, reached: true, hold: 'observation' }, () => 'k');
  assert.equal(third.mayWrite({ generation: 'c', identityHeld: false, hold: 'observation', settling: false }, () => 'k'), true);
  // Any other reason is left at once.
  const fourth = ownWrites();
  fourth.afterWrite('d', { written: false, reached: true, hold: 'section' }, () => 'k');
  assert.equal(fourth.mayWrite({ generation: 'd', identityHeld: false, settling: false }, () => 'k'), false);
});

test('a fresh record of GTD\'s own writes knows nothing: after a reload every owner waiting is tried', () => {
  const writes = ownWrites();
  assert.deepEqual(writes.waiting([]), []);
  assert.equal(writes.mayWrite({ generation: 'a', identityHeld: false, settling: false }, () => 'k'), true);
  assert.equal(writes.full(new Map()), false);
});

// The change check (Plan 061).

test('a quiet minute does not check versions; a moved, missing or never-read counter does', () => {
  const check = changeCheck();
  assert.equal(check.due('c:1'), 0);
  assert.equal(check.paged(5, 5, 5), undefined);
  assert.equal(check.due('c:1'), undefined);
  assert.equal(check.due('c:2'), 0);
  check.paged(5, 5, 5);
  assert.equal(check.due(null), 0);
  check.paged(5, 5, 5);
  // A check that began without a counter is not remembered as complete.
  assert.equal(check.due(null), 0);
});

test('a check covers at most 200 notes a minute and continues the next minute, even if the counter is quiet', () => {
  assert.equal(sweepLimit, 200);
  const check = changeCheck();
  assert.equal(check.due('c:1'), 0);
  check.paged(200, 200, 201);
  assert.equal(check.due('c:1'), 200);
  check.paged(40, 120, 120);
  assert.equal(check.due('c:1'), 240);
  check.paged(80, 80, 80);
  assert.equal(check.due('c:1'), undefined);
});

test('a check in which a note went unanswered is not remembered, and says once that it failed and once that it recovered', () => {
  const check = changeCheck();
  check.due('c:1');
  check.failed();
  assert.deepEqual(check.paged(3, 3, 3), { level: 'warn', outcome: 'failed' });
  assert.equal(check.due('c:1'), 0);
  check.failed();
  assert.equal(check.paged(3, 3, 3), undefined);
  check.due('c:1');
  assert.deepEqual(check.paged(3, 3, 3), { level: 'info', outcome: 'recovered' });
  assert.equal(check.due('c:1'), undefined);
});

test('the counter: said once at the first look, unavailable once after 3 minutes without it, available once when back', () => {
  assert.equal(counterPatience, 3);
  const check = changeCheck();
  assert.deepEqual(check.counterSeen(null), [{ level: 'info', outcome: 'unanswered' }]);
  assert.deepEqual(check.counterSeen(null), []);
  assert.deepEqual(check.counterSeen(null), [{ level: 'warn', outcome: 'unavailable' }]);
  assert.deepEqual(check.counterSeen(null), []);
  assert.deepEqual(check.counterSeen('c:1'), [{ level: 'info', outcome: 'available' }]);
  assert.deepEqual(check.counterSeen('c:1'), []);
  assert.deepEqual(changeCheck().counterSeen('c:1'), [{ level: 'info', outcome: 'available' }]);
});

test('a fresh change check knows nothing: the first look after a reload checks every note', () => {
  const check = changeCheck();
  assert.equal(check.due('c:1'), 0);
  assert.equal(check.paged(0, 0, 0), undefined);
});
