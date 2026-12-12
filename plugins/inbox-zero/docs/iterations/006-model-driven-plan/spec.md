# Inbox Zero iteration 006 — Model-driven plan

Keep 005's plan-then-approve flow. Fixed rows make dependencies awkward, such as adding an action to a project created from the same email. Let the thread write an ordered plan in plain words.

## One review per mailbox

Keep mailbox choice, oldest-first queueing, standing-rule screening and guarded standing archive, and look-ahead preparation. Keep Up next, Preparing, Now, Applying, Done, Skip, Needs you, and the Mail flow and history charts. Open thread opens or restarts the email's own Personal thread under the review parent.

## Preparing and showing the plan

- The thread gathers evidence and writes the email's proposed actions with `todo_write`. Its checklist is reserved for the owner-facing plan, including one-step plans. The preparation prompt overrides Checklist's guidance to skip single-step work.
- The thread then calls `inbox_review_plan_ready` (working name) with a short brief headed by the decision and any verified deadline, an optional verbatim excerpt, and the archive default (on). Readiness separates an empty, approvable plan from work still preparing. Owner revisions in chat update the card live.
- Review uses `bb.sdk.plugins.callRpc` on the installed third-party `checklist` plugin. Read `checklist_get({threadId})` for `{todos, pinned}` and use keyed `checklist_progress` updates for the email thread. Validate the response. There are up to 50 items, each with `content` of 1–300 characters, status `pending`, `in_progress` or `completed`, and optional `activeForm` of 1–300 characters. If Checklist is unavailable or returns invalid data, show the plan as unavailable and disable approval.
- Checklist renders the plan in the thread's Checklist tab, composer banner and sidebar badge. The Now card shows the brief, optional quote, full plan and per-card archive toggle. Applying shows done/total and the current step.

## Approval, execution and archive

The owner uses **Approve** on the board or explicitly approves in the email thread, where the agent records consent with an approve tool. Both paths bind approval to the fingerprint of the exact displayed plan, including step order and the archive choice. A mismatch returns “the plan changed, look again”. Review stores the approved snapshot and sends it into the email thread. Every board action has a supported authorized agent path with the same rules. [UX standards](../../../../../docs/ux-standards.md)

The thread does the work in order with its normal GTD, Fastmail, calendar, Email Unsubscribe and Google Workspace tools, ticking steps as they finish. It may reword or split a step. When step contents or order change after approval, the Applying card shows a non-blocking “Plan changed since approval” notice with the approved and current steps. Execution continues and Review records the change in plan-level history. Status updates alone count as progress.

Use Needs you only when the owner must act or decide. The thread must stop, ask the owner and go idle before adding any new effect. Show Needs you for that stop, an idle thread with unfinished steps, or a tool approval or native card waiting on the owner, such as a website unsubscribe.

Once all steps are complete and the thread is idle, Inbox Zero archives the reviewed messages if archive was approved. It follows one rule, about the reviewed conversation only. If nothing new has arrived from anyone else since approval, it archives; the owner's own drafts, sent replies and forwards are exempt. If every reviewed email has already left the folder, the result is Done without an archive. If someone else has written, it archives nothing, raises no Needs you, and prepares the conversation again in the same thread once the approved steps have finished; the card says who wrote, and history records the reason. Similar mail in other conversations never holds an archive. Keep step counts and archive outcomes accurate, including empty plans, archive turned off, and a failed freshness check. Other writes lose Review's combined read-proof-write-read-back guarantee and rely on the individual tools' guards and the skill.

## Guidance for email threads

In 005, `deck.ts` selects `screener-triage` or `inbox-capture-triage` and the preparation prompt asks the thread to load it. Neither skill exists in the repo or installed BB skills. Bundle `plugins/inbox-zero/skills/inbox-review/SKILL.md` for email review threads. Reduce the preparation prompt to the role, plan-then-approve rule, tools and email identifiers. Load `inbox-review` and the owner's existing Email Triage policy notes in Obsidian. Owner preferences stay in the vault.

| Skill section | Guidance |
| --- | --- |
| Planning — Gather evidence | Check Sent versus Drafts, People records, open GTD actions and earlier projects before proposing work. Avoid duplicate replies and actions. |
| Planning — Replies | Pair a reply draft with a GTD action to finish and send it. Save the draft for the owner to send. |
| Planning — GTD steps | Link People notes in action titles. Use verified Areas or projects, exact existing contexts and evidenced due dates. |
| Planning — Screener and lists | Follow the Screener policy note. Route recurring newsletters to Feed and recurring admin to Paperwork. Leave one-offs unrouted. Offer unsubscribe only for a legitimate unwanted list. Preserve exclusions for wanted, ambiguous, suspicious, mixed-use, transactional, billing, account, legal and security mail. |
| Planning — Calendar | Follow `calendar-invite-rsvp` and answer from the invited account. For tickets, name the exact ticket email and who can see any proposed event link. |
| Planning — Contacts | Add an address to an existing contact only when the owner identifies the contact. |
| Doing — Step order | Create a new project before adding an action to it. |
| Doing — Safety | Read back each write. Never repeat an uncertain write. Stop and ask before any new effect. |

An example plan:

1. Create “Spring workshop venue” in the Events Area.
2. Add “Call [[People/Alex Example]] about the deposit, then finish and send the reply” to Spring workshop venue.
3. Save a reply draft to dana@example.com confirming 14 March, for the action in step 2.

## Cutover and history

Drain running work before deploying 006. Treat older saved sessions and cards as finished on load. Retire typed and custom rows, their at-most-once contracts, proposal UUIDs, evidence IDs, proof hashes, validator threads and Review's row executor. Remove `inbox_review_card`, `inbox_review_revise`, `inbox_review_refreshed_card`, row-ID `inbox_review_submit`, `inbox_review_report_follow_up`, `inbox_review_complete_follow_up`, and help and stand-in thread roles. Removing the now-unused Inbox Zero-only action RPCs from Fastmail, GTD, Email Unsubscribe and Google Workspace is separate work under those plugins' own claims.

Keep session discovery and paged reads in `inbox_review_history`. New events record plan readiness and revisions, approval, post-approval plan changes, progress, Needs you and archive outcomes at plan level. Keep legacy row history readable where recorded. Update `inbox-zero-retro` to compare proposed plans, owner corrections, approvals and outcomes. Use the email thread for detail and distinguish historical gaps from observed outcomes.

## Acceptance checks

- Node and Cucumber cover synthetic Checklist plans and live progress, empty readiness versus preparation, stale fingerprint refusal, chat approval, archive on/off and source freshness, Checklist unavailable or invalid, and cutover without replay. Verify that changed step contents or order show the notice and record a history event while execution continues, and that only owner-required stops raise Needs you. Cover a proposed new effect, idle unfinished steps, and tool approvals or native cards awaiting the owner. Retain queue, Skip and standing-rule coverage, and check board and tool parity.
- Review rendered desktop and narrow layouts in disposable stock BB with synthetic mail and Checklist data. Check first-run, empty and preparing states, Now and Applying, Checklist surfaces, the archive toggle, approval and recovery. Verify that the plan-change notice shows both versions and Applying progress continues, and that Needs you identifies the action or decision required. Check keyboard focus, accessible status and errors, and BB theme and action hierarchy.
