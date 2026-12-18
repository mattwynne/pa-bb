import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const digest = text => createHash('sha256').update(text).digest('hex');
const contract = read('contract.md');
const prompts = { baseline: read('baseline.md'), discovery: read('discovery.md') };

export function snapshot(order) {
  const source = read('evidence.json');
  const data = JSON.parse(source);
  if (order === 'reverse') {
    data.waiting = Object.fromEntries(Object.entries(data.waiting).reverse());
    data.originals.reverse();
  }
  return data;
}

function assignment(arm, evidence, available) {
  const lead = arm === 'baseline' ? available[0] : null;
  const instructions = contract + '\n' + prompts[arm];
  const input = { lead, available, evidence };
  const run = digest(instructions + JSON.stringify(input)).slice(0, 16);
  return { run, prompt: instructions + '\n' + JSON.stringify({run, ...input}) };
}

export class Invalid extends Error {}
function check(condition, reason) {
  if (!condition) throw new Invalid(reason);
}

const words = z.string().trim().min(1).max(1600);
const ids = z.array(words).min(1).max(25);
const topic = z.strictObject({
  members: ids, title: words, reason: words, evidence: ids,
  association: words.nullable(), basis: words,
  outstanding: z.array(z.enum(['meter:E47', 'meter:E49', 'confirm:June8', 'confirm:June12',
    'printName', 'chairs', 'identifyBooking', 'catering', 'enterGame', 'acknowledgeMap', 'replyReceipt'])),
});
const call = z.strictObject({
  elapsedMs: z.int().positive(),
  activeMs: z.int().positive().optional(),
  reply: z.strictObject({
    run: words,
    topics: z.array(topic).min(1).max(25),
    related: z.array(z.strictObject({ pair: z.tuple([words, words]), reason: words })).max(300),
  }),
});

function unique(items) {
  return new Set(items).size === items.length;
}

// Bind the complete screened inventory, context (including non-waiting messages),
// policy and GTD versions to the pre-agreed case. Never infer completeness from a reply.
export function verifySource(data, order) {
  const { waiting, originals, pipeline } = data;
  const eligible = Object.values(waiting).flat();
  check(Object.keys(waiting).length <= 25 && unique(eligible) && unique(originals.map(m => m.id)), 'invalid inventory');
  for (const [id, messages] of Object.entries(waiting)) {
    check(messages.length && messages.every(mid => originals.some(m =>
      m.id === mid && m.conversation === id && m.mailbox === pipeline.mailbox && m.body?.trim())), 'missing or ineligible original');
  }
  const forward = structuredClone(data);
  if (order === 'reverse') {
    forward.waiting = Object.fromEntries(Object.entries(waiting).reverse());
    forward.originals.reverse();
  }
  check(digest(JSON.stringify(forward)) === '08dde441f907c0ce047d9fdb44da72ff74558d7c27f38c06f7cb9c0315639f8a', 'incomplete or changed snapshot');
}

function validate(reply, data, available, arm) {
  const { topics, related } = reply;
  const members = topics.flatMap(t => t.members);
  check(unique(members), 'duplicate membership');
  check(members.every(id => available.includes(id)), 'outside or already claimed Conversation');
  if (arm === 'baseline') {
    check(topics.length === 1 && members.includes(available[0]) && !related.length, 'invalid lead selection');
  } else {
    check(members.length === available.length, 'missing membership');
  }
  const targets = [...data.gtd.projects, ...data.gtd.areas].map(t => t.id);
  const citations = [...data.originals, ...data.prior].map(m => m.id);
  for (const t of topics) {
    check(t.members.every(id => data.waiting[id].some(mid => t.evidence.includes(mid))), 'missing member evidence');
    check(t.evidence.every(id => citations.includes(id)), 'unknown evidence');
    check(!t.association || targets.includes(t.association), 'unknown GTD match');
    check(unique(t.outstanding), 'duplicate obligation');
  }
  const edges = related.map(({pair}) => {
    const ends = pair.map(id => topics.findIndex(t => t.members.includes(id)));
    check(!ends.includes(-1) && unique(ends), 'invalid relationship');
    return ends.sort().join('/');
  });
  check(unique(edges), 'duplicate relationship');
}

export function replay(arm, order, lines) {
  check(['baseline', 'discovery'].includes(arm) && ['forward', 'reverse'].includes(order), 'unknown arm or order');
  const data = snapshot(order);
  verifySource(data, order);
  let available = Object.keys(data.waiting);
  const topics = [];
  const related = [];
  let elapsedMs = 0;
  let activeMs = 0;
  for (const line of lines) {
    check(available.length, 'extra response');
    const parsed = call.safeParse(JSON.parse(line));
    check(parsed.success, 'invalid response format');
    const { elapsedMs: duration, reply } = parsed.data;
    check(reply.run === assignment(arm, data, available).run, 'changed assignment or version');
    validate(reply, data, available, arm);
    elapsedMs += duration;
    activeMs = activeMs === null || parsed.data.activeMs === undefined ? null : activeMs + parsed.data.activeMs;
    for (const t of reply.topics) {
      topics.push({ ...t, elapsedMs, activeMs, covered: t.members.flatMap(id => data.waiting[id]) });
      available = available.filter(id => !t.members.includes(id));
    }
    related.push(...reply.related);
  }
  verifySource(snapshot(order), order);
  if (available.length) return { next: assignment(arm, data, available).prompt };
  return { data, arm, order, calls: lines.length, elapsedMs, activeMs, topics, related };
}

export function responses(file) {
  return readFileSync(file, 'utf8').split('\n').filter(line => line.trim());
}

export function runCli(action) {
  try {
    action();
  } catch (error) {
    console.error('Inbox Zero 008 rejected input —', error instanceof Invalid ? error.message : 'unreadable file or invalid JSON');
    process.exitCode = 1;
  }
}
