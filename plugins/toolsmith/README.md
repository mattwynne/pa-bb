# PA Toolsmith

Improve PA's BB plugins in response to needs encountered while using PA. This adapts [Jesse Vincent's Toolsmith](https://github.com/prime-radiant-inc/toolsmith): the durable tools here are BB plugins, and the specialist works in a visible BB thread.

## Coding workflow

1. When a capability is missing or a recurring workaround is worth removing, check existing plugins and offer one specific improvement.
2. A direct coding request confirms the task. For an offered improvement, wait for confirmation. In any BB project, use `bb toolsmith preflight --json` before implementation edits. Continue in the current thread if the worktree is verified. From the shared checkout or another workspace, hand off once to a visible worker in a fresh PA worktree and link it from the original conversation.
3. The implementing thread claims the affected plugins, then builds, tests, safely loads, and verifies the change. By default it commits the verified change, integrates it into `main`, and pushes to `origin/main`. Explicit holds still apply. Versioned releases, credential changes, and live account writes require separate authorization.
4. A worker reports through BB's parent notifications. The original chat explains what's available, whether it needs a fresh session, or what's blocked.

The confirmation is conversational. This pilot does not expose a privileged spawn API, fork the conversation, install upstream hooks or run background automation. Agents use BB's normal thread command and permission policy. Multiple approved tasks may have visible threads at once. Implementation is single-threaded per plugin: each worker's first decision is to run `bb toolsmith claim <plugin>...` for the plugin(s) it will change (existing or new). Claims are exclusive and all-or-nothing, recorded atomically in the plugin's storage, and dropped when the owner's thread is archived or deleted. A blocked claim queues the whole request and leaves the worker on read-only research and planning. The worker retries once the requested plugins are free. Workers on different plugins proceed in parallel. Research is always independent. All workers still serialize integration into the shared checkout and reloads of the same plugin. A claim records intent and gates cooperating workers; it does not technically prevent edits.

Open **Toolsmith** from the sidebar rail or its **More** menu to see current claim holders and queued requests. BB’s **Customize navigation** controls where the entry appears. Each row opens its BB thread. The queue shows blocked requests in the order they were recorded and marks one ready when all its plugins are available to that thread. Requests are informational. A successful claim clears the pending request, and `bb toolsmith release` also cancels a pending request for that thread. The **Completed** section shows unarchived handoffs for testing and review. Use `bb toolsmith release --completed` when handing off finished work. A plain release frees the claim without recording completion. Earlier idle handoffs in the configured project appear with **Completion unconfirmed**. Open a row to check its test results and deployment status.

### Check publication before handoff or archive

```sh
bb toolsmith check-delivery --thread <thread-id> --base <parent-hash> --head <last-hash> --json
```

Omit `--thread` in the affected thread. If work happened outside the thread's own PA development checkout, use `--checkout-environment <id>` to select the actual checkout in the configured PA development project. Find it with `bb environment list --project <pa-project-id>`. Supply full commit hashes for an attributable linear range of up to 100 commits, using multiple calls for disjoint ranges. This matters especially on a shared checkout, where the branch tip and ahead count can include other work. Add `--publication-hold` to include an explicit hold in the result.

Toolsmith queries the live `origin/main` tip on the checkout's machine. It checks for the scoped commits or equivalent patches and compares the final contents and modes of their tracked paths at that tip. If the tip's Git object is missing locally, fetch it separately and rerun. Squash merges, later changes to the same paths, and conflict-resolved rebases can require manual verification. The command leaves Git refs, the index, and working files untouched.

Use the result before marking the handoff complete and as evidence for Done. Check each affected coding thread when archiving a group. A published result clears the scoped publication check. Check uncommitted work and runtime delivery separately. BB's native app, CLI, and API archive operations can still run without this preflight.

## Configure and verify

Use the normal PA local-path plugin workflow. Select the PA development project under Toolsmith settings, or use `bb plugin config toolsmith set project <project-id>`. A new agent session discovers the [pa-toolsmith skill](skills/pa-toolsmith/SKILL.md).

`bb toolsmith preflight --json` reports `implement`, `handoff`, or `blocked`. It reads the calling thread's BB project and environment records. For a ready, managed Git Worktree environment in the configured PA project, it checks the working directory and confirms on the environment's host that the worktree is linked to that project's source Git repository. It is read-only workflow guidance and does not enforce filesystem permissions.

`bb toolsmith status --json` is a read-only preflight. `ready` means it found a configured project with a checkout and completed its bounded scan. It permits a new handoff even when other work exists: `otherThreads` lists active, pending, or background workers and `claims` lists live plugin owners. This is not permission to implement concurrently on the same plugin. `unconfigured`, `invalid_project`, `incomplete`, and command errors still block handoff. The command checks hidden work too, but cannot detect plans or ownership outside BB's view. It no longer returns `busy` merely because another task exists.

Run `npm ci`, `npm test`, `npm run typecheck`, and `npm run build` from this package. To pilot the conversation loop, try an existing supported capability (no offer), an actual narrow capability gap (offer only), then explicitly confirm one scoped request (one visible child with a sanitized brief and a report back). Do not use real account changes as test fixtures.

See [UPSTREAM.md](UPSTREAM.md) for sources and how this differs from the upstream plugin.
