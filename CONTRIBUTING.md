# Contributing to PA for BB

Read [the vision](docs/vision.md) for the intended product and [AGENTS.md](AGENTS.md) for repository working rules. Keep public documentation portable; private deployment configuration belongs in the consuming infrastructure project.

## Develop a plugin

The repository root is a marketplace catalog, not an installable plugin. Each package lives under `plugins/` and builds independently. To work on one:

```sh
npm install --prefix plugins/fastmail
npm --prefix plugins/fastmail test
npm --prefix plugins/fastmail run typecheck
```

Replace `fastmail` with `google-workspace`, `icloud` or `obsidian` as appropriate. Check the [plugin guides](README.md#available-integrations) for additional requirements and verification steps. Fastmail's tests also validate the marketplace catalog. Workspace's `test:host` script checks its built BB handlers and storage without Google access.

Tests use generated data and fake credentials. Real native iCloud tests need an explicit pinned `RCLONE_TEST_BINARY`; without it, their platform/binary gates skip them. A default passing test run is not proof of native sync or a successful provider call.

## Verify a candidate on GitHub

Use [PA verification](.github/workflows/pa-verify.yml) before applying a candidate on a live BB server. This workflow runs on GitHub-hosted Ubuntu with read-only repository contents. It needs no provider accounts or repository secrets. The existing Docker workflow runs independently.

From a clean isolated worktree, review and commit only the intended changes. Fetch `origin/main`, reconcile any intervening changes, then inspect the commits and diff again. The following push publishes the candidate to the repository and starts all four checks without moving main or reloading BB. Use it only with publication authorization and synthetic data.

```sh
git fetch origin main
git status --short
git log --oneline origin/main..HEAD
git diff --stat origin/main...HEAD
sha=$(git rev-parse HEAD)
branch=verify/$sha
git push origin "$sha:refs/heads/$branch"
gh run list -R "$(git remote get-url origin)" --workflow pa-verify.yml \
  --event push --branch "$branch" --commit "$sha" --json databaseId,headSha,status,conclusion,url
```

If indexing takes a few seconds, repeat the list command. An unchanged push does not start another run. Use the returned `databaseId` as `RUN_ID` below. These commands need GitHub CLI access to Actions and `jq`.

```sh
gh run watch "$RUN_ID" -R "$(git remote get-url origin)" --exit-status
bash scripts/verification/check-candidate.sh "$RUN_ID"
```

Only proceed on exit code zero from the checker. It prints the run link, SHA and job outcomes and requires a clean tree, a successful candidate push run for HEAD and success from every expected job. Inspect failures with `gh run view "$RUN_ID" --log-failed` or the run link. Missing access, an absent run, a skipped job or a changed SHA leaves verification outstanding. Report access problems without changing permissions or running heavy checks on the live server. After edits or a rebase, verify the new SHA. Follow the normal delivery and live review steps for the verified revision. After delivery delete only your own temporary branch with `git push origin --delete "$branch"`.

### Coverage

On pull requests the selector compares the merge revision with the base. On main it compares the push with its previous tip. [Affected paths](scripts/verification/affected.py) include Fastmail for Inbox Zero, Obsidian and integration fixtures for GTD, generated policies and their sync scripts, and Toolsmith for its own changes. Fastmail-only changes select the Inbox Zero job. Changes to Inbox Zero or its workshop inputs also select the workshop. The `affected` job runs the selector and checks all shared copies once per workflow run, even when no matrix jobs are selected. Workflow changes, pushes under `verify/` and manual runs check everything. Use `gh workflow run pa-verify.yml --ref BRANCH` for a manual run on an existing branch, and inspect its actual head SHA. The candidate checker specifically requires a push.

GTD, Inbox Zero and Toolsmith run a locked development install, strict typecheck, BB build and test script. GTD and Toolsmith use BB 0.50.1 for SDK 0.6.157. Inbox Zero uses BB 0.52.0 for SDK 0.6.255. GTD also runs Cucumber, its Obsidian agreement and integration checks and Vitest UI tests. The GTD helper isolation test uses Codex 0.179.0 with synthetic sign-in against a loopback server. The Inbox Zero job builds Fastmail once with BB 0.52.0 for both Fastmail's own tests and the synthetic account-change contract. It runs Fastmail's TypeScript check, Cucumber scenarios and unit tests directly.

The [workshop job](scripts/verification/workshop.sh) runs the existing `--topics` review in Playwright Chromium with pinned Checklist, loopback stock BB, a temporary home and data directory, synthetic services and a scripted agent. It checks setup, two Plans sharing fictional venue mail, keyboard navigation, reader focus, Later, approval and archive effects at desktop and phone sizes. Failure screenshots are retained for three days when available. Keep debug dumps, traces, logs and BB state out of artifacts. This pilot leaves live provider behavior, upgrade of existing sessions, other rendered modes and human visual review to separate checks.

## Local-path development

Use stock BB with plugins permanently installed from a Git checkout through its supported local-path mode. The public marketplace remains available for people who want managed Git installations; it is not the source workspace for local development. No PA updater or BB fork is required.

**Edit → reload → try → commit and push.**

1. Inspect the branch, edited files and unpushed commits. Work in an isolated Git worktree and preserve unrelated changes. Confirm which checkout the intended BB installation actually loads; a separate worktree is not automatically applied there.
2. Edit the plugin, run affected checks, then build/reload it through BB's supported local-path lifecycle. Keep its ID, configuration, enabled state and persistent data. Never patch BB-managed packages or caches. For file-writing plugins, drain affected operations through the plugin’s supported lifecycle. Routine GTD and Obsidian reloads can use their own shutdown drains with iCloud sync running. See the delivery skill for changes that need an iCloud maintenance window.
3. Try the applied code in BB with a harmless read, bounded logs and rendered review where appropriate. Reloading does not commit or push; reviewing unpublished work does not require publication.
4. Commit only owned changes and fetch `origin/main` before delivery. Rebase the task branch in its isolated worktree if main advanced, resolve conflicts within scope, and rerun the affected checks. When the shared checkout is safe to advance, fast-forward it, verify the running plugin, and push normally. If another task wins the push race, fetch and repeat. Package versions and a checkout matching `origin` do not prove which code BB has loaded.

Moving an existing managed installation to a local path is a separate, authorized deployment task. Verify a state-preserving route for that actual installation; never uninstall/reinstall a configured plugin or edit BB's private database. If safe application is unavailable, use a disposable BB preview and report the limit. Portable application provisioning, plugin discovery and service definitions live in `provisioning/`. The consuming infrastructure project supplies checkout paths and private settings; neither project maintains a separate plugin list.

Use native BB/runtime update controls for the host and normal Git for plugin code. Versioned distribution releases are optional, not a development prerequisite. Follow the [delivery skill](.agents/skills/release-and-deploy/SKILL.md) and respect review, deployment and publication holds.

## Shared connection screens

Shared connection-screen source lives in `shared/connection-ui/`; plugins carry generated copies so they can be installed separately. Edit the shared source, not those copies:

```sh
node scripts/sync-connection-ui.mjs          # regenerate after editing shared source
node scripts/sync-connection-ui.mjs --check  # check for drift
```

Follow the [shared UI guide](shared/connection-ui/README.md), [UX standards](docs/ux-standards.md) and [observability standards](docs/o11y-standards.md). UI changes need review in running BB, including narrow screens and keyboard use; a passing build is not a substitute.

## Host provisioning

The application entrypoint and reusable Ansible roles live under `provisioning/`. See the [provisioning guide](provisioning/README.md) for supported platforms, safe setup, default-on native development watchers and validation commands. Infrastructure supplies inventory, identity, storage, access, backups and secrets. PA owns its application service definitions and plugin setup.

Run its manifest and syntax checks when changing provisioning. Those checks do not prove an applied host or an idempotent repeat run; record private deployment verification in the infrastructure project.

## Diagrams in published documentation

Use [Sketch](.agents/skills/sketch/SKILL.md) for diagrams in published docs. For an observed DDD map that describes dependencies between bounded contexts, use the [context-map wrapper](.agents/skills/context-map/SKILL.md) where it fits. Use plain Sketch for other diagrams, including proposed designs and workflows.

Keep the JSON spec and generated SVG beside the Markdown. Embed the SVG with informative alt text. Edit the JSON when the diagram changes, then regenerate the SVG. Both tools require Node 22.18 or later. Run the applicable commands from the repository root, substituting your own paths:

```sh
node .agents/skills/sketch/bin/sketch.mts check docs/diagram.json
node .agents/skills/sketch/bin/sketch.mts render docs/diagram.json docs/diagram.svg
node .agents/skills/context-map/bin/context-map.mts draw docs/context-map.json
node .agents/skills/context-map/bin/context-map.mts check docs/context-map.json
```

Inspect the generated SVG in a browser for readable labels, clear arrow directions, and useful spacing. Commit the spec and SVG together. When an observed context map includes a relationship table, regenerate it with the wrapper's `table` command.

## Integration checks and screenshots

[Verification fixtures](fixtures/README.md) contain standalone generated-data checks. A reusable [local disposable integration-test environment](docs/problems/local-integration-test-environment.md) is still needed; that note links to the earlier experiment in Git.

Use isolated installations and generated data for rendered checks and public screenshots. The [screenshot notes](docs/screenshots/README.md) distinguish the README's example settings from real account or tool-call evidence. Never publish credentials, private account content or deployment details.
