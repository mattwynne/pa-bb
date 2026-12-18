import { join } from 'node:path';
import { replay, responses, runCli } from './experiment.mjs';
import { score } from './score.mjs';

const labels = {
  merges: 'Incorrect merges (pairs)', splits: 'Unnecessary splits (pairs)',
  missed: 'Missed obligations', extra: 'Extra obligations',
  wrongTarget: 'Wrong target', unjustified: 'Unjustified Association',
  missedMatch: 'Missed clear match', unmatchedTopics: 'Unscored Associations (group differs)',
  overrides: 'Owner corrections disregarded',
};
const orders = ['forward', 'reverse'];
const arms = ['baseline', 'discovery'];
const list = items => items.length ? items.join(', ') : '—';
const safe = value => value.replace(/\s+/g, ' ').replace(/[\\`*_{}[\]<>|#]/g, '\\$&');

function describe(result) {
  const { topics, related, arm, order, calls, elapsedMs, activeMs, data } = result;
  const { errors, relationships, firstUseful, groups } = score(result);
  const summary = [
    calls, firstUseful?.elapsedMs ?? '—', firstUseful?.activeMs ?? '—', elapsedMs, activeMs ?? '—',
    ...Object.keys(labels).map(k => errors[k].length),
    ...['useful', 'missed', 'extra'].map(k => relationships ? relationships[k].length : 'N/A'),
  ];
  const details = ['## ' + arm + ' / ' + order, ''];
  for (const [k, items] of Object.entries(errors)) {
    if (items.length) details.push('- ' + labels[k] + ' — ' + list(items));
  }
  if (relationships) {
    details.push('- Expected pairs found — ' + list(relationships.useful),
      '- Missing pairs — ' + list(relationships.missed), '- Other pairs — ' + list(relationships.extra));
  }
  for (const {pair, reason} of related) details.push('- ' + pair.join(' ↔ ') + ' — ' + safe(reason));
  for (const topic of topics) {
    const { title, members, covered, reason, association, basis, evidence, outstanding } = topic;
    details.push('', '### ' + safe(title), '', safe(reason), '',
      '- Association — ' + (association ?? 'none') + '. ' + safe(basis),
      '- Outstanding — ' + list(outstanding), '- Evidence — ' + list(evidence));
    for (const id of covered) {
      const m = data.originals.find(row => row.id === id);
      details.push('- Covered — ' + m.conversation + ' / ' + id + ' · ' + m.subject);
    }
    if (members.length > 1) details.push('- One decision for ' + members.join(' and '));
  }
  return { arm, order, summary, details, groups, data };
}

runCli(() => {
  const dir = process.argv[2];
  const results = arms.flatMap(arm => orders.map(order => {
    const name = arm + '-' + order;
    try {
      const result = replay(arm, order, responses(join(dir, name + '.jsonl')));
      return describe(result);
    } catch (error) {
      console.error('Cannot score ' + name);
      throw error;
    }
  }));
  const metrics = ['Agent calls', 'First useful result, wall (ms)', 'First useful result, active (ms)',
    'Total wall (ms)', 'Total active (ms)', ...Object.values(labels),
    'Useful relationships', 'Missed relationships', 'Extra relationships'];
  const row = cells => '| ' + cells.join(' | ') + ' |';
  const { originals, pipeline, gtd } = results[0].data;
  const report = [
    '# Synthetic Inbox Zero comparison', '',
    'All four runs cover every waiting Conversation exactly once. Only Inbox originals appear under Covered.',
    'The first useful result is the first response with an exact grouping, target and outstanding work for at least one Topic.',
    'Times sum recorded agent calls through that response. Wall time includes queueing and provisioning. Active time uses reported turn durations when available. Neither includes Plan preparation.', '',
    row(['Measure', ...results.map(r => r.arm + ' ' + r.order)]),
    row(['---', ...results.map(() => '---:')]),
    ...metrics.map((m, i) => row([m, ...results.map(r => r.summary[i])])), '',
  ];
  for (const arm of arms) {
    const [a, b] = results.filter(r => r.arm === arm);
    report.push('- ' + arm + ' grouping ' + (a.groups.join() === b.groups.join() ? 'stable' : 'changed') + ' on reversal.');
  }
  report.push('', '## Existing GTD targets', '');
  for (const item of [...gtd.projects, ...gtd.areas]) {
    report.push('- ' + item.id + ' · ' + item.name + ' — ' + (item.savedCorrespondence ?? item.responsibility));
  }
  report.push('', '## Evidence outside coverage', '');
  for (const m of originals.filter(m => m.mailbox !== pipeline.mailbox)) {
    report.push('- ' + m.mailbox + ' · ' + m.conversation + ' / ' + m.id + ' · ' + m.subject + ' — ' + m.body);
  }
  for (const r of results) report.push('', ...r.details);
  console.log(report.join('\n'));
});
