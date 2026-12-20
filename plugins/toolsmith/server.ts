import { cliCommand, defineCli, experimental_PluginRpcRefusal, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract } from "./contract.ts";
import { deliveryContract } from "./delivery-contract.ts";
import { commitId, destination } from "./delivery.ts";

const deliveryAdvice = {
  verified: "The scoped commits and their final tracked path contents are present at the observed remote tip.",
  invalid_scope: "Supply the full hashes for the parent of the first scoped commit and the last scoped commit in a linear range of up to 100 commits.",
  checkout_unavailable: "Confirm the checkout is available on its BB machine and contains full Git history. Use --checkout-environment for an explicit PA development checkout.",
  remote_unavailable: "Check that origin/main exists and the checkout can read the remote noninteractively.",
  missing_remote_tip: "The live tip is missing locally. Fetch origin/main in the intended checkout as a separate step and rerun the check.",
  unmatched_commits: "Review the listed commits against origin/main. Confirm squash or conflict-resolved delivery manually, or finish publication if authorized.",
  tip_differs: "Inspect the scoped paths at the live tip for later edits, a revert, or differences introduced during integration.",
  git_unavailable: "Could not verify Git evidence within the check limits. Review the scoped changes against the live remote tip manually.",
  thread_unavailable: "Confirm the affected thread ID and the configured PA development project.",
  host_unavailable: "Check that the checkout's BB machine is reachable and the Toolsmith host entry loaded.",
} as const;

const codingGuidance = "For any request to code in the PA for BB repository, follow /pa-toolsmith even when this conversation is in another BB project. Planning and read-only inspection can stay here. Before implementation edits, run bb toolsmith preflight --json from the intended workspace. If it returns implement, use this thread, follow AGENTS.md, and claim the affected plugins at the normal point before editing. If it returns handoff, use /pa-toolsmith to send the confirmed coding task once to a visible worker in a fresh PA worktree. Check for an existing worker before spawning, and continue with that worker if one exists. If this thread was already given the task as a Toolsmith worker, verify its worktree and carry out the task here. Report any failed or blocked preflight to the parent instead of spawning another worker. Preflight is read-only workflow evidence.";

// A bounded preflight, not a lock. Starting work goes through BB's normal
// thread command and permission policy, not a privileged plugin handler.
const pageSize = 50;
const maxPages = 10;

// Plugin-ownership claims: one worker thread per plugin may edit its source.
// Claims live in plugin KV; the server is one process, so a promise chain makes
// check-and-set atomic. A claim whose thread is archived or gone is dropped.
const stateKey = "ownership-v2";
const pluginName = /^[a-z][a-z0-9-]{0,63}$/;
type Claims = Record<string, { thread: string; at: string }>;
type Request = { thread: string; plugins: string[] };
type Completion = Record<string, string[] | null>;
type Ownership = { claims: Claims; queue: Request[]; completion?: Completion };
type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
const idle = (thread: Thread) => thread.status === "idle" &&
  !Object.values(thread.activity).some((count) => count > 0) &&
  !thread.hasPendingInteraction && (!thread.queuedWork || thread.queuedWork === "none");

