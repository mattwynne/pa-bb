# Inbox Zero

Use the Inbox Zero panel to review a Fastmail folder and capture GTD actions with links to their original messages. Inbox Zero also applies standing cleanup rules to newly received mail and logs those decisions in a private Obsidian folder.

## Review a folder

Connect existing Fastmail JMAP mail access and configure an Area or project source in GTD. In Inbox Zero Configuration, opt in to **Scout email with Anthropic Claude Code** to send the subjects, plain text, receipt times and temporary citations from each selected message and its bounded Fastmail conversation to Anthropic. The feature uses an existing personal Claude Pro or Max login on a Linux BB server. It stops if it detects managed Claude configuration or cannot verify the runtime. It is off by default. Current automatic evidence is limited to a Fastmail conversation of up to five messages with bounded plain-text content.

Choose the folder and order in Inbox Zero. Review the findings and open the originals. Open a discussion to continue examining the same email in its BB thread. A linked capture adds one action to the selected GTD note. After the action is verified locally and every decision on an email is settled, Inbox Zero checks the current mail evidence and archives only the selected membership.

When restricted Claude Code scouting is unavailable, open the email and add a manual finding. You can still capture a linked action. Incomplete scouting keeps the original in the selected mailbox. Use **Check pending results** to reconcile interrupted effects. If a capture or archive remains uncertain, select **Inspect capture** or **Inspect archive** under **Awaiting verification**. Review the current provider state, then choose **Keep current result** to close that exact attempt. Closing an unverified capture keeps its originals out of automatic archive. Unchanged Fastmail folders cannot establish whether an earlier archive happened. For an agent, use `inbox_zero_review_setup`, `inbox_zero_review`, and `inbox_zero_scouting_consent`. Agent capture and dismissal open a confirmation for the user.

A host can check the restricted Claude Code boundary with `bb inbox-zero scout-check`. It sends only a synthetic prompt. Unknown capabilities, external plugins, MCP servers or observed hook activity stop automatic scouting.

Standing cleanup keeps its existing apply authorization and decision log. Its guarded archive step requires the configured JMAP mail token and freshly verified MCP source evidence, including for Inbox. It yields to active review ownership.

Install with `bb plugin install ./plugins/inbox-zero` from a permanent checkout. The plugin uses the existing Fastmail and Obsidian integrations. Email Unsubscribe handles separately authorized requests for exact messages. Recurring runs use BB Automations.

Use **Find related emails** to check Fastmail metadata beyond the current conversation. Select which verified originals belong to a decision. Sending the selected originals to Claude requires a separate confirmation from the existing scouting setting. Suggestions wait for review.

Use **Review calendar and reference** to preview a time correction on an existing Fastmail invite alongside an exact Obsidian section edit. Apply the calendar change through **Open invitation email** and check the same event in Inbox Zero. The reference save stays recorded if the calendar change still needs work. An agent can use `inbox_zero_related_mail` and `inbox_zero_calendar_reference`.

## Track a reply

Use **Capture reply action** to save the incoming link in GTD. Start a personal reply in Fastmail, or approve a draft for review. BB checks Drafts and Sent for the corresponding reply in the authenticated account. Fastmail still handles sending. If several replies could match, choose the exact sent message.

To track a response, include a Waiting For action when capturing the reply. The **Waiting For** context must exist in the connected GTD source. Open the reply history to record a promise on the same GTD action or confirm the answer. Review missed promises in GTD Waiting For. A confirmed time can open a separate calendar review. Use `inbox_zero_replies` for the same operations.

## Review subscriptions

Open **Subscriptions**, then choose a Fastmail folder and order. Review the original and decide for that issue. When BB can verify the list and its authenticated unsubscribe header, it shows the exact list and request method for confirmation. Weak or ambiguous evidence leaves you a link to the original. Opening a subscription decision holds separately authorized archive work until the decision settles. Browsing leaves that work eligible. Check a sent or uncertain request before closing it. If Fastmail may still have a draft, check Drafts before sending another request. For an agent, use `inbox_zero_subscriptions`.

## Folder history

**Folder history** opens at **All time**, from the earliest saved observation through today in Vancouver. The existing one-off backfill appears alongside the bound Fastmail account’s observations. BB samples every 15 minutes while the panel is closed, and the open chart refreshes automatically. Choose **Week**, **Month**, **3 months** or **Year** for a trailing range, or **Custom** to set inclusive From and Through dates. Choose the same date for both to inspect changes within a day.

Switch between **Stacked populations** and **Folder trends** in the same range. The square-root count axis keeps smaller populations visible. The inspector gives exact counts for each timestamp. Faded columns show observed subtotals, including historical observations with unknown Archive counts. Gaps preserve missed observations. At an identical timestamp a measured live value takes precedence, with historical values filling unknown folders. Agents can list account timelines and read ranges with `inbox_zero_folder_history`. When a page is truncated, continue from its last timestamp plus one millisecond. The legacy `imported` source remains directly readable.

## Configure a run

Under **BB Settings → Inbox Zero → Configuration**, choose an **Obsidian vault** and enter the **Rules folder** and **Decision log folder**. Choose the named vault root within its Obsidian connection. Folder paths can start inside that root. A previously saved connection selection keeps its original paths, and folders already prefixed with the selected root retain that prefix exactly once. The settings tool returns the connection ID and fully resolved folders for use with Obsidian tools. Reload Inbox Zero after connecting another vault. Agents can list vaults through `inbox_zero_list_vaults` and read or update settings through `inbox_zero_settings`.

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
