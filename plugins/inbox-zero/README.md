# Inbox Zero

## Review Fastmail

Install and enable **Checklist** in BB. In **Review**, open **Add mailbox** and choose an available mailbox from the connected Fastmail account. Each configured Mailbox keeps checking for new mail and preparing plans while you view another Mailbox or close BB. Your selected Mailbox is saved independently of processing.

**Mailboxes** shows the number of emails remaining and a status bar on a common scale. Hover or focus a segment for its count, or select the total to see all stage counts. A Mailbox counts each email once even when separate Plans cover it. The trend inside each Mailbox shows timestamped provider observations. Expand the observed count for observation times and **Mail flow**. The sampled count can lag approvals.

- **Topics** shows Plans ready to review in the selected Mailbox. **Review next** starts a pass and counts each accepted Approval once. Open **Why?** for the reasoning, evidence and Topic corrections. **Read emails** opens the originals grouped by Conversation. Inbox Zero checks up to five messages for previews and checks each message again when opened. Use J and K to navigate and the Topic name to return directly to the Plan. On the Plan, the Topic link opens the enduring Topic and **Thread** opens its BB conversation.
- **Later** keeps a Plan aside until you resume it. If another Plan needs a shared email, Inbox Zero holds that email. The last Plan can offer the exact archive scope after the other work settles.
- **Activity** shows Needs you and current work. Use **Recheck** after addressing a preparation problem. **Verify archive** reads back an uncertain request. **Mark done** records work you handled yourself. Failures, uncertain effects and anything else that needs you stay in **Needs you**.
- **Done** lists finished Plans and standing-rule results, newest first, with each outcome, when it finished and links to the emails and BB Thread. Search by Topic title, Plan heading, sender or subject. A Plan is Done once its effects, including any final archive, are verified; Approval alone never finishes it. Done Plans leave Topics and Activity without a click. Inbox Zero archives a Done Plan's BB Thread once BB reports it exactly idle, with no queued work, pending interaction or dependent Thread, and no other outstanding Plan uses it. If BB can't confirm the archive, the Thread stays visible and Inbox Zero does not try again. **Reopen** unarchives the BB Thread and opens it so you can discuss the Plan or start a new Plan on the same Topic. Inbox Zero then stops archiving that Thread. Reopening never repeats or approves earlier effects.

A Topic keeps its title across Plans. Each Plan opens with a short headline about what matters now. For “Spring workshop venue” you might see “Lantern Hall moved the workshop closing time to 8 pm”. Advice can lead too. A question like “Which of the two dates works for you?” belongs when there’s a real choice. On a long Plan, **Back to heading** returns from the Checklist to that headline.

Preparing agents pass `title` for the Topic and `heading` for the Plan to `inbox_review_select_group`, including for each independent Plan. Older workers can still supply `question` instead. Existing Plans and coaching examples keep their original wording. Mailbox rows expose `heading` and retain `question` as a compatibility alias.

Configured Mailboxes keep their selection, Topics, Plans and Approval receipts across upgrade. The upgrade that added Done moved finished Outcomes into Done, with their receipts, results and history, and keeps results you had already removed out of Done. Their BB Threads are archived under the same idle rules. A result whose finish time history does not record shows as finished before Done was added. Earlier one-off reviews are retired to review history. Historical BB threads and Checklists remain available from their original thread. Older unapproved proposals are withdrawn, with saved owner edits retained in history. Eligible email can receive a new Plan in a configured Mailbox. An earlier blocked preparation remains in **Activity** for **Recheck**. If an old Approval or effect still needs reconciliation, the upgrade pauses before changing review state.

