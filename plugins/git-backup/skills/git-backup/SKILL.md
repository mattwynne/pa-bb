---
name: git-backup
description: Check, configure, pause, or run scheduled Git backups for local folders and connected Obsidian vaults.
---

Use the Git Backup tools for a user's requested backup work. List vaults by name and retain the exact vault ID and relative root. Local paths refer to the BB server machine.

A new destination needs a private SSH Git repository with an empty target branch. Generate a repository deploy public key and let the user add it with write access at the Git host. The BB server's SSH known-hosts configuration must already trust that Git host. See the Git Backup settings for setup.

Preview the files and exact destination. Enable only after the user approves that preview. The remote push can be pending after a local snapshot succeeds. For a conflict, report the job state for review and preserve the recorded local and remote versions.
