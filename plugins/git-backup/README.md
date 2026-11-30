# Git Backup

Git Backup runs on the BB server and records versions of a local folder or connected Obsidian vault in an external private Git repository. Each job has its own working checkout and SSH key in plugin storage. Source files are read only.

Create a private repository with an empty target branch. In Git Backup settings, select the vault by name or browse the BB host for a folder. Enter the SSH remote and branch, review your exclusions, and generate a deploy key. Add its public half to the repository with write access. The server running BB needs Git, OpenSSH, and a verified SSH host key for the remote in its known-hosts file. Preview the included files and enable the reviewed backup. The first successful push confirms branch write access.

The watcher waits for 60 seconds of quiet, with a ten-minute cap during sustained changes. Startup and five-minute scans catch changes that missed the watcher. Delivery retries independently. The plugin reconciles remote history in its private checkout and pauses delivery on conflict, retaining the conflicting versions. A conflict requires operator review. Restore by cloning or checking out the desired backup commit into a separate directory.

Symbolic links and Git metadata are excluded. Each capture is currently limited to 128 MiB of file content and 10,000 files. Use the included-files preview to verify the files and exclusions for your folder. A Git commit represents the observed folder contents during capture, which may include writes from separate applications.
