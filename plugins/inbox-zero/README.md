# Inbox Zero

Inbox Zero is a headless BB plugin for the repeatable part of email triage. It scans newly received mail in selected Fastmail mailboxes, applies standing archive and Trash rules, and logs each decision in a private Obsidian folder. Existing interactive triage still handles the conversations that need judgment or GTD capture.

Install with `bb plugin install ./plugins/inbox-zero` from a permanent checkout. The plugin uses the existing Fastmail and Obsidian integrations. Email Unsubscribe handles separately authorized requests for exact messages. Recurring runs use BB Automations.

## Configure a run

Under **BB Settings → Inbox Zero → Configuration**, choose an **Obsidian vault** and enter the **Shared rules note** path including `.md` and the **Decision log folder**. Both paths are relative to that vault. After connecting another vault in Obsidian settings, reload Inbox Zero to refresh the choices. Agents can list choices through `inbox_zero_list_vaults` and read or update settings through `inbox_zero_settings`.

Start Inbox Zero by asking an agent to run its skill or by saving an agent automation prompt. Choose one or more exact Fastmail mailbox paths. Use preview first to check matches in the BB transcript. Set mode to apply when the scope and standing rules are ready for unattended mailbox changes.

```text
Run the Inbox Zero skill.
Mode: preview
Fastmail mailboxes:
- <exact mailbox path or Inbox system role>
- <optional additional exact mailbox path>
Lookback: 24 hours
Message cap: 100
```

You can provide explicit Obsidian settings for a single run. When overriding the saved vault, also supply the rules note path and, in apply mode, the existing log folder path within that vault. Preview only logs to the BB transcript.

Set the lookback longer than the cadence to cover normal scheduling delays. For example, a six-hour cadence and a 24-hour lookback allow repeated scans while the dated log prevents replaying prior decisions. Runs report incomplete scans when the message cap is reached. A gap longer than the lookback requires an explicit catch-up run with a larger window.

The skill reads the shared rules note each run and applies the same rules across the selected mailboxes. In apply mode, decisions go into `YYYY-MM-DD Inbox Zero.md` in the configured log folder, using the message's UTC receipt date. The log records what matched, what stayed, what changed, and any uncertain outcomes. Unsubscribe candidates appear in the log. Calling Email Unsubscribe requires an explicit request for the exact source message.
