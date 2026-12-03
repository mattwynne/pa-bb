# Inbox Zero

Open **Review** in Inbox Zero to review a Fastmail folder and capture GTD actions with links to their original messages. Inbox Zero also applies standing cleanup rules to newly received mail and logs those decisions in a private Obsidian folder.

## Review a folder

Connect Fastmail JMAP mail access and configure GTD. To scout automatically, opt in to **Scout email with Anthropic Claude Code** in Inbox Zero Configuration. Each scout sends subjects, plain text, receipt times and temporary citations for the admitted conversation to Anthropic. It uses an existing personal Claude Pro or Max login on a Linux BB server. It stops if it detects managed Claude configuration or cannot verify the runtime. Scouting is off by default.

Choose a folder and order, then start **Review**. The scout reads the conversation in batches, up to 100 messages and 240,000 bytes of bounded plain text. The Review card flags incomplete coverage, including individual bodies that Fastmail cannot return in full. A new reply can update an earlier outcome while leaving its saved receipts available. Independently admitted emails from the same sender can be grouped when they support the same outcome. The related-email action checks metadata first. Scouting selected bodies outside the round requires its own confirmation.

The card shows the outcome, links to the originals, and **Chat about this**, including when there are no proposed changes. Select the GTD, calendar, or Obsidian commands you want. Fill in any missing details, then choose **Review selected changes**. Check the exact destinations, before and after values, and calendar recipients before approving. The configured reference folder limits Obsidian reference proposals. GTD context names and project status folders come from the configured vault.

For an uncategorized sender, review the contact and all addresses before choosing **Paperwork** or **Feed** routing for future mail. Creating a missing contact and routing it can be reviewed together. When an email is ready to leave the review folder, select **Archive** and approve the exact original and folder change separately. **Next**, **Back**, and **Chat about this** leave the Fastmail folders as they are.

Each selected write has its own receipt. Use **Command receipts** to check an interrupted write before deciding whether to close the attempt. The Review panel also includes recovery for actions approved in earlier versions. Agents use `inbox_zero_review_setup`, `inbox_zero_review`, `inbox_zero_commands`, and `inbox_zero_scouting_consent`. Command approval and closure from chat open a BB confirmation.

A host can check the restricted Claude Code boundary with `bb inbox-zero scout-check`. It sends only a synthetic prompt. Unknown capabilities, external plugins, MCP servers or observed hook activity stop automatic scouting.

Standing cleanup keeps its existing apply authorization and decision log. Its guarded archive step requires the configured JMAP mail token and freshly verified MCP source evidence, including for Inbox. It yields to active review ownership.

Install with `bb plugin install ./plugins/inbox-zero` from a permanent checkout. Recurring runs use BB Automations.

## Track a reply

For reply work, use `inbox_zero_replies` or open **Capture reply action** on an earlier decision to save the incoming link in GTD. Start a personal reply in Fastmail, or approve a draft for review. BB checks Drafts and Sent for the corresponding reply in the authenticated account. Fastmail still handles sending. If several replies could match, choose the exact sent message.

To track a response, include a Waiting For action when capturing the reply. The **Waiting For** context must exist in the connected GTD source. Open the reply history to record a promise on the same GTD action or confirm the answer. Review missed promises in GTD Waiting For. A confirmed time can open a separate calendar review. Use `inbox_zero_replies` for the same operations.

## Review subscriptions

After reviewing the content of a verified newsletter, choose Feed routing for future issues or **Review unsubscribe**. Check the exact list, original and request method in the confirmation. **Keep subscription** skips both changes. Check an uncertain or sent request before closing it. If Fastmail may still have a draft, check Drafts before sending another request. Old Subscriptions links open Review, where **Earlier subscription decisions** includes unresolved requests. Agents can use `inbox_zero_subscriptions` with `read_review`.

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
