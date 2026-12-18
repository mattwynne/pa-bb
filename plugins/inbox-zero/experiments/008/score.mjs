import { readFileSync } from 'node:fs';
import { Invalid } from './experiment.mjs';

const expected = JSON.parse(readFileSync(new URL('expected.json', import.meta.url), 'utf8'));
const key = members => [...members].sort().join('+');
const difference = (left, right) => left.filter(item => !right.includes(item));
const find = (topics, id) => topics.find(t => t.members.includes(id));
const pairs = topics => topics.flatMap(({members}) =>
  members.flatMap((id, i) => members.slice(i + 1).map(other => key([id, other]))));
const edge = (topics, pair) => pair.map(id => key(find(topics, id).members)).sort().join(' ↔ ');
const expectedPairs = pairs(expected.topics);
const expectedEdges = expected.related.map(pair => edge(expected.topics, pair));

export function score(result) {
  if (result.next) throw new Invalid('incomplete run');
  const { topics, related, arm, data } = result;
  const actualPairs = pairs(topics);
  const matches = new Map(expected.topics.map(t => [key(t.members), t]));
  const errors = {
    merges: difference(actualPairs, expectedPairs),
    splits: difference(expectedPairs, actualPairs),
    missed: [], extra: [], wrongTarget: [], unjustified: [], missedMatch: [],
    unmatchedTopics: [], overrides: [],
  };
  let firstUseful = null;
  for (const t of topics) {
    const name = key(t.members);
    const match = matches.get(name);
    if (!match) errors.unmatchedTopics.push(name);
    else {
      if (match.association !== t.association) {
        const mismatch = name + ' expected ' + (match.association ?? 'none') + ', got ' + (t.association ?? 'none');
        if (!match.association) errors.unjustified.push(mismatch);
        else if (!t.association) errors.missedMatch.push(mismatch);
        else errors.wrongTarget.push(mismatch);
      } else if (key(match.outstanding) === key(t.outstanding)) {
        firstUseful ??= t;
      }
    }
    for (const decision of data.prior.filter(d => t.members.includes(d.conversation))) {
      if ((decision.separate && t.members.length > 1) ||
          ('association' in decision && t.association !== decision.association)) errors.overrides.push(decision.id);
    }
  }

  // Match an obligation once within its matter, even when the grouping is wrong.
  const remaining = topics.flatMap(t => t.outstanding.map(work => ({ t, work })));
  for (const wanted of expected.topics) {
    for (const work of wanted.outstanding) {
      const index = remaining.findIndex(r => r.work === work && r.t.members.some(id => wanted.members.includes(id)));
      if (index < 0) errors.missed.push(key(wanted.members) + ' ' + work);
      else remaining.splice(index, 1);
    }
  }
  errors.extra = remaining.map(({t, work}) => key(t.members) + ' ' + work);

  const edges = related.map(({pair}) => edge(topics, pair));
  const relationships = arm === 'baseline' ? null : {
    useful: edges.filter(e => expectedEdges.includes(e)),
    missed: difference(expectedEdges, edges),
    extra: difference(edges, expectedEdges),
  };
  return { errors, relationships, firstUseful, groups: topics.map(t => key(t.members)).sort() };
}
