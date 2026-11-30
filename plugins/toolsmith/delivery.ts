import { execFile } from "node:child_process";
import { z } from "zod";

export const destination = "origin/main";
export const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const deliveryInput = z.object({
  checkout: z.string().min(1),
  base: z.string().regex(commitId),
  head: z.string().regex(commitId),
}).strict();

export const deliveryResult = z.object({
  status: z.enum(["published", "pending", "unavailable"]),
  reason: z.enum([
    "verified", "invalid_scope", "checkout_unavailable", "remote_unavailable",
    "missing_remote_tip", "unmatched_commits", "tip_differs", "git_unavailable",
  ]),
  remoteTip: z.string().regex(commitId).optional(),
  unmatched: z.array(z.string().regex(commitId)).max(100).optional(),
}).strict();

type Result = z.infer<typeof deliveryResult>;

export async function checkDelivery(
  { checkout, base, head }: z.infer<typeof deliveryInput>,
  signal: AbortSignal,
): Promise<Result> {
  let reason: Result["reason"] = "checkout_unavailable";
  let remoteTip: string | undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const git = (args: string[], allowed = [0]) => new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    // The environment may inherit Git overrides from the daemon's own checkout.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    execFile("git", ["--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false",
      "-c", "credential.interactive=false", "-c", "protocol.ext.allow=never", ...args], {
      cwd: checkout, signal: deadline, timeout: 5_000, maxBuffer: 512_000,
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
    }, (error, stdout) => {
      const code = error ? error.code : 0;
      if (typeof code === "number" && allowed.includes(code)) resolve({ code, stdout });
      else reject(new Error("Git read failed"));
    });
  });
  try {
    if ((await git(["rev-parse", "--show-prefix"])).stdout !== "\n" ||
      (await git(["rev-parse", "--is-shallow-repository"])).stdout.trim() !== "false") {
      return { status: "unavailable", reason };
    }

    reason = "invalid_scope";
    for (const id of [base, head]) {
      if ((await git(["cat-file", "-t", id])).stdout.trim() !== "commit") return { status: "unavailable", reason };
    }
    // Require a nonempty, contiguous linear range. The caller attributes the range to
    // the thread. In particular, do not assume everything on a shared HEAD belongs to it.
    const range = `${base}..${head}`;
    const parents = (await git(["rev-list", "--parents", "--max-count=101", range, "--"])).stdout.trim().split("\n");
    if (parents.length > 100 || parents.some((row) => row.split(" ").length !== 2) ||
      parents.at(-1)?.split(" ")[1] !== base) return { status: "unavailable", reason };

    reason = "remote_unavailable";
    const ref = "refs/heads/main";
    const remote = (await git(["ls-remote", "--exit-code", "--refs", "origin", ref])).stdout.trim().split("\t");
    if (remote.length !== 2 || !commitId.test(remote[0]) || remote[1] !== ref) return { status: "unavailable", reason };
    remoteTip = remote[0];

    reason = "missing_remote_tip";
    if ((await git(["cat-file", "-t", remoteTip])).stdout.trim() !== "commit") return { status: "unavailable", reason, remoteTip };

    reason = "git_unavailable";
    const commits = new Set(parents.map((row) => row.split(" ")[0]));
    const cherry = await git(["cherry", remoteTip, head, base]);
    const unmatched: string[] = [];
    for (const line of cherry.stdout.trim().split("\n").filter(Boolean)) {
      const [marker, id] = line.split(" ");
      if (!commits.has(id) || (marker !== "+" && marker !== "-")) return { status: "unavailable", reason, remoteTip };
      if (marker === "+") unmatched.push(id);
    }

    // Patch equivalence alone can survive a later revert or ignore whitespace.
    // Check the final tracked path contents and modes at the observed remote tip.
    const paths = new Set<string>();
    for (const row of parents) {
      const [commit, parent] = row.split(" ");
      const names = await git(["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", parent, commit, "--"]);
      for (const path of names.stdout.split("\0").filter(Boolean)) paths.add(path);
    }
    const touched = [...paths];
    if (!touched.length || touched.length > 500 || touched.some((path) => path.includes("\ufffd")) ||
      Buffer.byteLength(touched.join("\0")) > 60_000) return { status: "unavailable", reason, remoteTip };
    const diff = await git(["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
      head, remoteTip, "--", ...touched.map((path) => `:(literal)${path}`)], [0, 1]);
    if (unmatched.length) return {
      status: diff.code ? "pending" : "unavailable", reason: "unmatched_commits", remoteTip, unmatched,
    };
    if (diff.code) return { status: "unavailable", reason: "tip_differs", remoteTip };
    return { status: "published", reason: "verified", remoteTip };
  } catch {
    signal.throwIfAborted();
    return { status: "unavailable", reason, remoteTip };
  }
}
