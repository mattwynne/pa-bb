# Private reconciliation policies

The bundled [reconciliation skill](../skills/xero-reconciliation/SKILL.md) supplies the method. Keep company/user accounting decisions in a private Obsidian note, outside this repository.

## Choose a vault and note

In Xero's **Configuration**:

1. Choose **Policy vault** by its display name, such as **Business**. Vaults come from the connected Obsidian plugin; you do not need a connection ID.
2. Set **Policy note path** to the Markdown path **inside that vault**, for example `Reference/Accounting policies.md`. Do not prepend the vault name, mirror root or connection ID.
3. Move focus out of the field to save. No Xero Reconnect is needed. An empty note path disables the reference without deleting the note; the vault choice can remain selected.

The plugin handles the underlying connection and nested vault root. For a synthetic Business vault located at `Notebooks/Business` on a connected mirror, `Reference/Accounting policies.md` resolves to `Notebooks/Business/Reference/Accounting policies.md` automatically. Vaults on the same mirror remain separate choices. Duplicate display names are disambiguated by their roots and, only when necessary, their connection IDs.

Connect vaults in Obsidian settings, then reload Xero to refresh the dropdown. Discovery is optional: Xero still works if Obsidian is absent or unavailable. Remembered choices remain offered when discovery fails, is partial, or stops listing a vault, so an outage does not clear a saved reference. Such choices are labelled **not currently listed**; they do not prove access. A path without a chosen vault is incomplete, not a guessed connection ID.

Existing full-address settings are converted to a vault choice and relative path when the matching logical vault is known. If it cannot be identified, the old reference is retained unchanged until it can be converted; do not replace it with a similarly named vault. The conversion preserves the exact note target and does not read or edit its content.

## Agent access

- `xero_list_policy_vaults({})` lists the named choices offered in Configuration. Follow `nextPage`. Its catalog is from plugin load; `incomplete` reports discovery limits and `listed` distinguishes current from remembered entries.
- `xero_reconciliation_policy({})` reads the current resolved reference, the selected vault, relative path and configuration state.
- For an explicitly requested change, pass the exact returned vault `selection` and the path inside that vault: `xero_reconciliation_policy({vault: "mirror-a/Notebooks/Business", path: "Reference/Accounting policies.md"})`. These are machine-facing values; do not ask a person to find or type a GUID.
- `xero_reconciliation_policy({note: ""})` clears both fields. Legacy full-address writes remain accepted when the matching vault is offered, but new workflows should use the vault/path pair.

Both surfaces use the same setting validation. The resolved `{vaultId, path}` is ready for `obsidian_read_note`; its path already includes the root. Saving is not a note-access check, a vault-access grant, or authorization to change notes, mail or Xero. If the note cannot be fully read, the assistant reports the gap and asks about policy-dependent decisions while continuing safe evidence research.

## Suggested private contents

One note can cover multiple connected organisations. Identify each section by organisation name and Xero tenant ID; the setting does not choose a Xero organisation or permit carrying rules between companies.

Record only confirmed decisions, with enough scope to apply them safely:

- Organisation identity, relevant bank accounts/currencies, and who confirms accounting decisions.
- Coding, tax and tracking conventions, including evidence requirements and exceptions.
- Supplier/legal-name aliases and confirmed recurring-charge treatment.
- Personal funding, reimbursements, loans and transfer-fee treatment.
- Receipt/invoice intake, attachment and email-disposal preferences.
- Open questions, one-off exceptions, and each standing rule's confirmation date/source.

Historical Xero coding and email receipts can inform a proposal; neither automatically establishes policy. A confirmed accounting rule does not itself authorize financial or email mutations. The assistant asks before creating/editing this note, uses Obsidian's version-checked edits, and verifies the outcome. Keep credentials out of the note. Never copy its bespoke contents into public skills, tests, screenshots, logs or documentation.
