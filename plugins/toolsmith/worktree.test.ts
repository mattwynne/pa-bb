import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectWorktree } from "./worktree.ts";

test("verifies a linked worktree against its actual project Git repository and invoking directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "toolsmith-worktree-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const source = join(root, "source");
  const checkout = join(root, "linked");
  const unrelated = join(root, "unrelated");
  const unrelatedWorktree = join(root, "other", "linked");
  for (const repo of [source, unrelated]) {
    git(root, "init", "-b", "main", repo);
    git(repo, "-c", "user.email=fixture@example.test", "-c", "user.name=Fixture",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial fixture");
  }
  git(source, "worktree", "add", "--detach", checkout);
  await mkdir(join(root, "other"));
  git(unrelated, "worktree", "add", "--detach", unrelatedWorktree);
  const subdir = join(checkout, "subdir");
  await mkdir(subdir);

  const inspect = (checkout: string, cwd = checkout) => inspectWorktree({ source, checkout, cwd }, AbortSignal.timeout(5_000));
  assert.equal(await inspect(checkout, subdir), "verified");
  assert.equal(await inspect(source), "repository_mismatch");
  assert.equal(await inspect(unrelatedWorktree), "repository_mismatch");
  assert.equal(await inspect(checkout, source), "cwd_mismatch");
  assert.equal(await inspect(checkout, root), "cwd_mismatch");
  assert.equal(await inspect(join(root, "missing")), "git_unavailable");
});
