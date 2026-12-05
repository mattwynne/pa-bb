# Private reconciliation policies

The bundled [reconciliation skill](../skills/xero-reconciliation/SKILL.md) supplies the method. Keep company/user accounting decisions in a private Obsidian note, outside this repository.

## Configure the reference

In Xero's **Configuration**, set **Reconciliation policy note (Obsidian)** to:

```text
connection-id/mirror-relative/path/to/Accounting policies.md
```

Use `obsidian_list_vaults` to discover the exact connection ID and vault root. The ID is not the vault's display name. For a synthetic location `{id: "mirror-a", root: "Notebooks/Business", name: "Business"}` and a note `Reference/Accounting policies.md` inside that vault, save:

```text
mirror-a/Notebooks/Business/Reference/Accounting policies.md
```

The assistant can inspect the setting with `xero_reconciliation_policy({})`, or make a requested change with `xero_reconciliation_policy({note: "mirror-a/Notebooks/Business/Reference/Accounting policies.md"})`. Its result supplies `{vaultId: "mirror-a", path: "Notebooks/Business/Reference/Accounting policies.md"}` for `obsidian_read_note`. The same setting validation applies through both surfaces. An empty string clears the reference, not the note.

Use the exact Markdown path, not an Obsidian URL, wikilink or absolute filesystem path. Include the vault root once. This is an optional pointer, not a note copy, a vault-access grant or a dependency on Obsidian for general Xero use. Saving it neither creates the note nor checks its accessibility. It makes no Xero API calls and needs no Reconnect. If Obsidian is absent or the note cannot be fully read, the assistant reports the gap and asks about policy-dependent decisions while continuing safe evidence research.

One note can cover multiple connected organisations. Give each section its organisation name and Xero tenant ID so policies are never silently carried between companies. The plugin does not select an organisation from this setting.

## Suggested private contents

Record only confirmed decisions, with enough scope to apply them safely:

- Organisation identity, relevant bank accounts/currencies, and who confirms accounting decisions.
- Coding, tax and tracking conventions, including evidence requirements and exceptions.
- Supplier/legal-name aliases and confirmed recurring-charge treatment.
- Personal funding, reimbursements, loans and transfer-fee treatment.
- Receipt/invoice intake, attachment and email-disposal preferences.
- Open questions, one-off exceptions, and each standing rule's confirmation date/source.

Historical Xero coding and email receipts can inform a proposal; neither automatically establishes policy. A confirmed accounting rule does not itself authorize financial or email mutations. The assistant asks before creating/editing this note, uses Obsidian's version-checked edits, and verifies the outcome. Keep credentials out of the note. Never copy its bespoke contents into public skills, tests, screenshots, logs or documentation.
