import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replay, responses, snapshot, verifySource } from '../experiments/008/experiment.mjs';
import { score } from '../experiments/008/score.mjs';

const root = new URL('../experiments/008/', import.meta.url);
const recorded = (arm, order) => responses(new URL('measurements/' + arm + '-' + order + '.jsonl', root));
const discovery = (mutate = () => {}) => {
  const call = JSON.parse(recorded('discovery', 'forward')[0]);
  mutate(call.reply, call.reply.topics);
  return replay('discovery', 'forward', [JSON.stringify(call)]);
};

test('both arms see the same evidence without expected answers or previous reasoning', () => {
  for (const order of ['forward', 'reverse']) {
    for (const arm of ['baseline', 'discovery']) {
      const {next} = replay(arm, order, []);
      const data = JSON.parse(next.split('\n').at(-1));
      assert.deepEqual(Object.keys(data), ['run', 'lead', 'available', 'evidence']);
      assert.deepEqual(data.evidence, snapshot(order));
      assert.equal(data.lead, arm === 'baseline' ? data.available[0] : null);
    }
  }
});

test('inventory, eligibility, prior decisions, GTD and originals are bound even if the reply looks complete', () => {
  for (const change of [
    data => data.originals.shift(),
    data => data.originals.pop(),
    data => data.originals[0].mailbox = 'Archive',
    data => data.waiting.C7.pop(),
    data => data.waiting.C7.push('S1'),
    data => data.waiting.C7.push('M1'),
    data => data.originals[1].body += ' Private sentinel',
    data => data.pipeline.version = 'v2',
    data => data.prior.shift(),
    data => data.gtd.projects.pop(),
  ]) {
    const data = snapshot('forward');
    change(data);
    assert.throws(() => verifySource(data, 'forward'), /invalid inventory|missing or ineligible|incomplete or changed/);
  }
});

test('invalid proposals never get scores or widen coverage', () => {
  for (const [modify, error] of [
    [reply => reply.run = 'old', /version/],
    [(_, topics) => topics.pop(), /missing membership/],
    [(_, topics) => topics.push(topics[0]), /duplicate membership/],
    [(_, topics) => topics[0].members.push('C11'), /outside/],
    [(_, topics) => topics[0].covered = ['S1'], /format/],
    [(_, topics) => topics[0].plan = [], /format/],
    [(_, topics) => topics[0].evidence = ['S1'], /missing member evidence/],
    [(_, topics) => topics[0].evidence.push('unknown'), /unknown evidence/],
    [(_, topics) => topics[0].association = 'unknown', /unknown GTD/],
    [reply => reply.related[0].pair = ['C1','C5'], /invalid relationship/],
    [reply => reply.related.push({pair:['C3','C5'],reason:'duplicate edge'}), /duplicate relationship/],
    [reply => reply.related[0].approval = true, /format/],
    [reply => reply.related[0].reason = ' ', /format/],
  ]) assert.throws(() => discovery(modify), error);
  assert.throws(() => score(replay('discovery','forward',[])), /incomplete/);
});

test('complete coverage can still contain wrong decisions and owner override violations', () => {
  const trial = discovery((reply, topics) => {
    const get = id => topics.find(t => t.members.includes(id));
    get('C1').association = 'P2';
    get('C2').association = null;
    get('C7').association = 'P3';
    get('C7').outstanding = ['printName'];
    get('C1').members.pop();
    topics.push({...get('C1'), members:['C5'], evidence:['M5']});
    get('C6').members.push('C9');
    get('C6').evidence.push('M10');
    topics.splice(topics.findIndex(t => t.members[0] === 'C9'), 1);
    get('C4').association = 'P1';
    reply.related = [];
  });
  const {errors, relationships} = score(trial);
  assert.deepEqual(errors.splits, ['C1+C5']);
  assert.deepEqual(errors.merges, ['C6+C9']);
  assert.deepEqual(errors.missed, ['C7 chairs']);
  assert.deepEqual(errors.extra.sort(), ['C5 meter:E47', 'C7 printName']);
  assert.deepEqual(errors.overrides.sort(), ['D1','D2']);
  assert.equal(errors.unjustified.length, 1);
  assert.equal(errors.wrongTarget.length, 1);
  assert.equal(errors.missedMatch.length, 1);
  assert.equal(errors.unmatchedTopics.length, 3);
  assert.equal(relationships.missed.length, 1);
});