Agents use `inbox_review_mailboxes` to list configured Mailboxes, and `inbox_review_folders` to find mailboxes available to add. On the owner's request, use `inbox_review_start` to add a Mailbox or `inbox_review_select` to select an existing one. Read a specific Mailbox with `inbox_review_read` and its `sessionId`. Before discussing one ready Plan, pass its Plan row key as `conversationId` too. Inbox Zero checks it against Fastmail as when the owner opens it. Use `inbox_review_email` for a covered message; a changed email returns its reason instead of text, so read the Mailbox again rather than retrying. Pass the current archive fingerprint to `inbox_review_revise_plan` when the owner asks to edit or remove a step or undo the last removal. Approval requires the current fingerprint and explicit owner consent to the displayed steps and archive scope. Use the displayed `card.archive` value. The Topics view and agent tools share the saved Plan and receipt. Use `inbox_review_next` to start reviewing and track progress and `inbox_review_later` or `inbox_review_resume` on the owner's request. `inbox_review_associations`, `inbox_review_change_association` and `inbox_review_correct_topics` use the same GTD checks and versioned corrections as the Topics view. `inbox_review_done` lists and searches Done with paging, including each BB Thread's archive state; continue with `nextBefore`. Only at the owner's request, `inbox_review_reopen` reopens one exact Done entry by its `id`. In Inbox Zero, "archive" refers only to email and to BB's own Thread archiving.

The [scam email reference](skills/inbox-zero/references/recognizing-scam-email.md) covers common impersonation patterns, how to check them independently, and when Inbox Zero proposes Trash or asks for verification.

### Review history

Use `inbox_review_history` without a session ID to discover sessions, and pass `nextBefore` as `before` for additional pages. With an exact `sessionId`, events are ordered and `nextAfter` continues the read. The history includes plan readiness, revisions, approval, changes after approval, progress, owner stops and archive outcomes. Older recorded row events remain readable. Use the email thread for details and treat missing historical events as gaps in coverage.

