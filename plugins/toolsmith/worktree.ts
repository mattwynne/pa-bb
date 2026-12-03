import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const runFile = promisify(execFile);
const hostPath = z.string().min(1).max(4096);
export const worktreeInput = z.object({
  source: hostPath,
  checkout: hostPath,
  cwd: hostPath,
}).strict();
export const worktreeResult = z.enum([
  "verified", "cwd_mismatch", "repository_mismatch", "git_unavailable",
]);

export async function inspectWorktree(
  { source, checkout, cwd }: z.infer<typeof worktreeInput>,
  signal: AbortSignal,
): Promise<z.infer<typeof worktreeResult>> {
  if (![source, checkout, cwd].every(isAbsolute)) return "git_unavailable";
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const gitPaths = async (dir: string) => {
    const { stdout } = await runFile("git", [
      "--no-optional-locks", "rev-parse", "--path-format=absolute",
      "--show-toplevel", "--absolute-git-dir", "--git-common-dir",
    ], { cwd: dir, env, signal: deadline, maxBuffer: 32_768 });
    return Promise.all(stdout.slice(0, -1).split("\n").map((path) => realpath(path.replace(/\r$/, ""))));
  };
  try {
    const [sourcePath, checkoutPath, cwdPath] = await Promise.all([realpath(source), realpath(checkout), realpath(cwd)]);
    const relativeCwd = relative(checkoutPath, cwdPath);
    if (isAbsolute(relativeCwd) || relativeCwd === ".." || relativeCwd.startsWith(`..${sep}`)) return "cwd_mismatch";
    const [
      [sourceRoot, sourceGitDir, sourceCommonDir],
      [checkoutRoot, checkoutGitDir, checkoutCommonDir],
      [cwdRoot, cwdGitDir],
    ] = await Promise.all([gitPaths(source), gitPaths(checkout), gitPaths(cwd)]);
    if (cwdRoot !== checkoutRoot || cwdGitDir !== checkoutGitDir) return "cwd_mismatch";
    if (sourceRoot !== sourcePath || checkoutRoot !== checkoutPath || sourceRoot === checkoutRoot ||
      sourceCommonDir !== checkoutCommonDir || checkoutGitDir === checkoutCommonDir || sourceGitDir === checkoutGitDir) {
      return "repository_mismatch";
    }
    return "verified";
  } catch {
    signal.throwIfAborted();
    return "git_unavailable";
  }
}
