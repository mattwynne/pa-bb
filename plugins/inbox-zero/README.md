# Inbox Zero

## Review Fastmail

Open **Review**, choose a Fastmail folder such as Screener or Inbox, and select **Start review**. Review takes a batch of up to 25 messages, groups them by conversation, and prepares the current card and up to two ahead. Each conversation runs in its own hidden Personal thread with the normal BB provider and tools. Starting a batch lets those threads read the selected mail and consult the relevant triage skill and policy notes.

Choose an option or type an instruction and select **Queue decision**. The next ready card becomes current immediately. **Ask a question** keeps the card available and opens the conversation transcript. Decisions run one at a time in submission order. The agent checks for changed records before writing and verifies the approved effects before reporting a result. **Results** opens each conversation for questions or a correction.

**Stop** cancels unsent decisions, stops preparation and lets the running turn finish. **Resume** continues the stopped batch. After an interruption, check the thread and its current effects before repeating a decision marked **Needs you**.

Agents can use `inbox_review_folders`, `inbox_review_start`, `inbox_review_read`, `inbox_review_submit`, `inbox_review_stop` and `inbox_review_resume` for the same operations. Only start a live batch or queue a decision at the user's request.

Standing cleanup keeps its existing authorization and decision log. Its guarded archive step requires configured JMAP mail access and freshly verified MCP source evidence. It yields to the decision deck while the conversation is under review.

## Folder history

**Folder history** opens at **All time**, from the earliest saved observation through today in Vancouver. The existing one-off backfill appears alongside the bound Fastmail account’s observations. BB samples every 15 minutes while the panel is closed, and the open chart refreshes automatically. Choose **Week**, **Month**, **3 months** or **Year** for a trailing range, or **Custom** to set inclusive From and Through dates. Choose the same date for both to inspect changes within a day.

Switch between **Stacked populations** and **Folder trends** in the same range. The square-root count axis keeps smaller populations visible. Historical Archive estimates appear as pale capped bands in the stack and open triangles in trends. For each reconstructed cutoff, the chart adds a fixed account-wide offset to the distinct-email reconstruction. The offset equals the first live Archive measurement minus the final reconstruction strictly before it. The inspector labels estimates and partial totals. The agent read includes the estimate, offset, distinct-email reconstruction and original copy count. Missing calibration leaves the estimate unavailable. Gaps preserve missed observations. At an identical timestamp a measured live value takes precedence, with historical values filling unknown folders. Agents can list account timelines and read ranges with `inbox_zero_folder_history`. When a page is truncated, continue from its last timestamp plus one millisecond. The legacy `imported` source remains directly readable. To apply the one-off aggregate to the already bound timeline, use `bb plugin rpc call inbox-zero applyArchiveBounds --input-file archive-lower-bounds.json`. Matching evidence can be applied again safely.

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

Use `applyDistinctArchive` to attach the verified distinct-email aggregate to its original cutoffs. The import checks the bound account and every original timestamp and copy count. Chart reads use stored aggregates.
