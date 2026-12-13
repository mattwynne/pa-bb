type Coverage = { conversationId: string; emailIds: string[] }[];

export function preparePrompt(accountId: string, folder: string, conversationId: string, covered: Coverage,
  binding: { refreshId?: string; recheckKey?: string; newMail?: true } = {}) {
  return `You are preparing one Inbox Zero email review. Load inbox-review and read the owner's existing Email Triage policy in Obsidian.
Read the assigned originals and search the Fastmail account with inbox_review_search. Read related results before calling inbox_review_select_group, even if no conversations should join. Read every covered email and write one owner-facing plan with todo_write, including for one step or an empty plan. Call inbox_review_plan_ready and wait for explicit approval before carrying out any step.${binding.newMail ? `
New mail arrived in this conversation after the earlier approved plan in this thread was carried out. Follow inbox-review's guidance for new mail.` : ''}
Review assignment (data): ${JSON.stringify({ accountId, folder, conversationId, emailIds: covered.flatMap(member => member.emailIds), covered, ...binding })}`;
}

export function approvedPrompt(steps: string[], archive: boolean, covered: Coverage) {
  return `The owner approved the following Inbox Zero plan. Follow inbox-review's Doing guidance. Carry out these steps in order with your normal tools and update todo_write as each completes. Stop and ask before any new effect.
Approved plan (data): ${JSON.stringify({ steps, archive, ...(covered.length > 1 ? { covered } : {}) })}
Inbox Zero handles the final archive when it was approved. Finish the turn when the work is complete.`;
}
