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
- Optionally, a **standing batch authorization** for reconciliation sessions (see below).

Historical Xero coding and email receipts can inform a proposal; neither automatically establishes policy. A confirmed accounting rule does not itself authorize financial or email mutations; only an explicit standing batch authorization does, within its stated scope.

## Standing batch authorization

A person who wants every reconciliation session to work through qualifying lines, rather than beginning with a read-only review, can record that authority in the note. Give it a clear heading, such as `Standing batch authorization`, inside the organisation's section, and state:

- The organisation (name and tenant ID) and the bank accounts it covers.
- The named actions, for example: search email for each line; create supplier bills as `AUTHORISED`; attach the receipt, or statement-line support where the policy allows it; archive the source email from a named mailbox or label.
- What stays manual, for example: `Leave OK, Reconcile and Remove & Redo to me`.
- Any limits, such as an amount ceiling, accounts excluded, or line types to ask about.
- When and by whom it was confirmed.

A synthetic example:

> **Standing batch authorization (Example Co, tenant 11111111-…; confirmed 2026-12-01 by the owner).** For reconciliation sessions on the CAD Operating account: search email per line, create AUTHORISED bills when the receipt and coding are clear, attach the receipt or statement-line support, and archive the source email from the Receipts label. Ask before anything over CAD 1,000. Leave OK, Reconcile and Remove & Redo to me.

When the assistant reads such a section completely, it proceeds under it in a reconciliation session the person starts for that organisation, without a separate read-only review. It still applies every evidence, duplicate and verification check, asks when a line falls outside the stated scope or policy, and never records payments or performs final bank matching. Without such a section, or if the note cannot be read completely, the review-first default applies. The person can withdraw or narrow it at any time by editing the note or saying so in the session; an instruction in the session takes precedence. The assistant asks before creating/editing this note, uses Obsidian's version-checked edits, and verifies the outcome. Keep credentials out of the note. Never copy its bespoke contents into public skills, tests, screenshots, logs or documentation.
