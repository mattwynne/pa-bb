export const target = { kind: 'project', source: 'synthetic', id: 'project-lantern' };
export const title = '🚀 Onboard with Lantern Arts';
export const href = '/plugins/gtd/projects/' + Buffer.from(JSON.stringify([target.source, target.id])).toString('base64url');
export const brief = 'Dana confirmed the studio induction.\n\nProject: [' + title + '](' + href + ')';
export const step = 'Add the induction checklist to Onboard with Lantern Arts.';
export const inventory = { revision: 'legacy-catalog', complete: true, linksComplete: true,
  entries: [{ ...target, title }], correspondence: [] };

export function legacyTranscript(plan) {
  const scope = { kind: 'turn', turnId: 'turn-original' };
  let seq = 0;
  const event = (type, data, eventScope = scope) => ({ seq: ++seq, type, data, scope: eventScope });
  const receipt = (tool, args, result) => event('item/completed', { item: {
    type: 'toolCall', id: 'call-' + tool, server: 'bb', tool, arguments: args, result,
    status: 'completed',
  } });
  return [
    event('client/turn/requested', {
      source: 'spawn', initiator: 'user', senderThreadId: null, requestId: 'creq_legacy',
      input: [{ type: 'text', visibility: 'agent-only', text: 'You are preparing one Inbox Zero Plan.\nReview assignment (data): ' +
        JSON.stringify({ accountId: plan.accountId, conversationId: plan.conversationId, covered: plan.covered }) }],
    }, { kind: 'thread' }),
    event('turn/started', {}),
    event('turn/input/accepted', { clientRequestId: 'creq_legacy' }),
    receipt('inbox_review_select_group', { conversationIds: [], topic: { title: 'Studio induction', heading: 'Dana confirmed the induction',
      reason: 'Dana offered an induction date.', evidenceIds: plan.evidenceIds,
      screening: { handling: 'Review', routing: 'Screener', responsible: 'Owner', remaining: step } } }, JSON.stringify({ covered: plan.covered, discovery: { topics: [{ id: plan.topicId }] } })),
    receipt('gtd_resolve_detail_link', target, { content: [{ type: 'text', text: JSON.stringify({ title, href }) }] }),
    receipt('todo_write', { todos: [{ content: step, status: 'pending' }] }, 'Plan updated'),
    receipt('inbox_review_plan_ready', { brief: plan.brief }, JSON.stringify({ ready: true, available: true })),
    event('turn/completed', { status: 'completed' }),
  ];
}
