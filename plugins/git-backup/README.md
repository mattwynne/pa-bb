# Git Backup

Git Backup runs on the BB server and records versions of a local folder or connected Obsidian vault in an external private Git repository. Each job has its own working checkout in plugin storage. Source files are read only.

Create a private repository and choose a target branch. In Git Backup settings, select a vault by name or browse the BB host for a folder. For GitHub, enter `owner/repository` and use the GitHub CLI login on the BB server. BB checks repository privacy and write access before previewing the first snapshot. Git uses the existing login through GitHub CLI's credential helper.

For another SSH remote, select **SSH deploy key** and add the public key to the repository with write access. The server needs Git and either an authenticated GitHub CLI for GitHub or OpenSSH with a trusted SSH host key for the remote. Review the destination and included files before enabling backup. For an existing branch, the first preview compares the selected files with the branch tip and lists additions and edits. Files present only on the branch are kept. The first successful push confirms branch write access.

The watcher waits for 60 seconds of quiet, with a ten-minute cap during sustained changes. Startup and five-minute scans catch changes that missed the watcher. Delivery retries independently. The plugin reconciles remote history in its private checkout and pauses delivery on conflict, retaining the conflicting versions. A conflict requires operator review. Restore by cloning or checking out the desired backup commit into a separate directory.

Symbolic links and Git metadata are excluded. Each capture is currently limited to 128 MiB of file content and 10,000 files. Use the included-files preview to verify the files and exclusions for your folder. A Git commit represents the observed folder contents during capture, which may include writes from separate applications.

The settings form uses the [BB 0.50.1 registry](https://raw.githubusercontent.com/get-bb/bb/desktop-v0.50.1/packages/plugin-registry/r/index.json) for input, textarea, button and alert. The package-local [pin](components.json) covers their dependencies, including motion and coarse-pointer sizing. The copies use NodeNext import extensions and omit the unused home-path utility. See [BB's license](LICENSE.bb-ui). The native selects and file disclosures keep their existing keyboard behavior. The job list keeps Pause or Resume and Back up now as independent buttons.
