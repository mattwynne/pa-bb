# Inbox Zero

## Review Fastmail

Open **Review**, choose a Fastmail folder such as Screener or Inbox, and select **Start review**. Review loads the configured Obsidian rules, verifies the starting folder membership, and screens the exact messages in that folder. Clear matches to enabled archive rules are logged and archived before the first card. Review shows how far screening has progressed and reports cleanup it could not verify. The remaining messages are grouped by conversation, and Review prepares the current card and up to two ahead. Progress counts the starting messages covered by accepted decisions. If any of those messages leave the folder outside Review, they appear separately in the count. Mail received after starting is eligible for the next session. Sessions started before whole-folder Review continue with their original batch.

Each conversation runs in its own hidden Personal thread with the normal BB provider and tools. Review skims the folder in the background, so preparation can verify relevant originals from other conversations alongside the triage skill and policy notes.

Check the actions you want and apply the checklist. **Archive reviewed email** is checked and required. It covers the messages in this review, which may be fewer than the messages in the conversation. When Review verifies an unknown Screener sender, you can also choose to add that exact address as a regular Fastmail contact. This can affect future Screener routing under your Fastmail rules. Contact-group routing and other provider decisions use separate buttons. Review verifies the contact save before archiving and reports any partial outcome in **Results**.

The next ready email appears as soon as Review accepts your decision. If you select a project and an action together, the action goes in that project. If you also select a reply draft, Review verifies the Fastmail draft and marks the GTD action **In progress** before archiving.

Use the conversation below the checklist for questions and follow-ups, or select **Open in BB** to continue in the same Personal thread. Ask for proposal changes there, then approve the current choices with the checklist button. Review asks for fresh approval if the email changes before execution. The session thread groups the email conversations. Review archives a conversation after its decision completes and keeps unresolved conversations available in **Results**.

**Stop** stops screening, preparation, and skimming, cancels unsent decisions, and lets any in-flight archive or running decision settle. Archiving the active **Inbox Zero Review** parent in BB also stops the review. BB may interrupt agent turns when it archives their threads. Select **Resume** to continue the same review and reopen its parent and pending email threads as needed. After an interruption, check the thread and its current effects before repeating a decision marked **Needs you**.

In the BB plugin log, filter by `stage=review_cleanup_…` or `stage=prepare_…` to see the failed check, its reason and outcome. The session ID and opaque message value correlate entries for the same message within one plugin run. An uncertain outcome still requires verification before retrying.

Agents can use `inbox_review_folders`, `inbox_review_start`, `inbox_review_read`, `inbox_review_submit`, `inbox_review_stop` and `inbox_review_resume` for the same operations. Only start a live review or queue a decision at the user's request.

See the [iteration 004 spec](docs/iterations/004-one-email-at-a-time/spec.md) for the approval and recovery behavior. After building Inbox Zero, `node test/rendered-review.mjs` exercises synthetic data in disposable BB. Make Playwright available to Node and set `BB_REVIEW_APP_ROOT` and `BB_REVIEW_CHROME` to the installed BB app and Chrome executable.

Review startup follows the interactive policy, so a rule in either preview or apply mode can qualify for archive. Review verifies the exact selected JMAP account and mailbox, saves a pending entry in the configured Obsidian decision log, and checks the provider outcome. Independent cleanup runs still require their explicit apply scope and verified MCP source evidence. They yield while Review owns the affected mail.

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
