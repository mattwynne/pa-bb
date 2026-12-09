# Inbox Zero

## Review Fastmail

Open **Review** and choose a **Mailbox**. Screener is selected by default, or Inbox when there is no Screener. There is only one review. It queues conversations oldest first. Choosing a different mailbox ends the current review after any change in progress finishes, then starts the new one. When the mailbox is clear, Review says so and checks for new mail the next time you open it.

Review verifies each conversation's starting messages and screens them against the configured Obsidian rules. The board follows mailbox order and prepares the current slot and up to two ahead.

- **Up next** lists queued conversations. **Preparing** shows screening, checklist preparation, blocked preparations and ready cards awaiting their turn.
- **Now** picks the first ready conversation in queue order and keeps it open while earlier conversations finish preparing. It offers **Apply**, **Skip**, **Refresh context** and the email's chat. **Skip** moves the card to the end of the queue.
- **Applying** shows approved checklist work, active follow-ups and any issues that remain from that work.
- **Done** keeps finished rows and their outcomes. **Archive** confirms the associated BB chat archive before removing the row from the board.

**Needs you** flags a conversation in its current tab. Each tab shows its conversation count and a separate count when any of those conversations need attention.

Every flagged conversation shows its reason, its next step and one thread control:

- **Open thread** opens the thread that can resolve it. That is the conversation's own thread or, when an earlier review holds the archive for a pending follow-up, that review's original thread. Review reopens the thread first if it was archived.
- **Start thread** appears when no thread exists, for example when preparation stopped before one was created. Review starts a thread in the review's project and opens it. The thread is briefed with the session, the conversation, the reason, the next step and the current keys. It can read the board and session history, recheck preparation, and mark the entry done when you ask. Choosing the control again opens the same thread. If BB does not confirm the new thread, Review looks for it before it starts another.

A started thread has no extra authority over mail. Archiving, sending and **Mark done** still need your request in that thread. Review accepts its follow-up reports and confirmations only for the conversation it stands in for: an entry whose own thread can no longer be found, or the earlier review whose original thread is gone. The brief says when it stands in for a missing thread.

When preparation stops, the card shows what happened and links to the original in Fastmail when Review has verified it. Choose **Recheck** to try preparation again. Approve the resulting checklist in Now. Choose **Mark done** after handling the email yourself.

Progress counts standing-rule archives and conversations that moved out of the mailbox. Review archives the BB chat for a moved conversation when it can verify the archive. Preparation agents quote the relevant lines and link the original. Standing-rule checks read every text part, including HTML-only mail and messages split around inline images. If a body still can't be read, the email goes to review and the log names the reason.

Each conversation has its own Personal thread with the normal BB provider and tools. The threads are grouped under an **Inbox Zero Review** thread in the sidebar. Archiving that thread or an email's thread does not stop the review: Review reopens a thread when it needs it again.

Each card can include these typed rows:

- **GTD**: create a project, add an action (Area or project, context, due date), save a reply draft that marks the action In progress, or link the conversation to a project's correspondence.
- **Fastmail Contacts**: add the sender, or route the sender to the Paperwork or Feed contact group.
- **Unsubscribe** from this exact email's list with Email Unsubscribe. A list that only offers a website ends as *Needs you: finish on the website*; the email is still archived.
- **Calendar**: add an event, or move an existing event to a new time, in Fastmail or a connected Google Calendar. The row shows the old and new times.
- **Invitation**: accept, decline or answer tentatively from the account that was actually invited, including a Gmail invitation read in Fastmail.

Rows are verified against the provider during preparation. The card explains unavailable choices and the Apply button states the effect, for example **Apply 2 items and archive**. After approval, Now can show the next ready card while Review checks the original email, folder membership and related mail. Changes to the evidence can return a card to preparation. Review submits approved steps in order and archives the reviewed messages when the checklist allows it. When delivery to GTD is interrupted, Review can resend the same command ID safely.

**Save reply draft with Cc** shows the exact From, To, and Cc before approval. Select the accompanying GTD action to finish and send the reply. Review stays in Applying while it delivers the commands or Fastmail verifies the unsent draft. After the required GTD handoff and archive, Done shows **Open draft in Fastmail**. If Fastmail may have saved the draft before an interruption, it checks Drafts for the original save before any further creation attempt.

Custom rows start unchecked and each has its own approval. A separate validator reads the exact email evidence and checks the target, supported operation, and displayed effect before a row can be selected. Revising the card requires fresh validation and approval. For project creation, action creation and post-draft action updates, GTD owns the change after acceptance. Review waits for GTD to report the command applied before archiving unless the approved row explicitly allows archive at acceptance. A required command that needs attention keeps the archive on hold. Project correspondence keeps its exact-link read-back.

