import type { ConversationUpdate } from './review-mail.ts';

type Coverage = { conversationId: string; emailIds: string[] }[];

export function preparePrompt(accountId: string, folder: string, conversationId: string, covered: Coverage,
  binding: { refreshId?: string; recheckKey?: string; newMail?: true; ownerReply?: ConversationUpdate['ownerReply'] } = {}) {
  return `You are preparing one Inbox Zero email review. Load inbox-review and read the owner's existing Email Triage policy in Obsidian.
Read the assigned originals and search the Fastmail account with inbox_review_search. Read related results before calling inbox_review_select_group, even if no conversations should join. Read every covered email and write one owner-facing plan with todo_write, including for one step or an empty plan.
Write a short, conversational brief about what changed and what matters now. Use “you” for a reply only when exact provider evidence verifies the owner sent it. A display name or matching From address alone is insufficient. Read the exact reply and lead with what it resolved or what remains. Say “just” only when its verified sent time is 0 to 15 minutes ago. Otherwise, describe the reply without implying recency. For incoming mail, identify the sender and their organization or role when verified. Give only the earlier context, GTD connection, and verified deadlines that help the owner decide. Link to verified sources where they help. Put only remaining proposed actions in Checklist. Inbox Zero adds the final archive step. Call inbox_review_plan_ready and wait for explicit approval before carrying out any step.${binding.newMail ? `
This conversation changed after the earlier approved plan in this thread was carried out. Follow inbox-review's guidance for new mail. If the assignment includes ownerReply, Fastmail verified that exact message as an owner-sent reply. Find and read it even if it is outside the review folder.` : ''}
Review assignment (data): ${JSON.stringify({ accountId, folder, conversationId, emailIds: covered.flatMap(member => member.emailIds), covered, ...binding })}`;
}

export const revisedPlanInstruction = 'The owner’s revised plan supersedes every earlier proposal and the prior Checklist. Replace Checklist with exactly these steps in this order before carrying out any action. Keep their text and order as you update statuses. Omit any removed or replaced actions. For an empty list, clear Checklist and finish the turn.';

export function approvedPrompt({ steps, archive, covered, revised }: {
  steps: string[]; archive: boolean; covered: Coverage; revised?: true;
}) {
  return `The owner approved the following Inbox Zero plan. Follow inbox-review's Doing guidance. Carry out these steps in order with your normal tools and update todo_write as each completes. Stop and ask before any new effect.${revised ? '\n' + revisedPlanInstruction : ''}
Approved plan (data): ${JSON.stringify({ steps, archive, ...(covered.length > 1 ? { covered } : {}) })}
Inbox Zero handles the final archive when it was approved. Finish the turn when the work is complete.`;
}
