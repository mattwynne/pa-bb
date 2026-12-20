import assert from "node:assert/strict";
import { test } from "node:test";
import type { BbPluginApi, ExperimentalPluginRpcCaller, ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import type { rpcContract } from "./contract.ts";
import toolsmith from "./server.ts";

function host({ projectId = "proj_test", callerId = undefined as string | undefined, project = { kind: "standard", sources: [{}] } as { kind: string; sources: object[] },
  list = (_: { offset: number }) => [] as { id: string; status: string; activity: object; title?: string; updatedAt?: number; queuedWork?: string }[],
  alive = new Set<string>(["thr_a", "thr_b"]), store = new Map<string, unknown>(),
  delivery = async () => ({ status: "published", reason: "verified" }) as object,
  worktree = async () => "verified", environment = {} as Record<string, unknown> } = {}) {
  const logs: string[] = [];
  const reads: object[] = [];
  const archived = new Set<string>();
  const threadStates = new Map<string, { status?: string; queuedWork?: string; deletedAt?: number }>();
  const exactLookup = { beforeRead() {} };
  let listWork: (() => Promise<unknown>) | undefined;
  let inboxZeroCompletion: ((input: unknown, caller?: ExperimentalPluginRpcCaller) => Promise<unknown>) | undefined;
  let command: Parameters<BbPluginApi["cli"]["register"]>[0] | undefined;
  let contribute: Parameters<BbPluginApi["agents"]["contributeInstructions"]>[0] | undefined;
  const ready = toolsmith({
    settings: { define: () => ({ get: async () => ({ project: projectId }), onChange: () => undefined }) },
    cli: { register: (registration: typeof command) => { command = registration; } },
    agents: { contributeInstructions: (handler: typeof contribute) => { contribute = handler; } },
    hosts: { experimental_client: () => ({ call: async (method: string, input: object, options: { hostId: string }) => {
      reads.push({ input, hostId: options.hostId });
      return method === "inspectWorktree" ? worktree() : delivery();
    } }) },
    rpc: { register: (contract: typeof rpcContract, handlers: ExperimentalPluginRpcHandlersWithContext<typeof rpcContract>) => {
      const context = (caller: ExperimentalPluginRpcCaller) => ({
        experimental_caller: caller, experimental_signal: new AbortController().signal,
      });
      listWork = async () => handlers.listWork({}, context({ kind: "client" }));
      inboxZeroCompletion = async (input, caller = { kind: "plugin", pluginId: "inbox-zero" }) => {
        const parsed = await contract.inboxZeroCompletion.input["~standard"].validate(input);
        if (parsed.issues) throw new Error("Invalid RPC input");
        return handlers.inboxZeroCompletion(parsed.value, context(caller));
      };
    } },
    storage: { kv: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)); } } },
    log: { warn: (message: string) => logs.push(message) },
    sdk: {
      projects: { get: async () => project },
      environments: { get: async ({ environmentId }: { environmentId: string }) => ({
        path: "/synthetic/checkout", hostId: "host_synthetic",
        projectId: environmentId === "env_elsewhere" ? "proj_elsewhere" : projectId,
        status: "ready", lifecycle: { phase: "active" }, managed: true, isGitRepo: true, isWorktree: true,
        ...environment,
      }) },
      threads: { get: async ({ threadId }: { threadId: string }) => ({
        projectId: threadId === "thr_external" ? "proj_elsewhere" : projectId,
        environmentId: threadId === "thr_b" ? "env_b" : threadId === "thr_external" ? "env_elsewhere" : null,
      }), list: async (input: { offset: number; threadIds?: string[]; archived?: boolean }) => {
        if (input.threadIds) {
          exactLookup.beforeRead();
          return input.threadIds
            .filter((id) => alive.has(id) && (input.archived === undefined || input.archived === archived.has(id)))
            .map((id) => ({ id, title: `Thread ${id}`, status: "idle", activity: {}, deletedAt: null, ...threadStates.get(id) }));
        }
        reads.push(input); return list(input);
      } },
    },
  } as unknown as BbPluginApi);
  assert.ok(command);
  assert.ok(listWork);
  assert.ok(inboxZeroCompletion);
  assert.ok(contribute);
  const registered = command;
  const agentInstructions = contribute;
  const as = (threadId: string | undefined, ...args: string[]) => registered.run(args, {
    threadId, cwd: "/synthetic/checkout", signal: new AbortController().signal,
  });
  return { logs, reads, alive, archived, threadStates, exactLookup, store, as, listWork, inboxZeroCompletion, run: () => as(callerId, "status", "--json"),
    instructions: async (id: string) => {
      await ready;
      return agentInstructions({ threadId: "thr_test", projectId: id });
    } };
}

