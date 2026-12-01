# Inbox Zero

Inbox Zero is a headless BB plugin for the repeatable part of email triage. It scans newly received mail in selected Fastmail mailboxes, applies standing archive and Trash rules, and logs each decision in a private Obsidian folder. Existing interactive triage still handles the conversations that need judgment or GTD capture.

Install with `bb plugin install ./plugins/inbox-zero` from a permanent checkout. The plugin uses the existing Fastmail and Obsidian integrations. Email Unsubscribe handles separately authorized requests for exact messages. Recurring runs use BB Automations.

## Configure a run

Save an agent automation prompt in BB with the following fields, or supply them for a manual run. Replace the sample paths and mailbox names with the exact values in your account. Use preview first to check matches in the run transcript. Set mode to apply when the scope and standing rules are ready for unattended mailbox changes.

```text
Run the Inbox Zero skill.
Mode: preview
Fastmail mailboxes and their policy notes:
- Inbox (system role): Reference/Email Triage/General.md
- Inbox/Screener: Reference/Email Triage/General.md and Reference/Email Triage/Screener.md
Obsidian vault: <exact connected vault ID>
Inbox Zero log folder: <existing dedicated vault-relative folder>
Lookback: 24 hours
Message cap: 100
```

Set the lookback longer than the cadence to cover normal scheduling delays. For example, a six-hour cadence and a 24-hour lookback allow repeated scans while the dated log prevents replaying prior decisions. Runs report incomplete scans when the message cap is reached. A gap longer than the lookback requires an explicit catch-up run with a larger window.

The skill reads the selected policy notes each run. Keep account-specific rules in those notes. The dated log records what matched, what stayed, what changed, and any uncertain outcomes. Unsubscribe candidates appear in the log. Calling Email Unsubscribe requires an explicit request for the exact source message.
