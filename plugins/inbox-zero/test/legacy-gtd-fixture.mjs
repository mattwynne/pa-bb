export const target = { kind: 'project', source: 'synthetic', id: 'project-lantern' };
export const title = '🚀 Onboard with Lantern Arts';
export const href = '/plugins/gtd/projects/' + Buffer.from(JSON.stringify([target.source, target.id])).toString('base64url');
export const brief = 'Dana confirmed the studio induction.\n\nProject: [' + title + '](' + href + ')';
export const step = 'Add the induction checklist to Onboard with Lantern Arts.';
export const inductionBrief = (booking, project) => '[The booking](' + booking + ') is ready.\n\n' +
  'The studio has confirmed. I’d use the organiser’s message for the reply on [Onboard with Lantern Arts](<' + project + '>).';
export const inlineBrief = inductionBrief('https://app.fastmail.com/mail/Archive/Tstudio.Mstudio', href);
export const inlineSteps = [
  'Update the existing induction action on Onboard with Lantern Arts so it refers to the booking.',
  'Save the booking conversation as Active correspondence on Onboard with Lantern Arts.',
];
export const inventory = { revision: 'legacy-catalog', complete: true, linksComplete: true,
  entries: [{ ...target, title }], correspondence: [] };

export function legacyTranscript(plan, { inline = false, steps = inline ? inlineSteps : [step] } = {}) {
  const scope = { kind: 'turn', turnId: 'turn-original' };
  let seq = 0;
  const event = (type, data, eventScope = scope) => ({ seq: ++seq, type, data, scope: eventScope });
  const receipt = (tool, args, result) => event('item/completed', { item: {
    type: 'toolCall', id: 'call-' + tool, server: 'bb', tool, arguments: args, result,
    status: 'completed',
  } });
  const resolve = () => receipt('gtd_resolve_detail_link', target, inline ? JSON.stringify({ title, href }) :
    { content: [{ type: 'text', text: JSON.stringify({ title, href }) }] });
  return [
    event('client/turn/requested', {
      source: 'spawn', initiator: 'user', senderThreadId: null, requestId: 'creq_legacy',
      input: [{ type: 'text', visibility: 'agent-only', text: 'You are preparing one Inbox Zero Plan.\nReview assignment (data): ' +
        JSON.stringify({ accountId: plan.accountId, conversationId: plan.conversationId, covered: plan.covered }) }],
    }, { kind: 'thread' }),
    event('turn/started', {}),
    event('turn/input/accepted', { clientRequestId: 'creq_legacy' }),
    ...(inline ? [resolve()] : []),
    receipt('inbox_review_select_group', { conversationIds: [], topic: { title: 'Studio induction',
      ...(inline ? { question: 'Is the induction confirmed?' } : { heading: 'Dana confirmed the induction' }),
      reason: 'Dana offered an induction date.', evidenceIds: plan.evidenceIds,
      screening: { handling: 'Review', routing: 'Screener', responsible: 'Owner', remaining: step } } }, JSON.stringify({ covered: plan.covered, discovery: { topics: [{ id: plan.topicId }] } })),
    ...(inline ? [] : [resolve()]),
    receipt('todo_write', { todos: steps.map(content => ({ content, status: 'pending' })) }, 'Plan updated'),
    receipt('inbox_review_plan_ready', { brief: plan.brief }, JSON.stringify({ ready: true, available: true })),
    event('turn/completed', { status: 'completed' }),
  ];
}