export default async function toolsmith(bb: BbPluginApi) {
  const settings = bb.settings.define({
    project: { type: "project", label: "PA development project" },
  });
  let selectedProject: string | undefined;
  bb.agents.contributeInstructions(({ projectId }) => {
    if (!selectedProject || projectId !== selectedProject) {
      return `${codingGuidance} If work in this thread changes the PA for BB repository, verify scoped delivery before handoff or agent-driven archive. Use bb toolsmith check-delivery with the affected thread ID and --checkout-environment for the PA development checkout where the commits were made.`;
    }
    return `${codingGuidance} For scoped PA code changes targeting origin/main, record the parent of the first task commit and the last task commit. Verify publication before reporting a handoff complete, and again before agent-driven archive. Run bb toolsmith check-delivery --thread <affected-thread-id> --base <full-parent-hash> --head <full-last-hash> --json for each attributable linear range. Check affected children and lifecycle dependents before archiving a parent, including hidden forks. Use only commits attributable to that thread in a shared checkout. Pass --publication-hold when the user explicitly holds publication. Keep the group open while required delivery is pending or unverified. Check for scoped uncommitted changes and applicable runtime delivery separately. A missing range, squash, or later edit may require manual verification against the live destination.`;
  });

  let chain: Promise<unknown> = Promise.resolve();
  const serialized = <T,>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };
  const findThreads = async (ids: string[], signal?: AbortSignal) => {
    const threads = new Map<string, Thread>();
    for (let i = 0; i < ids.length; i += 200) {
      const found = await bb.sdk.threads.list({ threadIds: ids.slice(i, i + 200), archived: false, includeHidden: true, limit: 200, signal });
      for (const thread of found) threads.set(thread.id, thread);
    }
    return threads;
  };
  const loadOwnership = async (signal?: AbortSignal) => {
    const { claims, queue, completion = {} } = (await bb.storage.kv.get<Ownership>(stateKey)) ?? {
      claims: (await bb.storage.kv.get<Claims>("claims-v1")) ?? {},
      queue: [],
    };
    const owners = [...new Set([...Object.values(claims), ...queue].map(({ thread }) => thread))];
    const threads = await findThreads(owners, signal);
    return {
      claims: Object.assign(Object.create(null) as Claims,
        Object.fromEntries(Object.entries(claims).filter(([, claim]) => threads.has(claim.thread)))),
      queue: queue.filter(({ thread }) => threads.has(thread)),
      threads,
      completion,
    };
  };
  const reviewThreads = async (completion: Completion, busy: Set<string>, signal: AbortSignal) => {
    const recorded = await findThreads(Object.keys(completion).filter((id) => completion[id] && !busy.has(id)), signal);
    const { project: projectId } = await settings.get();
    const threads = new Map([...recorded].filter(([, thread]) => idle(thread)));
    if (projectId) {
      for (let page = 0; page < maxPages; page++) {
        const found = await bb.sdk.threads.list({ projectId, archived: false, hasParent: true, limit: pageSize, offset: page * pageSize, signal });
        for (const thread of found) {
          if (!busy.has(thread.id) && !Object.hasOwn(completion, thread.id) &&
            thread.title?.startsWith("Toolsmith:") && idle(thread)) threads.set(thread.id, thread);
        }
        if (found.length < pageSize) return { threads: [...threads.values()], partial: false };
      }
      return { threads: [...threads.values()], partial: true };
    }
    return { threads: [...threads.values()], partial: false };
  };
  const claimList = (claims: Claims) => Object.entries(claims).map(([plugin, { thread }]) => ({ plugin, thread }));
  const fail = (message: string, code: string, hint?: string) => new PluginCliError(message, { code, hint });

  bb.rpc.register(rpcContract, {
    async inboxZeroCompletion({ threadId }, { experimental_caller: caller, experimental_signal: signal }) {
      if (caller.kind !== "plugin" || caller.pluginId !== "inbox-zero") {
        throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Only Inbox Zero can read this completion receipt." });
      }
      if (!/^thr_[a-z0-9]+$/.test(threadId)) return { completed: false };

      let stage = "ownership";
      try {
        const ownership = await bb.storage.kv.get<Ownership>(stateKey);
        const recorded = ownership?.completion?.[threadId];
        if (!ownership || !Array.isArray(recorded) || !recorded.includes("inbox-zero") ||
          Object.values(ownership.claims).some((claim) => claim.thread === threadId) ||
          ownership.queue.some((request) => request.thread === threadId)) {
          return { completed: false };
        }
        stage = "thread";
        // An exact ID lookup includes archived workers when no archive filter is set.
        const threads = await bb.sdk.threads.list({ threadIds: [threadId], includeHidden: true, limit: 1, signal });
        return { completed: threads.some((thread) => thread.id === threadId && thread.deletedAt === null && idle(thread)) };
      } catch {
        if (!signal.aborted) bb.log.warn(`inboxZeroCompletion ${stage} read failed`);
        throw new Error("Could not read the Inbox Zero completion receipt.");
      }
    },
    async listWork(_input, { experimental_signal: signal }) {
      let stage = "ownership";
      try {
        const { claims, queue, threads, completion } = await loadOwnership(signal);
        const active = new Map<string, string[]>();
        for (const { plugin, thread } of claimList(claims)) {
          const plugins = active.get(thread) ?? [];
          plugins.push(plugin);
          active.set(thread, plugins);
        }
        const row = (thread: string, plugins: string[], title = threads.get(thread)?.title) => ({
          thread, title: title?.trim() || "Untitled thread", plugins: [...plugins].sort(),
        });
        stage = "completion";
        const review = await reviewThreads(completion, new Set([...active.keys(), ...queue.map(({ thread }) => thread)]), signal);
        return {
          active: [...active].map(([thread, plugins]) => row(thread, plugins)),
          queue: queue.map(({ thread, plugins }) => ({
            ...row(thread, plugins),
            ready: plugins.every((plugin) => !claims[plugin] || claims[plugin].thread === thread),
          })),
          completed: review.threads.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).map(({ id, title }) => ({
            ...row(id, completion[id] ?? [], title), recorded: Array.isArray(completion[id]),
          })),
          completedPartial: review.partial,
        };
      } catch {
        if (!signal.aborted) bb.log.warn(`listWork ${stage} read failed`);
        throw new Error("Could not load Toolsmith threads.");
      }
    },
  });

  bb.cli.register(defineCli({
    name: "toolsmith",
    summary: "Check where to hand off a confirmed PA plugin improvement",
    commands: {
      preflight: cliCommand({
        summary: "Check the calling thread's PA project and worktree before coding (read-only)",
        options: { json: { type: "boolean", description: "Emit machine-readable result" } },
        async run(input, { threadId, cwd, signal }) {
          let paProjectId: string | undefined;
          let projectId: string | undefined;
          let environmentId: string | undefined;
          let environmentProviderId: string | null | undefined;
          let stage = "settings";
          const report = (action: "implement" | "handoff" | "blocked", reason: string, message: string) => {
            const result = { action, reason, paProjectId, projectId, environmentId, environmentProviderId, message };
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(result) : `${action}: ${message}` };
          };
          try {
            paProjectId = (await settings.get()).project || undefined;
            if (!paProjectId) return report("blocked", "unconfigured", "Select the PA development project in Toolsmith settings.");
            stage = "project";
            const project = await bb.sdk.projects.get({ projectId: paProjectId, signal });
            if (project.kind !== "standard" || !project.sources.length) {
              return report("blocked", "invalid_project", "Select a standard PA project with a source checkout in Toolsmith settings.");
            }
            if (!threadId) return report("blocked", "no_thread", "Run the check from a BB thread.");
            stage = "thread";
            const thread = await bb.sdk.threads.get({ threadId, signal });
            projectId = thread.projectId ?? undefined;
            environmentId = thread.environmentId ?? undefined;
            stage = "environment";
            const environment = environmentId ? await bb.sdk.environments.get({ environmentId, signal }) : undefined;
            environmentProviderId = environment?.environmentProviderId;
            const handoff = (reason: string) => report("handoff", reason,
              "Follow /pa-toolsmith to hand off confirmed PA coding once to a visible worker in a fresh PA worktree.");
            if (projectId !== paProjectId) return handoff("other_project");
            if (!environment || environment.environmentProviderId !== "git-worktree") return handoff("outside_worktree");
            const source = project.sources.find((entry) => entry.hostId === environment.hostId);
            if (environment.projectId !== paProjectId || environment.status !== "ready" || environment.lifecycle.phase !== "active" ||
              !environment.managed || !environment.isGitRepo || !environment.isWorktree ||
              !environment.path || !environment.hostId || !source || !cwd) {
              return report("blocked", "unverified_environment", "Check this thread's BB environment and run preflight from the intended worktree.");
            }
            stage = "host";
            const host = bb.hosts.experimental_client({ contract: deliveryContract });
            const evidence = await host.call("inspectWorktree", { source: source.path, checkout: environment.path, cwd }, {
              hostId: environment.hostId, signal, timeoutMs: 12_000,
            });
            if (evidence === "verified") {
              return report("implement", evidence, "Use this PA worktree and claim the affected plugins before editing.");
            }
            if (evidence === "cwd_mismatch") return handoff(evidence);
            if (evidence === "git_unavailable") bb.log.warn("preflight host Git read failed");
            return report("blocked", evidence, "Verify the current directory, project source, and Git worktree on the BB host before editing.");
          } catch {
            if (signal?.aborted) throw fail("Toolsmith preflight cancelled.", "cancelled");
            bb.log.warn(`preflight ${stage} failed`);
            return report("blocked", "preflight_unavailable", "Check the BB thread, environment, and bounded Toolsmith logs before editing.");
          }
        },
      }),
      "check-delivery": cliCommand({
        summary: "Verify a thread's scoped commits against live origin/main before handoff or archive",
        options: {
          thread: { type: "string", description: "Affected thread ID; defaults to the calling thread" },
          "checkout-environment": { type: "string", description: "Exact PA development environment ID when work happened outside the thread's own checkout" },
          base: { type: "string", description: "Full hash of the parent of the first scoped commit" },
          head: { type: "string", description: "Full hash of the last scoped commit" },
          "publication-hold": { type: "boolean", description: "Report an explicit publication hold on outstanding work" },
          json: { type: "boolean", description: "Emit machine-readable result" },
        },
        async run(input, { signal, threadId: callerId }) {
          const threadId = input.options.thread ?? callerId;
          let checkout: string | null = null;
          let stage: "thread_unavailable" | "checkout_unavailable" | "host_unavailable" = "thread_unavailable";
          const report = (status: "published" | "pending" | "unavailable", reason: keyof typeof deliveryAdvice,
            evidence: { remoteTip?: string; unmatched?: string[] } = {}) => {
            const publicationHold = Boolean(input.options["publication-hold"]);
            const message = publicationHold && status !== "published"
              ? `Publication is on hold. ${deliveryAdvice[reason]}` : deliveryAdvice[reason];
            const result = { status, reason, threadId: threadId ?? null, checkout, destination, publicationHold,
              ...(evidence.remoteTip ? { remoteTip: evidence.remoteTip } : {}),
              ...(evidence.unmatched ? { unmatched: evidence.unmatched } : {}), message };
            return {
              exitCode: status === "published" ? 0 : status === "pending" ? 1 : 2,
              stdout: input.options.json ? JSON.stringify(result) : [
                `${status}: thread ${threadId ?? "(unspecified)"} · checkout ${checkout ?? "(unavailable)"} → ${destination}`,
                message, ...(evidence.unmatched ?? []),
              ].join("\n"),
            };
          };
          if (!threadId || !/^thr_[a-z0-9]+$/.test(threadId)) return report("unavailable", stage);
          try {
            const { project: projectId } = await settings.get();
            const thread = await bb.sdk.threads.get({ threadId, signal });
            if (!projectId) return report("unavailable", stage);
            stage = "checkout_unavailable";
            const override = input.options["checkout-environment"];
            const environmentId = override ?? thread.environmentId;
            if (!environmentId || (!override && thread.projectId !== projectId)) return report("unavailable", stage);
            const environment = await bb.sdk.environments.get({ environmentId, signal });
            if (environment.projectId !== projectId) return report("unavailable", stage);
            checkout = environment.path;
            if (!checkout || !environment.hostId) return report("unavailable", stage);
            const { base, head } = input.options;
            if (!base || !head || !commitId.test(base) || !commitId.test(head)) return report("unavailable", "invalid_scope");
            stage = "host_unavailable";
            const host = bb.hosts.experimental_client({ contract: deliveryContract });
            const result = await host.call("checkDelivery", { checkout, base, head }, {
              hostId: environment.hostId, signal, timeoutMs: 20_000,
            });
            if (result.status === "unavailable" && result.reason !== "invalid_scope") {
              bb.log.warn(`check-delivery ${result.reason}`);
            }
            return report(result.status, result.reason, result);
          } catch {
            if (!signal?.aborted) bb.log.warn(`check-delivery ${stage}`);
            return report("unavailable", stage);
          }
        },
      }),
      claim: cliCommand({
        summary: "Claim ownership of one or more plugins (existing or new) before editing their source",
        positionals: [{ name: "plugins", description: "Plugin directory names under plugins/", required: true, variadic: true }],
        options: { json: { type: "boolean", description: "Emit machine-readable result" } },
        async run(input, { signal, threadId }) {
          if (!threadId) throw fail("A claim must come from a BB thread.", "no_thread");
          const names = [...new Set(input.positionals.plugins)];
          const invalid = names.filter((name) => !pluginName.test(name));
          if (!names.length || invalid.length) throw fail("Plugin names must be lowercase letters, digits and hyphens.", "invalid_plugin", "Use the directory name under plugins/.");
          try {
            return await serialized(async () => {
              const { claims, queue, completion } = await loadOwnership(signal);
              const taken = names.filter((name) => claims[name] && claims[name].thread !== threadId);
              if (taken.length) {
                const existing = queue.find((request) => request.thread === threadId);
                const sameRequest = existing?.plugins.length === names.length && names.every((name) => existing.plugins.includes(name));
                const waiting = sameRequest ? queue : [...queue.filter((request) => request.thread !== threadId), { thread: threadId, plugins: names }];
                await bb.storage.kv.set(stateKey, { claims, queue: waiting, completion });
                throw fail(`Already claimed: ${taken.map((name) => `${name} by ${claims[name].thread}`).join(", ")}.`, "claimed",
                  "Request queued. Research and plan only, then retry the claim when the plugins are free.");
              }
              const at = new Date().toISOString();
              for (const name of names) claims[name] = claims[name] ?? { thread: threadId, at };
              await bb.storage.kv.set(stateKey, { claims, queue: queue.filter((request) => request.thread !== threadId), completion });
              return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ status: "claimed", plugins: names }) : `Claimed ${names.join(", ")}.` };
            });
          } catch (error) {
            if (error instanceof PluginCliError) throw error;
            if (signal?.aborted) throw new PluginCliError("Claim cancelled.", { code: "cancelled" });
            bb.log.warn("claim failed");
            throw fail("Could not record the claim.", "claim_unavailable", "Do not edit plugin source without a recorded claim.");
          }
        },
      }),
      release: cliCommand({
        summary: "Release this thread's plugin claims, or only the named plugins",
        positionals: [{ name: "plugins", description: "Plugins to release; default all of this thread's claims", variadic: true }],
        options: {
          json: { type: "boolean", description: "Emit machine-readable result" },
          completed: { type: "boolean", description: "Record the handoff as complete for review when releasing all claims" },
        },
        async run(input, { signal, threadId }) {
          if (!threadId) throw fail("A release must come from a BB thread.", "no_thread");
          if (input.options.completed && input.positionals.plugins.length) {
            throw fail("Release all claims to record completion.", "partial_completion");
          }
          try {
            return await serialized(async () => {
              const { claims, queue, completion } = await loadOwnership(signal);
              const named = input.positionals.plugins.length ? input.positionals.plugins : undefined;
              const released = Object.keys(claims).filter((name) => claims[name].thread === threadId && (!named || named.includes(name)));
              for (const name of released) delete claims[name];
              const waiting = queue.filter((request) => request.thread !== threadId ||
                (named && !request.plugins.some((plugin) => named.includes(plugin))));
              if (!Object.values(claims).some(({ thread }) => thread === threadId) &&
                (released.length || waiting.length !== queue.length)) {
                completion[threadId] = input.options.completed && released.length ? released : null;
              }
              await bb.storage.kv.set(stateKey, { claims, queue: waiting, completion });
              return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ status: "released", plugins: released }) : `Released ${released.join(", ") || "nothing"}.` };
            });
          } catch {
            if (signal?.aborted) throw new PluginCliError("Release cancelled.", { code: "cancelled" });
            bb.log.warn("release failed");
            throw fail("Could not release the claim.", "release_unavailable");
          }
        },
      }),
      status: cliCommand({
        summary: "Check the target project and report other work without blocking a new handoff (read-only)",
        options: { json: { type: "boolean", description: "Emit machine-readable status" } },
        async run(input, { signal, threadId: callerId }) {
          let stage = "settings";
          try {
            const { project: projectId } = await settings.get();
            const output = (status: string, message: string, details: { projectId?: string; otherThreads?: string[]; claims?: { plugin: string; thread: string }[] } = {}) => ({
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify({ status, ...details }) : message,
            });
            if (!projectId) return output("unconfigured", "Select the PA development project in Toolsmith settings.");

            stage = "project";
            const project = await bb.sdk.projects.get({ projectId, signal });
            if (project.kind !== "standard" || project.sources.length === 0) {
              return output("invalid_project", "Select a standard PA project with a checkout in Toolsmith settings.");
            }

            stage = "claims";
            const claims = claimList((await loadOwnership(signal)).claims);

            stage = "thread-list";
            const otherThreads = new Set<string>();
            for (let page = 0; page < maxPages; page++) {
              const threads = await bb.sdk.threads.list({
                projectId, archived: false, includeHidden: true,
                limit: pageSize, offset: page * pageSize, signal,
              });
              for (const { id, status, activity } of threads) {
                if (id !== callerId && ((status !== "idle" && status !== "error") ||
                  Object.values(activity).some((count) => count > 0))) otherThreads.add(id);
              }
              if (threads.length < pageSize) return output("ready", otherThreads.size
                ? `Target is ready for another handoff. Other work is present: ${[...otherThreads].join(", ")}. Research and planning may proceed; implementation is single-threaded per plugin, so claim your target plugin with bb toolsmith claim before editing and stop if it is refused. This check is not a reservation.`
                : `No running work found in ${projectId}. This check is not a reservation.`,
                { projectId, otherThreads: [...otherThreads], claims });
            }
            return output("incomplete", "Could not check every PA thread. Do not start toolsmithing from this result.", { projectId, otherThreads: [...otherThreads], claims });
          } catch {
            if (signal?.aborted) throw new PluginCliError("Toolsmith status check cancelled.", { code: "cancelled" });
            bb.log.warn(`status ${stage} failed`);
            throw new PluginCliError("Could not check Toolsmith readiness.", {
              code: "status_unavailable",
              hint: "Check the configured project and bounded Toolsmith plugin logs. Do not start work on an unchecked target.",
            });
          }
        },
      }),
    },
  }));
  try {
    selectedProject = (await settings.get()).project || undefined;
  } catch {
    bb.log.warn("delivery guidance settings unavailable");
  }
  settings.onChange(({ project }) => { selectedProject = project || undefined; });
}
