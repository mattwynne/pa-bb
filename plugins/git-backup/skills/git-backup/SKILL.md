---
name: git-backup
description: Check, configure, pause, or run scheduled Git backups for local folders and connected Obsidian vaults.
---

Use the Git Backup tools for a user's requested backup work. List vaults by name and retain the exact vault ID and relative root. Local paths refer to the BB server machine.

A new destination needs a private Git repository with an empty target branch. For GitHub, use `git_backup_prepare_github` with the exact repository name to verify the server's GitHub CLI login and preview the first snapshot. For another SSH remote, generate a repository deploy public key and have the user add it with write access alongside normal SSH host trust.

Preview the files and exact destination. Enable only after the user approves that preview. The remote push can be pending after a local snapshot succeeds. For a conflict, report the job state for review and preserve the recorded local and remote versions.