The [008 experiment](docs/iterations/008-discover-topics/spec.md) compared two ways to group synthetic mail for the owner to review. It called each group a Topic. In the [agreed language](../../docs/lexicon.md#inbox-zero), you review a Topic and approve a Plan. [Iteration 009](docs/iterations/009-topic-discovery/spec.md) remembers the Topic across Conversations, prepares Plans ahead in each configured Mailbox and [shows one Plan at a time](docs/iterations/009-topic-discovery/ux.md). If two Plans need the same email, only the last one offers to archive it.

The [007 specification](docs/iterations/007-related-conversations/spec.md) defines grouped review. The [006 specification](docs/iterations/006-model-driven-plan/spec.md) describes the plan and approval workflow. The [005 specification](docs/iterations/005-one-review/spec.md) describes historical row-based sessions. After building Inbox Zero, run `node test/rendered-review.mjs` for the disposable BB review. Set `BB_REVIEW_APP_ROOT`, `BB_REVIEW_CHROME` and `BB_REVIEW_CHECKLIST_ROOT` to the stock BB app, Chrome and a built Checklist plugin, and make Playwright available to Node. The default run exercises Topics with fictional mail and writes screenshots at 1280, 751, 390 and 320 px for an eleven-step Plan. Use `--pair` for two steps with touch input and first-view checks. Use `--current` for source freshness and recovery, `--updates` for a reply after Approval, and `--thread-return` for return from the BB thread.

Inbox Zero screens for clear matches to standing `archive` and `trash` rules. Clear apply-mode matches can run automatically in the exact configured mailbox. Preview matches remain available for review. Inbox Zero verifies the exact JMAP account and message, saves a pending entry in the configured Obsidian decision log, then verifies and records the outcome. Independent cleanup runs require an apply-mode rule, explicit apply scope and verified MCP source evidence. They yield while a configured Mailbox owns the affected mail.

### Interactive email decisions

Manual triage decisions and approved Plans are available through `inbox_zero_triage_read`. Filter by exact Fastmail email or conversation IDs and continue with `nextBefore`. Use `unresolved: true` to find decisions to reconcile, including messages that have left the reviewed folder. Inbox Zero saves the approval with its exact plan, archive choice and covered messages before execution. It records Checklist progress and verified archive results as the Plan advances. The session history remains available through `inbox_review_history`.

In manual triage, continue reading the Obsidian policy and rule notes. Use `inbox_zero_triage_record` with `action: "begin"`, a fresh operation UUID, the exact email ID and folder, the conversation ID when known, and the authorized decision and its basis. Include every approved effect or the standing rule and match evidence. Use a concise record without full email bodies, ticket codes or unsubscribe URLs. Start effects after a `recorded` receipt. For an `existing` or `unresolved` receipt, or an uncertain save, read the operation with `action: "get"` and inspect original provider receipts before resuming. Record read-back evidence with `action: "outcome"`, the same UUID, and the current revision. Preserve partial and uncertain effects for reconciliation. Link a changed decision with `supersedes` after settling the original operation.

Read the historical snapshot from SQLite with `inbox_zero_triage_read` using `action: "legacy"` and each `nextOffset`. The saved metadata identifies each source and its UTF-16 offsets. Filtered reads and startup screening include excerpts mentioning the exact email or conversation.

For a historical pending operation with a recorded UUID, use `action: "recover_legacy"` to record reconciliation under that UUID after verifying the saved entry and email. Use provider receipts to establish the outcome before recording it. Standing cleanup continues to use the dated Obsidian journal.

The BB user skill `email-triage` is maintained separately. When deploying this change, find its editable ID with `bb skill list --json` and get its revision with `bb skill show <id> --json`. Update the skill's startup, prior-decision checks, pending save, outcome recording, and rule-learning references to use the tools above. Preserve the existing policy and approval steps. Save the reviewed skill through `bb skill update <id> --file <file> --revision <revision>` and verify it in a fresh session.

## Mail flow

**Mail flow** shows estimated arrivals, completion throughput across system Archive and Trash, and Archive cycle time above the stacked folder history. Select a preset or choose **Custom** to apply inclusive Vancouver dates. Use the same start and end date for one calendar day. Toggle the folders in the stack, and click or tap a point to pin its counts. Drag across the chart to zoom. From the keyboard, use the arrow keys to inspect observations, Shift with an arrow to select, and Enter to zoom. The toolbar shows the exact start and exclusive end in Vancouver time. The range is in the BB route for sharing and Back/Forward. Opening Mail flow without a range restores the last selection in that browser.

Each legend count follows the latest, hovered, or pinned observation. Its change uses the most recent reading for that folder at or before the corresponding time in the preceding equal-length period. Hover or focus a legend entry to see the prior reading’s exact timestamp and count. **All** has no comparison period. Run `node test/rendered-review.mjs --history` to check Mail flow with synthetic observations in disposable BB.

- **Estimated arrivals/day** uses distinct messages still in the Fastmail account, counted by their provider receipt time. Current Sent and Drafts members and messages marked as drafts are excluded. Deleted messages can be missing, and imported or moved sent messages can be included.
- **Completed per day** is a lower bound over covered Vancouver days. BB polls the union of system Archive and Trash every 15 minutes, counts a message on its first observed entry and remembers it across later moves. A verified save date takes precedence over poll timing. A poll-bounded entry counts in a selected range when the whole observation window fits.
- **Historical completions** use the earliest verified save among surviving Archive and Trash copies before live collection. A single message contributes once across both folders and across cutover. Purged or moved mail can leave gaps, and the first surviving save may be later than the original completion.
- **Mean cycle time** uses verified IMAP save dates when available and the interval between Archive membership checks for other pairs. Save-dated pairs are included by save time within the selected range, even inside a poll window. Poll-bounded pairs follow the Archive observation windows. The card shows how many pairs use each source, including pairs reconstructed from surviving Archive mail, and displays a single mean when all pairs have verified save dates. [Enable optional Archive timing in Fastmail Configuration](../fastmail/docs/setup.md#optional-archive-timing-for-inbox-zero)

Inspect a completion backfill with `bb inbox-zero backfill-completions <from-ms> <to-ms>`. Specify the inclusive start and exclusive end in UTC epoch milliseconds. BB limits the range to the live cutover and verifies both folders with the configured Fastmail JMAP and IMAP access. Add `--apply` to start an authorized read and local save, then check `bb inbox-zero completion-backfill-status`. Repeating a verified range returns its saved evidence. Older Archive totals and cycle pairs remain available through the existing Mail flow read tool.

### Backfill Archive cycle time

Use the configured JMAP and Archive IMAP connection. Find the exact account source with `bb plugin rpc call inbox-zero historySources --json`. Create a local JSON input file with that `source` and integer `from` and `to` Unix timestamps in milliseconds. The half-open window must be in the past and at most seven days. Call `bb plugin rpc call inbox-zero flowBackfillCycles --input-file <input.json> --json` to see the eligible range, existing pairs, and the live coverage and gap after the cutoff.

Set `"apply": true` in the same input when authorized to run the read and save cycle pairs. BB only scans the part before the first verified live window or the current baseline when no window exists. A successful scan replaces the reconstructed pairs in that interval in one transaction. An empty scan confirms zero usable pairs, and a failed scan preserves the previous result. Repeat the preview to see the last completed scan. Archive throughput and historical folder samples still use their existing sources. [How Fastmail dates are verified](../fastmail/docs/archive-entry-dates.md#historical-cycle-reconstruction)

Daily rates divide the counted messages by the Vancouver calendar days each measurement covers, including fractions of partially observed days. The chart and cards use the same selection. The chart shows saved folder populations and calibrated historical Archive estimates where available. The cards show how much of the selection each metric covers.

Agents can list account timelines and read the original count observations with `inbox_zero_folder_history`. When a page is truncated, continue from its last timestamp plus one millisecond. The legacy `imported` source remains directly readable. The existing Archive copy counts, calibrated estimates and import tools remain available. Read the same summary metrics with `inbox_zero_mail_flow`, using a timeline's source and exact half-open Unix millisecond range.

### Backfill Trash folder balances

Run `bb inbox-zero backfill-trash-balance <from-ms>` to see the saved observation cadence from an inclusive Unix millisecond timestamp through the first measured system Trash snapshot. Add `--apply` to run an authorized Fastmail metadata scan and save the local aggregate, then read `bb inbox-zero trash-backfill-status`. Repeating a saved range returns its verified evidence.

Fastmail verifies the Trash role and account in JMAP and IMAP, checks scan completeness, and counts each surviving message once using its earliest trustworthy Trash save. The dashed band and `trashReconstruction` in the agent history show a lower bound. The chart leaves dates without verified saves blank and gives direct readings precedence. The result can omit purged, restored or moved mail. Trash balances are independent of the completion and cycle-time metrics.

## Configure a run

Under **BB Settings → Inbox Zero → Configuration**, choose an **Obsidian vault** and enter the **Rules folder** and **Decision log folder**. Enter folder paths relative to the named vault. For example, use `Rules` for a folder directly inside the vault. Inbox Zero upgrades existing settings automatically when all saved destinations identify the same vault. If it cannot identify one vault, the existing destinations stay in use. The settings tool returns the connection ID and connection-relative folders for Obsidian tools. Agents can list vaults through `inbox_zero_list_vaults` and read or update settings through `inbox_zero_settings`.

Start Inbox Zero by asking an agent to run its skill or by saving an agent automation prompt. Choose one or more exact Fastmail mailbox paths. Use preview first to review matches in the decision log. Apply requires both the run and the individual rule to be in apply mode.

```text
Run the Inbox Zero skill.
Mode: preview
Fastmail mailboxes:
- <exact mailbox path or Inbox system role>
- <optional additional exact mailbox path>
Lookback: 24 hours
Message cap: 100
```

You can provide explicit Obsidian settings for a single run. When overriding the saved vault, also supply both folder paths within that vault.

Set the lookback longer than the cadence to cover normal scheduling delays. For example, a six-hour cadence and a 24-hour lookback allow repeated scans while the dated log prevents replaying prior decisions. Runs report incomplete scans when the message cap is reached. A gap longer than the lookback requires an explicit catch-up run with a larger window.

Preview and apply decisions go into `YYYY-MM-DD Inbox Zero.md` in the configured log folder, using the message's UTC receipt date. Entries record the rule, match evidence, proposed action or verified outcome, and any blocker. An `archive` rule removes the matched mailbox memberships. If none would remain, it files the message in system Archive, including when Screener is its only mailbox. A `trash` rule moves the exact message to recoverable system Trash as its only mailbox. Inbox Zero never permanently deletes mail. Other actions are logged as proposals.

## Rule notes

Put one Markdown note per rule directly in the rules folder. Use `inbox-zero-rule: true`, a unique `rule-id`, `mode: preview`, and an `action` in Properties. Optional property filters restrict the exact mailbox, sender, recipient, or attachment extension. Write the judgment criteria under **When it matches** and the steps and success checks under **What to do**. See the bundled skill for the full property contract.

Use `applyDistinctArchive` to attach the verified distinct-email aggregate to its original cutoffs. The import checks the bound account and every original timestamp and copy count. Mail flow uses those stored aggregates for historical Archive coverage.

## Mailbox coaching

Ask BB to enable Inbox Zero coaching for a named Mailbox. BB uses its existing parent conversation. Coaching starts disabled for every Mailbox. A mailbox must have an existing parent, a connected Obsidian vault and a configured Rules folder. Ask BB to check coaching now or pause it from ordinary chat. In the Mailbox parent, ask to see or revisit an improvement to return to its proposal.

Coaching samples up to 14 days of recent owner guidance and recorded Plan and Topic corrections. It reads a bounded set of child threads and recent history, so older or high-volume work can fall outside the sample. Ordinary Approvals are outcomes, and private mail and agent or plugin messages cannot supply coaching consent. The parent checks quietly after work settles, and can finish without replying.

When coaching is enabled, check **Learn to treat similar emails like this in future** above the Plan’s approval buttons, then approve. The checkbox starts clear for each decision. Inbox Zero saves a private example only after it verifies the approved treatment, including the archive scope and shared-email holds. The example remains available when Done archives the BB Thread. The Mailbox parent sees up to five recent examples. During preparation, Inbox Zero looks across older examples in the same Mailbox and returns up to five candidates based on sender, subject and decision context. Planning agents verify what matches and present a new Plan for approval. Existing policy and standing-rule authorization still apply.

For chat approval, pass `learn: true` to `inbox_review_approve` only when the owner requests learning for that exact displayed Plan. Read `session.learningAvailable` and reuse the same approval UUID and learning choice after an uncertain response. Run `node test/rendered-review.mjs --learn` with the disposable BB setup above to exercise the control and later use with synthetic sign-in emails.

The shared notes live in the Improvements folder alongside Rules when that folder is present at setup. If it is absent from a complete listing, Inbox Zero uses distinctive `Improvement - …` names in the parent of Rules and remembers that location. Changing the configured vault or Rules location pauses the old work until the Mailbox is configured again. The existing notes stay at their original addresses.

The question in the Mailbox parent shows the exact synthetic brief that would go to Toolsmith. Choose Discuss to keep talking, or use the exact approval or decline command displayed in chat. Closing or letting the question expire keeps the improvement pending. Ask to revisit it after expiry for a fresh reference. Ask to revise a pending proposal to record revised wording and retire its old reference. A note conflict or change prevents dispatch until the proposal is reviewed again. If a note save or worker start cannot be confirmed, coaching asks the existing services for evidence and keeps its checkpoint.

An approved proposal can start one visible Sol worker using the PA project selected in Toolsmith. The brief uses fictional cases and generic behaviour. The observation, source links, hypotheses and comparison notes stay in Obsidian. Coaching records delivery when Toolsmith reports completed work. New comparable Plans can then support an evaluation, even when they require no further owner correction.
