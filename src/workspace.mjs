import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { run } from "./runtime.mjs";

export function worktree(name) {
  const record = run("git", ["worktree", "list", "--porcelain", "-z"])
    .split("\0\0")
    .find((entry) => entry.split("\0").includes("branch refs/heads/" + name));
  return record?.split("\0")[0].slice(9);
}

function branchMatches(common, branch, head) {
  const ref = join(common, branch);
  if (lstatSync(ref, { throwIfNoEntry: false }))
    return readFileSync(ref, "utf8").trimEnd() === head;
  return readFileSync(join(common, "packed-refs"), "utf8").split("\n").includes(head + " " + branch);
}

// Check the primary checkout again after slow process and transcript queries.
// Use only local reads here so a final Git call cannot hide a late takeover.
export function primaryMatches(common, sha) {
  const head = readFileSync(join(common, "HEAD"), "utf8").trimEnd();
  if (head === sha) return true;
  const ref = head.match(/^ref: (refs\/heads\/.+)$/)?.[1];
  return !!ref && !ref.includes("..") && branchMatches(common, ref, sha);
}

export function checkWorkspaceLocation(t, expected, active) {
  const { path, name } = t.workspace;
  if (!path || path === process.cwd() || worktree(name) !== path)
    throw new Error("Unexpected development worktree.");
  // The primary registry alone cannot detect a swapped .git file at the same HEAD.
  const [root, common, dir, head, branch] = run("git", [
    "-C", path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir",
    "--git-dir", "HEAD", "--symbolic-full-name", "HEAD",
  ]).split("\n");
  const link = join(path, ".git");
  if (
    root !== path || (expected !== undefined && head !== expected) || branch !== "refs/heads/" + name ||
    run("git", ["rev-parse", "--absolute-git-dir"]) !== common + "\n" ||
    dirname(dir) !== join(common, "worktrees")
  )
    throw new Error("Unexpected development worktree or HEAD.");
  // After the last takeover check only read local files, including the resolved branch.
  active?.();
  if (
    !lstatSync(link).isFile() ||
    resolve(path, readFileSync(link, "utf8").trimEnd().replace(/^gitdir: /, "")) !== dir ||
    resolve(dir, readFileSync(join(dir, "gitdir"), "utf8").trimEnd()) !== link ||
    resolve(dir, readFileSync(join(dir, "commondir"), "utf8").trimEnd()) !== common ||
    readFileSync(join(dir, "HEAD"), "utf8").trimEnd() !== "ref: " + branch ||
    !branchMatches(common, branch, head)
  )
    throw new Error("Unexpected development worktree or HEAD.");
  return {
    dir,
    sameHead: () => branchMatches(common, branch, head) &&
      (!t.interactive || primaryMatches(common, t.workspace.sha)),
  };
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