A selected judgment-based follow-up runs in the email's BB thread. The agent records its exact outcome and summary with `inbox_review_report_follow_up`. An ordinary reply draft awaiting review or sending, an uncertain effect that needs a decision, or a follow-up that ended without an outcome carries the **Needs you** flag in **Applying**. The row shows what happened and what to do next. **Mark done** moves manually handled work to Done and preserves the original outcomes. To confirm an outstanding follow-up after handling it, use the email's BB chat. The agent can record that explicit confirmation with `inbox_review_complete_follow_up`.

When a selected row requires completion before archiving, Review holds the mailbox archive. It rechecks evidence and any action dependency before releasing that archive in the same review. If the session ended or the original changed, check the original and resolve the archive manually.

Open **Ask or change something** below the card to ask questions or request changes in the email's thread. The agent updates the card, and you approve it with the checklist.

Preparation checks for relevant Sent mail, existing drafts, People records, GTD projects and actions, and linked reference material. Use **Refresh context** after sending a reply, saving a draft or updating an action outside Review. The same conversation gathers current evidence using the previous checklist and your corrections. Apply is available on the updated checklist once refresh finishes. If refresh fails, the previous checklist stays visible while you retry or skip.

In the BB plugin log, filter by `stage=review_cleanup_…`, `stage=prepare_…` or `stage=checklist_…` to see the failed check, its reason and outcome. The session ID and opaque message value correlate entries for the same message within one plugin run.

Agents read the board with `inbox_review_read`. It provides the current card, each conversation's lane, active work and any owner handoff. Each flagged conversation's `attention.thread` names the thread that can resolve it and its role (`review`, `earlier_review` or `help`), or says that one can be started. `inbox_review_open_thread` reopens or starts that thread, as the board control does, so an agent can give the owner the link as `@thread:<id>`. At the owner's request, agents can choose a mailbox, apply, skip, refresh, mark done or archive using the matching Review tools. Use the exact session, conversation and revision or result key from the read.

### Manual session history

The installed `inbox-zero-retro` skill can discover `inbox_review_history` through connected Inbox Zero tools. Call it without a session ID to list recorded sessions and their parent threads, newest first. Pass `nextBefore` as `before` for the next list page. Pass the exact `sessionId` to read events in order, and pass `nextAfter` as `after` while it is present. Use the conversation, email and BB thread references to inspect an individual case when permission and context allow.

Events describe saved proposals, revisions, validation, selection, outcomes and follow-up by row identity and operation category. An unselected row was left unchecked. Session history includes follow-up summaries and next steps. It excludes original message and draft bodies, attachment contents, credentials and free-text proposal details. Coverage begins when this feature observes a session. For earlier activity, use the retrospective skill's thread-based fallback. Retrospectives run on request.

See the [iteration 005 spec](docs/iterations/005-one-review/spec.md) for the approval and recovery behavior. After building Inbox Zero, `node test/rendered-review.mjs` exercises synthetic data in disposable BB. Make Playwright available to Node and set `BB_REVIEW_APP_ROOT` and `BB_REVIEW_CHROME` to the installed BB app and Chrome executable.

Review applies standing rules under the interactive policy, so a rule in either preview or apply mode can qualify for archive. Review verifies the exact selected JMAP account and mailbox, saves a pending entry in the configured Obsidian decision log, and checks the provider outcome. Independent cleanup runs still require their explicit apply scope and verified MCP source evidence. They yield while Review owns the affected mail.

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

Preview and apply decisions go into `YYYY-MM-DD Inbox Zero.md` in the configured log folder, using the message's UTC receipt date. Entries record the rule, match evidence, proposed action or verified outcome, and any blocker. Apply currently supports archive. Inbox Zero never trashes or deletes messages. Other actions are logged as proposals.

## Rule notes

Put one Markdown note per rule directly in the rules folder. Use `inbox-zero-rule: true`, a unique `rule-id`, `mode: preview`, and an `action` in Properties. Optional property filters restrict the exact mailbox, sender, recipient, or attachment extension. Write the judgment criteria under **When it matches** and the steps and success checks under **What to do**. See the bundled skill for the full property contract.

Use `applyDistinctArchive` to attach the verified distinct-email aggregate to its original cutoffs. The import checks the bound account and every original timestamp and copy count. Mail flow uses those stored aggregates for historical Archive coverage.
