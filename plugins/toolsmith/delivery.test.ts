import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkDelivery } from "./delivery.ts";

function repository(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "toolsmith-delivery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "shared");
  const other = join(root, "publish");
  const remote = join(root, "origin.git");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.email=synthetic@example.invalid", "-c", "user.name=Synthetic",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (cwd: string, name: string, contents = name) => {
    writeFileSync(join(cwd, name), contents);
    git(cwd, "add", "--", name);
    git(cwd, "commit", "-m", name);
    return git(cwd, "rev-parse", "HEAD");
  };
  git(root, "init", "--bare", "--initial-branch=main", remote);
  git(root, "clone", remote, checkout);
  const base = commit(checkout, "base.txt");
  git(checkout, "push", "origin", "main");
  git(root, "clone", remote, other);
  const check = (head: string, start = base) => checkDelivery({
    checkout, base: start, head,
  }, new AbortController().signal);
  return { checkout, other, git, commit, base, check };
}

test("detects four pending commits, then verifies their rebased delivery despite raw ahead", async (t) => {
  const { checkout, other, git, commit, base, check } = repository(t);
  const commits = Array.from({ length: 4 }, (_, i) => commit(checkout, `scope-${i}.txt`));
  const head = commits[3];
  const independent = commit(other, "independent.txt");
  git(other, "push", "origin", "main");
  assert.deepEqual(await check(head), {
    status: "unavailable", reason: "missing_remote_tip", remoteTip: independent,
  });
  git(checkout, "fetch", "origin", "main");
  const pending = await check(head);
  assert.equal(pending.status, "pending");
  assert.deepEqual(new Set(pending.unmatched), new Set(commits));
  assert.equal(git(checkout, "rev-list", "--left-right", "--count", "HEAD...origin/main"), "4\t1");

  git(other, "fetch", checkout, "main");
  git(other, "switch", "--detach", "FETCH_HEAD");
  git(other, "rebase", "--onto", independent, base);
  git(other, "push", "origin", "HEAD:main");
  git(checkout, "fetch", "origin", "main");
  assert.equal(git(checkout, "rev-list", "--left-right", "--count", "HEAD...origin/main"), "4\t5");
  assert.notEqual(git(checkout, "rev-parse", "origin/main"), head);
  const unrelated = commit(checkout, "unrelated-local.txt");
  writeFileSync(join(checkout, "unrelated-dirty.txt"), "untracked");
  const before = git(checkout, "status", "--porcelain=v1", "-b");
  assert.equal((await check(head)).status, "published");
  assert.equal(git(checkout, "status", "--porcelain=v1", "-b"), before);
  assert.equal(git(checkout, "rev-parse", "HEAD"), unrelated);
});

test("verifies ordinary publication and requires review when a scoped change is reverted", async (t) => {
  const { checkout, other, git, commit, check } = repository(t);
  const head = commit(checkout, "scoped.txt");
  git(checkout, "push", "origin", "main");
  assert.equal(await git(checkout, "status", "--porcelain"), "");
  assert.equal((await check(head)).status, "published");
  assert.equal((await check(head, head)).reason, "invalid_scope");

  git(other, "pull", "--ff-only");
  git(other, "revert", "--no-edit", head);
  git(other, "push", "origin", "main");
  git(checkout, "fetch", "origin", "main");
  const result = await check(head);
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "tip_differs");
});