const idle = { id: "thr_idle", status: "idle", activity: {} };
const fullPage = Array.from({ length: 50 }, () => idle);

test("returns the selected project and checks hidden work", async () => {
  const { run, reads } = host();
  const result = await run();
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout!), { status: "ready", projectId: "proj_test", otherThreads: [], claims: [] });
  assert.equal(reads.length, 1);
  assert.deepEqual({ ...reads[0], signal: undefined }, { projectId: "proj_test", archived: false, includeHidden: true, limit: 50, offset: 0, signal: undefined });
});

test("refuses unconfigured and non-source projects without checking threads", async () => {
  for (const [instance, status] of [
    [host({ projectId: "" }), "unconfigured"],
    [host({ project: { kind: "standard", sources: [] } }), "invalid_project"],
    [host({ project: { kind: "personal", sources: [{}] } }), "invalid_project"],
  ] as const) {
    assert.deepEqual(JSON.parse((await instance.run()).stdout!), { status });
    assert.deepEqual(instance.reads, []);
  }
});

test("accepts handoffs with active, pending, and background work, reporting later-page owners", async () => {
  for (const blocker of [
    { ...idle, status: "active" },
    { ...idle, status: "pending" },
    { ...idle, activity: { activeBackgroundCommandCount: 1 } },
  ]) {
    const { run } = host({ list: ({ offset }) => offset === 0 ? fullPage : [blocker] });
    assert.deepEqual(JSON.parse((await run()).stdout!), { status: "ready", projectId: "proj_test", otherThreads: [blocker.id], claims: [] });
  }
});

test("the asking thread itself does not count as another worker", async () => {
  const { run } = host({ callerId: idle.id, list: () => [{ ...idle, status: "active" }] });
  assert.deepEqual(JSON.parse((await run()).stdout!), { status: "ready", projectId: "proj_test", otherThreads: [], claims: [] });
});

test("never reports ready if the scan is incomplete", async () => {
  const { run, reads } = host({ list: () => fullPage });
  assert.equal(JSON.parse((await run()).stdout!).status, "incomplete");
  assert.equal(reads.length, 10);
});

test("running work does not short-circuit an incomplete scan", async () => {
  const { run, reads } = host({ list: () => [{ ...idle, status: "active" }, ...fullPage.slice(1)] });
  assert.deepEqual(JSON.parse((await run()).stdout!), { status: "incomplete", projectId: "proj_test", otherThreads: [idle.id], claims: [] });
  assert.equal(reads.length, 10);
});

