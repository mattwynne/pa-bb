---
name: obsidian-links
description: Use when writing or editing any Obsidian note, including inserting or appending text. Link people to verified GTD People records and choose appropriate links for vault notes, attachments, and external sources.
---

# Links in Obsidian notes

## People mentions

- Link people in prose you write or revise, including text appended, inserted or replaced in an existing note. Use the People mentions section of `gtd-projects` to verify the exact existing GTD Person and People note path. Keep existing links and unrelated text intact. Leave a mention in plain text if the lookup cannot identify a unique record with an existing note.
- Within the same vault, link to the full vault-relative People note path in the note's link style. For example, write `[[People/Casey Example|Casey]]` for a mention of Casey when the verified target is `People/Casey Example.md` at the vault root. Verify the link resolves to the exact note with `obsidian_resolve_link`. For a different vault, use the exact `obsidianHref` from `gtd_read_person` as a Markdown link when available. Leave the mention as plain text if a supported target cannot be verified.
- Use the GTD action link form in `gtd-projects` for action text.

## Other links

- Use Obsidian internal links for notes and attachments in the same vault. Preserve the note's existing link style and use a vault-relative target when the name alone is ambiguous. Resolve existing internal links with `obsidian_resolve_link` when their target is unclear.
- For a Google Drive file or folder, use a verified HTTPS link to the exact item. Use the link returned by the connected Drive tools for that item.
- Omit `file://` links and absolute local filesystem paths as link targets for files or folders outside the vault.
