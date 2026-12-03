# Inbox Zero

Open **Review** in Inbox Zero to review a Fastmail folder and capture GTD actions with links to their original messages. Inbox Zero also applies standing cleanup rules to newly received mail and logs those decisions in a private Obsidian folder.

## Review a folder

Connect existing Fastmail JMAP mail access and configure an Area or project source in GTD. In Inbox Zero Configuration, opt in to **Scout email with Anthropic Claude Code** to send the subjects, plain text, receipt times and temporary citations from each selected message and its bounded Fastmail conversation to Anthropic. The feature uses an existing personal Claude Pro or Max login on a Linux BB server. It stops if it detects managed Claude configuration or cannot verify the runtime. It is off by default. Current automatic evidence is limited to a Fastmail conversation of up to five messages with bounded plain-text content.

Choose a folder and order, then start **Review**. Use **Next** and **Back** to move between open decisions without changing the email. At the end, return to outstanding decisions if any remain. Each card links to its originals and to a discussion for each email. When BB finds a matching GTD project or Area, check the evidence and change the destination if needed. A linked capture adds one action to the selected GTD note. After the action is verified locally and every decision on an email is settled, Inbox Zero checks the current mail evidence and archives only the selected membership.

When restricted Claude Code scouting is unavailable, open the email and choose **Add a decision**. You can still capture a linked action. Incomplete scouting keeps the original in the selected mailbox. Use **Check pending results** to reconcile interrupted effects. If a capture or archive remains uncertain, select **Inspect capture** or **Inspect archive** under **Awaiting verification**. Review the current provider state, then choose **Keep current result** to close that exact attempt. Closing an unverified capture keeps its originals out of automatic archive. Unchanged Fastmail folders cannot establish whether an earlier archive happened. For an agent, use `inbox_zero_review_setup`, `inbox_zero_review`, and `inbox_zero_scouting_consent`. Agent capture and dismissal open a confirmation for the user.

A host can check the restricted Claude Code boundary with `bb inbox-zero scout-check`. It sends only a synthetic prompt. Unknown capabilities, external plugins, MCP servers or observed hook activity stop automatic scouting.

Standing cleanup keeps its existing apply authorization and decision log. Its guarded archive step requires the configured JMAP mail token and freshly verified MCP source evidence, including for Inbox. It yields to active review ownership.

Install with `bb plugin install ./plugins/inbox-zero` from a permanent checkout. The plugin uses the existing Fastmail and Obsidian integrations. Email Unsubscribe handles separately authorized requests for exact messages. Recurring runs use BB Automations.

Review can group a signup and a reminder when the independently scouted originals support the same decision. Use **Other actions** to find related emails or split a decision. When correspondence is ambiguous, choose which originals and existing decisions to combine. Scouting extra bodies outside the selected queue uses a separate confirmation.

Review a proposed time correction, an exact Obsidian section update, or both from the email decision. If more than one event matches, choose the event using its calendar and current time. Apply the time correction through **Open invitation email** in Fastmail, then check the result from Review. BB records a verified reference save even if the calendar step is still pending. An agent can use `inbox_zero_related_mail` and `inbox_zero_calendar_reference`.

## Track a reply

Use **Capture reply action** to save the incoming link in GTD. Start a personal reply in Fastmail, or approve a draft for review. BB checks Drafts and Sent for the corresponding reply in the authenticated account. Fastmail still handles sending. If several replies could match, choose the exact sent message.

To track a response, include a Waiting For action when capturing the reply. The **Waiting For** context must exist in the connected GTD source. Open the reply history to record a promise on the same GTD action or confirm the answer. Review missed promises in GTD Waiting For. A confirmed time can open a separate calendar review. Use `inbox_zero_replies` for the same operations.

## Review subscriptions

A verified list issue can offer **Review unsubscribe** in the same round. Check the exact list, original and request method in the confirmation. Choose **Keep subscription** to settle the subscription decision. Check an uncertain or sent request before closing it. If Fastmail may still have a draft, check Drafts before sending another request. Old Subscriptions links open Review, where **Earlier subscription decisions** includes unresolved requests. Agents can use `inbox_zero_subscriptions` with `read_review`.

## Folder history

**Folder history** opens at **All time**, from the earliest saved observation through today in Vancouver. The existing one-off backfill appears alongside the bound Fastmail account’s observations. BB samples every 15 minutes while the panel is closed, and the open chart refreshes automatically. Choose **Week**, **Month**, **3 months** or **Year** for a trailing range, or **Custom** to set inclusive From and Through dates. Choose the same date for both to inspect changes within a day.

Switch between **Stacked populations** and **Folder trends** in the same range. The square-root count axis keeps smaller populations visible. The inspector lists measurements, missing values and any historical Archive lower bound. The stack uses a pale capped band for that minimum and trends use open triangles. Its provenance records the IMAP method and snapshot time. Raw historical Archive counts remain unknown. Gaps preserve missed observations. At an identical timestamp a measured live value takes precedence, with historical values filling unknown folders. Agents can list account timelines and read ranges with `inbox_zero_folder_history`. When a page is truncated, continue from its last timestamp plus one millisecond. The legacy `imported` source remains directly readable. To apply the one-off aggregate to the already bound timeline, use `bb plugin rpc call inbox-zero applyArchiveBounds --input-file archive-lower-bounds.json`. Matching evidence can be applied again safely.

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