test("SDK failures are reported without leaking raw messages", async () => {
  const { run, logs } = host({ list: () => { throw new Error("PRIVATE_CONTENT and SECRET_TOKEN"); } });
  const result = await run();
  assert.notEqual(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout!).error.code, "status_unavailable");
  assert.deepEqual(logs, ["status thread-list failed"]);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}\n${logs}`, /PRIVATE_CONTENT|SECRET_TOKEN/);
});

const parse = async (result: { stdout?: string } | Promise<{ stdout?: string }>) => JSON.parse((await result).stdout!);

test("scopes delivery guidance to the configured project and checks the affected thread on its machine", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const { as, reads, instructions } = host({ delivery: async () => ({
    status: "pending", reason: "unmatched_commits", unmatched: [head],
  }) });
  assert.match((await instructions("proj_elsewhere"))!, /another BB project.*preflight --json.*before spawning/);
  assert.match((await instructions("proj_elsewhere"))!, /--checkout-environment/);
  assert.match((await instructions("proj_test"))!, /preflight --json.*claim the affected plugins/);
  assert.match((await instructions("proj_test"))!, /before agent-driven archive/);
  const result = await as("thr_a", "check-delivery", "--thread", "thr_b",
    "--base", base, "--head", head, "--publication-hold", "--json");
  assert.equal(result.exitCode, 1);
  const { message, ...evidence } = await parse(result);
  assert.deepEqual(evidence, {
    status: "pending", reason: "unmatched_commits", threadId: "thr_b", checkout: "/synthetic/checkout",
    destination: "origin/main", publicationHold: true, unmatched: [head],
  });
  assert.match(message, /Publication is on hold/);
  assert.deepEqual(reads, [{ input: { checkout: "/synthetic/checkout", base, head }, hostId: "host_synthetic" }]);

  const args = ["check-delivery", "--thread", "thr_external", "--base", base, "--head", head, "--json"];
  assert.equal((await parse(as("thr_a", ...args))).reason, "checkout_unavailable");
  assert.equal((await parse(as("thr_a", ...args, "--checkout-environment", "env_elsewhere"))).reason, "checkout_unavailable");
  const crossProject = await parse(as("thr_a", ...args, "--checkout-environment", "env_b"));
  assert.equal(crossProject.status, "pending");
  assert.equal(crossProject.threadId, "thr_external");
  assert.equal(crossProject.checkout, "/synthetic/checkout");
});

test("routes the default checkout and other projects to a worker without reading Git on their hosts", async () => {
  const { as, reads, store } = host({ environment: { environmentProviderId: "local" } });
  const shared = await parse(as("thr_b", "preflight", "--json"));
  assert.equal(shared.action, "handoff");
  assert.equal(shared.reason, "outside_worktree");
  assert.equal(shared.paProjectId, "proj_test");
  const other = await parse(as("thr_external", "preflight", "--json"));
  assert.equal(other.action, "handoff");
  assert.equal(other.reason, "other_project");
  assert.equal(other.projectId, "proj_elsewhere");
  assert.deepEqual(reads, []);
  assert.equal(store.size, 0);
});

const worktreeFixture = {
  project: { kind: "standard", sources: [{ hostId: "host_synthetic", path: "/synthetic/source" }] },
  environment: { environmentProviderId: "git-worktree" },
};

test("uses the bound project source and verified worktree on the current environment host", async () => {
  const { as, reads, store } = host(worktreeFixture);
  const result = await parse(as("thr_b", "preflight", "--json"));
  assert.equal(result.action, "implement");
  assert.equal(result.environmentProviderId, "git-worktree");
  assert.deepEqual(reads, [{ input: {
    source: "/synthetic/source", checkout: "/synthetic/checkout", cwd: "/synthetic/checkout",
  }, hostId: "host_synthetic" }]);
  assert.equal(store.size, 0);
});

test("requires matching BB and Git project bindings and reports failures without sensitive data", async () => {
  const wrongProject = host({ ...worktreeFixture, environment: { ...worktreeFixture.environment, projectId: "proj_elsewhere" } });
  assert.equal((await parse(wrongProject.as("thr_b", "preflight", "--json"))).reason, "unverified_environment");
  assert.deepEqual(wrongProject.reads, []);

  const unrelatedGit = host({ ...worktreeFixture, worktree: async () => "repository_mismatch" });
  assert.equal((await parse(unrelatedGit.as("thr_b", "preflight", "--json"))).action, "blocked");

  const wrongCwd = host({ ...worktreeFixture, worktree: async () => "cwd_mismatch" });
  assert.equal((await parse(wrongCwd.as("thr_b", "preflight", "--json"))).action, "handoff");

  const unavailable = host({ ...worktreeFixture, worktree: async () => { throw new Error("PRIVATE_CONTENT SECRET_TOKEN"); } });
  const result = await unavailable.as("thr_b", "preflight", "--json");
  assert.equal((await parse(result)).reason, "preflight_unavailable");
  assert.deepEqual(unavailable.logs, ["preflight host failed"]);
  assert.doesNotMatch(JSON.stringify([result, unavailable.logs]), /PRIVATE_CONTENT|SECRET_TOKEN/);
});

test("reports unavailable scope or host without disclosing exception details", async () => {
  const { as, reads, logs } = host({ delivery: async () => { throw new Error("SECRET_TOKEN"); } });
  const missingScope = await as("thr_b", "check-delivery", "--json");
  assert.equal(missingScope.exitCode, 2);
  assert.equal((await parse(missingScope)).reason, "invalid_scope");
  assert.deepEqual(reads, []);
  const unavailable = await as("thr_b", "check-delivery",
    "--base", "a".repeat(40), "--head", "b".repeat(40), "--json");
  assert.equal(unavailable.exitCode, 2);
  assert.equal((await parse(unavailable)).reason, "host_unavailable");
  assert.deepEqual(logs, ["check-delivery host_unavailable"]);
  assert.doesNotMatch(JSON.stringify([unavailable, logs]), /SECRET_TOKEN/);
});

test("claims are exclusive per plugin, parallel across plugins, and idempotent for the owner", async () => {
  const { as } = host();
  assert.deepEqual(await parse(as("thr_a", "claim", "gtd", "--json")), { status: "claimed", plugins: ["gtd"] });
  assert.deepEqual(await parse(as("thr_a", "claim", "gtd", "--json")), { status: "claimed", plugins: ["gtd"] });
  assert.deepEqual(await parse(as("thr_b", "claim", "icloud", "--json")), { status: "claimed", plugins: ["icloud"] });
  const refused = await parse(as("thr_b", "claim", "gtd", "--json"));
  assert.equal(refused.error.code, "claimed");
  assert.match(refused.error.message, /gtd by thr_a/);
});

test("a multi-plugin claim is all-or-nothing", async () => {
  const { as, listWork } = host();
  await as("thr_a", "claim", "gtd");
  assert.equal((await parse(as("thr_b", "claim", "icloud", "gtd", "--json"))).error.code, "claimed");
  assert.deepEqual(await listWork(), {
    active: [{ thread: "thr_a", title: "Thread thr_a", plugins: ["gtd"] }],
    queue: [{ thread: "thr_b", title: "Thread thr_b", plugins: ["gtd", "icloud"], ready: false }],
    completed: [],
    completedPartial: false,
  });
});

test("the queue preserves request order on retry, marks released plugins ready and drops dead threads", async () => {
  const { as, alive, listWork, store } = host({ alive: new Set(["thr_a", "thr_b", "thr_c"]) });
  store.set("claims-v1", { gtd: { thread: "thr_a", at: "2026-11-23" } });
  await as("thr_b", "claim", "gtd", "icloud");
  await as("thr_c", "claim", "gtd");
  await as("thr_b", "claim", "icloud", "gtd");
  await as("thr_a", "release");
  const ready = await listWork() as { queue: { thread: string; ready: boolean }[] };
  assert.deepEqual(ready.queue.map(({ thread, ready }) => [thread, ready]), [["thr_b", true], ["thr_c", true]]);
  await as("thr_b", "claim", "gtd", "icloud");
  alive.delete("thr_c");
  assert.deepEqual(await listWork(), {
    active: [{ thread: "thr_b", title: "Thread thr_b", plugins: ["gtd", "icloud"] }],
    queue: [],
    completed: [],
    completedPartial: false,
  });
});

test("release cancels that thread's queued request and preserves the owner's claim", async () => {
  const { as, listWork } = host();
  await as("thr_a", "claim", "gtd");
  await as("thr_b", "claim", "gtd");
  await as("thr_b", "release");
  assert.deepEqual(await listWork(), {
    active: [{ thread: "thr_a", title: "Thread thr_a", plugins: ["gtd"] }],
    queue: [],
    completed: [],
    completedPartial: false,
  });
});

test("completed handoffs survive reopening the view and disappear on archive or reclaim", async () => {
  const { as, alive, listWork } = host();
  await as("thr_a", "claim", "gtd", "obsidian");
  assert.equal((await parse(as("thr_a", "release", "gtd", "--completed", "--json"))).error.code, "partial_completion");
  await as("thr_a", "release", "--completed");
  const completed = [{ thread: "thr_a", title: "Thread thr_a", plugins: ["gtd", "obsidian"], recorded: true }];
  assert.deepEqual(await listWork(), { active: [], queue: [], completed, completedPartial: false });
  alive.delete("thr_a");
  assert.deepEqual(await listWork(), { active: [], queue: [], completed: [], completedPartial: false });
  alive.add("thr_a");
  assert.deepEqual(await listWork(), { active: [], queue: [], completed, completedPartial: false });
  await as("thr_a", "claim", "gtd");
  await as("thr_a", "release");
  assert.deepEqual(await listWork(), { active: [], queue: [], completed: [], completedPartial: false });
});

test("earlier idle Toolsmith handoffs are marked unconfirmed and stopped or pending work stays out", async () => {
  const { as, listWork, reads } = host({
    list: () => [
      { ...idle, id: "thr_a", title: "Toolsmith: Stopped" },
      { ...idle, id: "thr_legacy", title: "Toolsmith: Earlier handoff", updatedAt: 10 },
      { ...idle, id: "thr_queued", title: "Toolsmith: Waiting", queuedWork: "waiting" },
      { ...idle, id: "thr_other", title: "Normal thread" },
    ],
  });
  await as("thr_a", "claim", "gtd");
  await as("thr_a", "release");
  assert.deepEqual(await listWork(), {
    active: [], queue: [], completedPartial: false,
    completed: [{ thread: "thr_legacy", title: "Toolsmith: Earlier handoff", plugins: [], recorded: false }],
  });
  assert.deepEqual({ ...reads[0], signal: undefined }, {
    projectId: "proj_test", archived: false, hasParent: true, limit: 50, offset: 0, signal: undefined,
  });
});

test("completion lookup failures are distinguishable and suppress private data", async () => {
  const { listWork, logs } = host({ list: () => { throw new Error("PRIVATE_CONTENT and SECRET_TOKEN"); } });
  await assert.rejects(listWork(), { message: "Could not load Toolsmith threads." });
  assert.deepEqual(logs, ["listWork completion read failed"]);
});

test("Inbox Zero can read the exact completed release after the worker was archived before its first poll", async () => {
  const { as, archived, inboxZeroCompletion, listWork, store } = host();
  assert.equal((await as("thr_a", "claim", "inbox-zero")).exitCode, 0);
  assert.equal((await as("thr_a", "release", "--completed")).exitCode, 0);
  archived.add("thr_a");
  const ownership = structuredClone(store.get("ownership-v2"));

  assert.deepEqual(await listWork(), { active: [], queue: [], completed: [], completedPartial: false });
  assert.deepEqual(await inboxZeroCompletion({ threadId: "thr_a" }), { completed: true });
  assert.deepEqual(await inboxZeroCompletion({ threadId: "thr_b" }), { completed: false });
  assert.deepEqual(store.get("ownership-v2"), ownership);
});

test("Inbox Zero completion excludes ordinary releases, other plugins and invalid workers", async () => {
  const { as, alive, inboxZeroCompletion, threadStates } = host();
  const input = { threadId: "thr_a" };
  await as("thr_a", "claim", "inbox-zero");
  await as("thr_a", "release");
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });

  await as("thr_a", "claim", "gtd");
  await as("thr_a", "release", "--completed");
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });
  assert.deepEqual(await inboxZeroCompletion({ threadId: "invalid" }), { completed: false });

  await as("thr_a", "claim", "inbox-zero");
  await as("thr_a", "release", "--completed");
  threadStates.set("thr_a", { deletedAt: 1 });
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });
  alive.delete("thr_a");
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });
});

test("a recorded Inbox Zero release does not count while its worker is active or queued", async () => {
  const { as, inboxZeroCompletion, threadStates } = host();
  const input = { threadId: "thr_a" };
  await as("thr_a", "claim", "inbox-zero");
  await as("thr_a", "release", "--completed");
  threadStates.set("thr_a", { status: "active" });
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });
  threadStates.set("thr_a", { queuedWork: "waiting" });
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });
  threadStates.delete("thr_a");
  assert.deepEqual(await inboxZeroCompletion(input), { completed: true });

  await as("thr_b", "claim", "gtd");
  assert.notEqual((await as("thr_a", "claim", "gtd")).exitCode, 0);
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });
  await as("thr_b", "release");
  await as("thr_a", "claim", "gtd");
  assert.deepEqual(await inboxZeroCompletion(input), { completed: false });
});

test("Inbox Zero completion validates the input and refuses any other caller before reading", async () => {
  const { inboxZeroCompletion, logs, store } = host();
  store.get = () => { throw new Error("UNEXPECTED_READ"); };
  for (const input of [{}, { threadId: 42 }, { threadId: "thr_a", pluginId: "inbox-zero" }]) {
    await assert.rejects(inboxZeroCompletion(input), { message: "Invalid RPC input" });
  }
  for (const caller of [{ kind: "client" }, { kind: "plugin", pluginId: "gtd" }] as const) {
    await assert.rejects(inboxZeroCompletion({ threadId: "thr_a" }, caller), { code: "forbidden" });
  }
  assert.deepEqual(logs, []);
});

test("Inbox Zero completion reports unavailable reads without exposing private data", async () => {
  const { as, inboxZeroCompletion, exactLookup, logs, store } = host();
  await as("thr_a", "claim", "inbox-zero");
  await as("thr_a", "release", "--completed");
  const failRead = () => { throw new Error("PRIVATE_CONTENT and SECRET_TOKEN"); };
  const input = { threadId: "thr_a" };
  const error = { message: "Could not read the Inbox Zero completion receipt." };
  exactLookup.beforeRead = failRead;
  await assert.rejects(inboxZeroCompletion(input), error);
  store.get = failRead;
  await assert.rejects(inboxZeroCompletion(input), error);
  assert.deepEqual(logs, ["inboxZeroCompletion thread read failed", "inboxZeroCompletion ownership read failed"]);
});

test("the panel read logs a bounded diagnostic and returns a safe error", async () => {
  const { listWork, store, logs } = host();
  store.get = () => { throw new Error("PRIVATE_CONTENT and SECRET_TOKEN"); };
  await assert.rejects(listWork(), { message: "Could not load Toolsmith threads." });
  assert.deepEqual(logs, ["listWork ownership read failed"]);
});

test("concurrent claims for one plugin have a single winner", async () => {
  const { as } = host();
  const results = await Promise.all([as("thr_a", "claim", "new-plugin", "--json"), as("thr_b", "claim", "new-plugin", "--json")]);
  assert.equal(results.filter((result) => result.exitCode === 0).length, 1);
});

test("release frees a plugin, only for its owner", async () => {
  const { as } = host();
  await as("thr_a", "claim", "gtd", "fastmail");
  assert.deepEqual(await parse(as("thr_b", "release", "gtd", "--json")), { status: "released", plugins: [] });
  assert.deepEqual(await parse(as("thr_a", "release", "gtd", "--json")), { status: "released", plugins: ["gtd"] });
  assert.equal((await parse(as("thr_b", "claim", "gtd", "--json"))).status, "claimed");
  assert.deepEqual(await parse(as("thr_a", "release", "--json")), { status: "released", plugins: ["fastmail"] });
});

test("a claim held by an archived or missing thread is dropped", async () => {
  const { as, alive } = host();
  await as("thr_a", "claim", "gtd");
  alive.delete("thr_a");
  assert.equal((await parse(as("thr_b", "claim", "gtd", "--json"))).status, "claimed");
});

test("claims need a thread and a valid plugin name", async () => {
  const { as } = host();
  assert.equal((await parse(as(undefined, "claim", "gtd", "--json"))).error.code, "no_thread");
  for (const bad of ["../x", "Gtd", "a b", ""]) assert.equal((await parse(as("thr_a", "claim", bad, "--json"))).error.code, "invalid_plugin");
});

test("status reports live claims and omits dead ones", async () => {
  const { as, alive } = host({ callerId: "thr_b" });
  await as("thr_a", "claim", "gtd");
  await as("thr_b", "claim", "icloud");
  const status = async () => JSON.parse((await as("thr_b", "status", "--json")).stdout!);
  assert.deepEqual((await status()).claims, [{ plugin: "gtd", thread: "thr_a" }, { plugin: "icloud", thread: "thr_b" }]);
  alive.delete("thr_a");
  assert.deepEqual((await status()).claims, [{ plugin: "icloud", thread: "thr_b" }]);
});

test("storage failures during a claim are reported without leaking raw messages", async () => {
  const { as, store, logs } = host();
  store.get = () => { throw new Error("SECRET_TOKEN"); };
  const result = await as("thr_a", "claim", "gtd", "--json");
  assert.notEqual(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout!).error.code, "claim_unavailable");
  assert.doesNotMatch(`${result.stdout}${logs}`, /SECRET_TOKEN/);
});
