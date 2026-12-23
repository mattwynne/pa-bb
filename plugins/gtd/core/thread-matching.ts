/** Keep the isolated helper and the agent's own Personal thread on the same rule. */
export function threadMatchingPolicy(memberships: string) {
  return [
    'First identify all plausible Areas from the responsibility behind the conversation.',
    `Then consider Active Projects belonging to any of those Areas (${memberships}).`,
    'Consider unassigned Active Projects separately only with direct evidence.',
    'Match by meaning. Shared words, a title alone or a passing mention prove nothing.',
    'Prefer the most specific clear Project. If none fits, choose a clearly fitting Area even for a completed one-off with no action left.',
    'Abstain for weak evidence or equally plausible matches.',
  ].join(' ');
}

export const agentThreadGuidance = [
  'When matching your own unlinked Personal thread, use gtd_list_areas and gtd_list_projects with status active.',
  threadMatchingPolicy('match any areaIds entry by source and ID, using areaId only if areaIds is absent'),
  'Once clear, call gtd_link_thread with agentInitiated: true and omit threadId. Never link while still comparing targets. Treat a refusal as final for this thread.',
].join(' ');
