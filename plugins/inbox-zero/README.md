# Inbox Zero

## Review Fastmail

Install and enable **Checklist** in BB. In **Review**, open **Add mailbox** and choose an available mailbox from the connected Fastmail account. Each configured Mailbox keeps checking for new mail and preparing plans while you view another board or close BB. Your choice of board is saved independently of processing.

**Mailboxes** shows the number of emails on each board and a status bar on a common scale. Hover or focus a colored segment to see its count, or select the total to open all stage counts. Grouped conversations share a card, thread and approval. The board and status bars count the individual emails in the group.

- **Queued** and **Preparing** show discovered mail and preparation in progress. Inbox Zero adds sender, date and GTD references as they become available.
- **Ready to review** opens a plan over the board. Read the contextual advice and open **Read email** for verified message text and attachment names when available. Select a step or its pencil to edit it. Press Enter or move focus away to save, or press Escape to cancel. Use the remove icon to take out a step and **Undo remove** to restore the last removal. **Approve plan** accepts the displayed steps for the exact covered emails, including the final archive. **Review later** keeps the card in place. Use **Open thread** to discuss the plan or **Refresh context** to request fresh evidence.
- Opening a **Ready to review** card checks its email in Fastmail, and the next card in **Now** is checked in the background. If every email has already left the mailbox, the card moves to **Done** without running its steps or archiving anything. If an email changed in place, or its conversation has a new message that isn't your own reply or draft, Review prepares the plan again in the same thread. After an email has changed in place 3 times, the next change asks you to check the email and recheck preparation. New mail doesn't count towards this limit and always updates the plan. A card that changes while open stays open with the reason, and its plan can no longer be approved. If Fastmail can't be reached, the card says it couldn't be checked; Review checks again before archiving.
- **Applying** shows progress and highlights cases that need you. After the thread completes the approved work, Inbox Zero verifies source membership and checks for new mail before attempting the final archive. New mail can return a conversation to preparation in the same thread. Drafts, sent replies and forwards verified as your own can be handled by the existing freshness checks.
- **Done** shows reviewed conversations and emails handled by standing rules. **Archive** archives a completed BB conversation and clears its result from the board. **Remove from Done** clears an automatic result. Use **Recheck** when a preparation problem has been addressed and **Mark done** after you finish a flagged review yourself.

On upgrade, your earlier review and its approved work remain available with their original identifiers. Use **Add mailbox** on its exact Fastmail mailbox to enable ongoing discovery. Switching views never grants mail authority.

Agents use `inbox_review_mailboxes` to list configured Mailboxes, and `inbox_review_folders` to find mailboxes available to add. On the owner's request, use `inbox_review_start` to add a Mailbox or `inbox_review_select` to select an existing one. Read a specific board with `inbox_review_read` and its `sessionId`. Before discussing one Ready to review card, pass its `conversationId` too: Review checks it against Fastmail as when the owner opens it. Use `inbox_review_email` for a covered message; a changed email returns its reason instead of text, so read the board again rather than retrying. Pass the current archive fingerprint to `inbox_review_revise_plan` when the owner asks to edit or remove a step or undo the last removal. Approval requires the current fingerprint and explicit owner consent to the displayed steps and final archive. The board and agent tools share the saved plan and receipt.

The [scam email reference](skills/inbox-zero/references/recognizing-scam-email.md) covers common impersonation patterns, how to check them independently, and when Review proposes Trash or asks for verification.

### Review history

Use `inbox_review_history` without a session ID to discover sessions, and pass `nextBefore` as `before` for additional pages. With an exact `sessionId`, events are ordered and `nextAfter` continues the read. The history includes plan readiness, revisions, approval, changes after approval, progress, owner stops and archive outcomes. Older recorded row events remain readable. Use the email thread for details and treat missing historical events as gaps in coverage.

The [008 experiment](docs/iterations/008-discover-topics/spec.md) compared two ways to group synthetic mail for the owner to review. It called each group a Topic. In the [agreed language](../../docs/lexicon.md#inbox-zero), you review a Topic and approve a Plan for one decision. [Iteration 009](docs/iterations/009-topic-discovery/spec.md) will remember the Topic across Conversations, prepare Plans ahead in each configured Mailbox and [show one decision at a time](docs/iterations/009-topic-discovery/ux.md). If two Plans need the same email, only the last one will offer to archive it.

The [007 specification](docs/iterations/007-related-conversations/spec.md) defines grouped review. The [006 specification](docs/iterations/006-model-driven-plan/spec.md) describes the plan and approval workflow. The [005 specification](docs/iterations/005-one-review/spec.md) describes historical row-based sessions. After building Inbox Zero, run `node test/rendered-review.mjs` for the disposable BB review. Set `BB_REVIEW_APP_ROOT`, `BB_REVIEW_CHROME` and `BB_REVIEW_CHECKLIST_ROOT` to the stock BB app, Chrome and a built Checklist plugin, and make Playwright available to Node. Add `--current` to review only the checks that run when a card opens.

Review screens for clear matches to standing `archive` and `trash` rules. Clear apply-mode matches can run automatically in the exact configured mailbox. Preview matches remain available for review. Review verifies the exact JMAP account and message, saves a pending entry in the configured Obsidian decision log, then verifies and records the outcome. Independent cleanup runs require an apply-mode rule, explicit apply scope and verified MCP source evidence. They yield while Review owns the affected mail.

### Interactive email decisions

Manual triage decisions and approved Review plans are available through `inbox_zero_triage_read`. Filter by exact Fastmail email or conversation IDs and continue with `nextBefore`. Use `unresolved: true` to find decisions to reconcile, including messages that have left the reviewed folder. Review saves the approval with its exact plan, archive choice and covered messages before execution. It records Checklist progress and verified archive results as the board advances. The session history remains available through `inbox_review_history`.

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
