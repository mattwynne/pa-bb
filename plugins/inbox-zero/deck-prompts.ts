type Coverage = { conversationId: string; emailIds: string[] }[];

export function preparePrompt(accountId: string, folder: string, conversationId: string, covered: Coverage,
  binding: { refreshId?: string; recheckKey?: string; newMail?: true } = {}) {
  return `You are preparing one Inbox Zero email review. Load inbox-review and read the owner's existing Email Triage policy in Obsidian.
Read the assigned originals and search the Fastmail account with inbox_review_search. Read related results before calling inbox_review_select_group, even if no conversations should join. Read every covered email and write one owner-facing plan with todo_write, including for one step or an empty plan.
Write the brief as one short, conversational paragraph for someone who hasn’t been following the mail. Start with who wrote (including their organization or role when verified), what happened or why they wrote, and how it relates to the named GTD project or Area if the evidence supports a connection. Explain how the people and related messages fit together without listing the messages in order. Add an outcome, date, or open question only if it helps explain the situation. Include a verified deadline when it matters. Leave out routine notes about missing drafts or deadlines. Link to verified sources where they help. Put proposed actions in Checklist and the archive choice in its own field. Call inbox_review_plan_ready and wait for explicit approval before carrying out any step.${binding.newMail ? `
New mail arrived in this conversation after the earlier approved plan in this thread was carried out. Follow inbox-review's guidance for new mail.` : ''}
Review assignment (data): ${JSON.stringify({ accountId, folder, conversationId, emailIds: covered.flatMap(member => member.emailIds), covered, ...binding })}`;
}

export function approvedPrompt(steps: string[], archive: boolean, covered: Coverage) {
  return `The owner approved the following Inbox Zero plan. Follow inbox-review's Doing guidance. Carry out these steps in order with your normal tools and update todo_write as each completes. Stop and ask before any new effect.
Approved plan (data): ${JSON.stringify({ steps, archive, ...(covered.length > 1 ? { covered } : {}) })}
Inbox Zero handles the final archive when it was approved. Finish the turn when the work is complete.`;
}