test('baseline picks one lead at a time and cannot reclaim previous mail', () => {
  const lines = recorded('baseline', 'forward');
  const partial = replay('baseline', 'forward', lines.slice(0,1));
  assert.throws(() => score(partial), /incomplete/);
  const assignment = JSON.parse(partial.next.split('\n').at(-1));
  const first = JSON.parse(lines[0]);
  first.reply.run = assignment.run;
  assert.throws(() => replay('baseline', 'forward', [lines[0], JSON.stringify(first)]), /already claimed/);
  const second = JSON.parse(lines[1]);
  second.reply.topics[0].members = [assignment.available.at(-1)];
  assert.throws(() => replay('baseline', 'forward', [lines[0], JSON.stringify(second)]), /lead/);
});

test('measured runs cover Inbox exactly once in either order with no transitive relationship', () => {
  for (const arm of ['baseline','discovery']) {
    const scores = ['forward','reverse'].map(order => {
      const trial = replay(arm, order, recorded(arm, order));
      const {data, topics} = trial;
      assert.deepEqual(topics.flatMap(t => t.covered).sort(), Object.values(data.waiting).flat().sort());
      assert.deepEqual(topics.find(t => t.members.includes('C7')).covered, ['M7','M8']);
      const metrics = score(trial);
      assert.equal(metrics.firstUseful.elapsedMs, topics[0].elapsedMs);
      if (arm === 'baseline') assert.equal(metrics.relationships, null);
      else {
        assert.equal(metrics.relationships.useful.length, 1);
        assert.equal(metrics.relationships.extra.length, 2);
        assert.deepEqual(metrics.errors.overrides, []);
      }
      return metrics;
    });
    assert.deepEqual(scores[0].groups, scores[1].groups);
  }
});

test('the comparison shows original subjects, account context and exact coverage', () => {
  const result = spawnSync(process.execPath, ['compare.mjs', 'measurements'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Covered — C7 \/ M8 · Re: Concert programme/);
  assert.match(result.stdout, /Sent · C7 \/ S1/);
  assert.doesNotMatch(result.stdout, /Covered — .*\/ (S1|A1)/);
  assert.match(result.stdout, /Useful relationships \| N\/A \| N\/A \| 1 \| 1/);
});

test('CLI rejects untrusted input with a bounded diagnostic', context => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-008-'));
  context.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'sample.jsonl');
  writeFileSync(file, '{"private":"sentinel"}');
  const result = spawnSync(process.execPath, ['next.mjs', 'baseline', 'forward', file], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Inbox Zero 008 rejected input — invalid response format/);
  assert.doesNotMatch(result.stderr, /sentinel/);
});

test('the runner follows new lead choices and times the first useful result, without assuming eight groups', () => {
  const lines = recorded('baseline', 'forward');
  const first = JSON.parse(lines[0]);
  const second = JSON.parse(lines[1]);
  first.reply.topics[0].outstanding = [];
  const wrongFirst = [JSON.stringify(first), ...lines.slice(1)];
  const metrics = score(replay('baseline', 'forward', wrongFirst));
  assert.equal(metrics.firstUseful.elapsedMs, first.elapsedMs + second.elapsedMs);
  assert.deepEqual(metrics.errors.missed, ['C1+C5 meter:E47']);

  const { waiting } = snapshot('forward');
  first.reply.topics[0].members = Object.keys(waiting);
  first.reply.topics[0].evidence = Object.values(waiting).flat();
  const overmerged = replay('baseline', 'forward', [JSON.stringify(first)]);
  assert.equal(overmerged.calls, 1);
  assert.equal(score(overmerged).firstUseful, null);
  assert.equal(score(overmerged).errors.merges.length, 43);
  assert.deepEqual(score(overmerged).errors.overrides.sort(), ['D1', 'D2']);
  assert.throws(() => replay('baseline', 'reverse', lines), /assignment/);
});
