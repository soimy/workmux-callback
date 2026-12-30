import { run } from "./runtime.mjs";

export function worktree(name) {
  const record = run("git", ["worktree", "list", "--porcelain", "-z"])
    .split("\0\0")
    .find((entry) => entry.split("\0").includes("branch refs/heads/" + name));
  return record?.split("\0")[0].slice(9);
}

export function checkWorkspace(t, expected) {
  const { path, name } = t.workspace;
  if (
    !path ||
    path === process.cwd() ||
    worktree(name) !== path ||
    run("git", ["-C", path, "rev-parse", "HEAD"]).trim() !== expected ||
    run("git", ["-C", path, "--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"])
  )
    throw new Error("Workspace changed or dirty. Preserve local changes and inspect manually.");
}

export function createWorkspace(name, dest) {
  if (worktree(name) || run("git", ["branch", "--list", name]))
    throw new Error("Existing branch or worktree. Inspect manually.");
  run("git", ["cat-file", "-e", dest.sha + "^{commit}"]);
  const raw = run("workmux", [
    "add",
    "--headless",
    "--json",
    "--local",
    "--no-hooks",
    "--no-file-ops",
    "--base",
    dest.sha,
    "--name",
    name,
    name,
  ]);
  let receipt;
  try {
    receipt = JSON.parse(raw);
  } catch {
    throw new Error("Invalid Workmux receipt. Inspect worktrees before retrying.");
  }
  if (receipt.branch !== name || receipt.post_create_hooks_run !== 0)
    throw new Error("Unverified Workmux receipt.");
  const result = { ...dest, name, path: receipt.worktree_path };
  checkWorkspace({ workspace: result }, dest.sha);
  return result;
}
