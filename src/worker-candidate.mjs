import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { digest } from "./local-policy.mjs";
import { checkWorkspaceLocation, primaryMatches, worktree } from "./workspace.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const maxFile = 256 * 1024;
const maxTotal = 1024 * 1024;

function requireValid(ok) {
  if (!ok) throw new Error("Unverifiable Worker candidate.");
}

// Only plumbing that reads trees, raw objects and the index. Comparing the
// working tree through Git could run a clean filter, even with --no-ext-diff.
function git(cwd, ...args) {
  return execFileSync("git", [
    "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", ...args,
  ], {
    cwd, stdio: "pipe", timeout: 8000, maxBuffer: maxTotal,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  });
}

// Store mode and object ID together so an executable-only change is visible.
function entries(root, tree) {
  const data = tree ? git(root, "ls-tree", "-rz", tree) :
    git(root, "ls-files", "-vz", "--stage", "--cached", "--others", "--exclude-standard");
  const records = utf8.decode(data).split("\0");
  requireValid(records.pop() === "");
  const result = new Map();
  for (const record of records) {
    if (!tree && record.startsWith("? ")) {
      result.set(record.slice(2), null);
      continue;
    }
    // H and stage zero exclude assume-unchanged, skip-worktree and conflicts.
    const match = tree ? /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/s.exec(record) :
      /^H (100644|100755) ([a-f0-9]+) 0\t(.+)$/s.exec(record);
    requireValid(match && !result.has(match[3]));
    result.set(match[3], match[1] + " " + match[2]);
  }
  return result;
}

function identity(st) {
  return [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.mode, st.size].join("/");
}

function readRegular(path, expected) {
  requireValid(realpathSync(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true });
    requireValid(identity(st) === expected);
    const data = Buffer.alloc(Number(st.size));
    requireValid(readSync(fd, data) === data.length);
    return data;
  } finally {
    closeSync(fd);
  }
}

function inventory(path, dir) {
  const watched = new Map();
  const disk = new Map();
  const directories = new Set();
  let scanned = 0n;
  function watch(file) {
    const st = lstatSync(file, { bigint: true });
    requireValid(watched.size < 10000 && (st.isDirectory() || (st.isFile() && st.nlink === 1n)));
    watched.set(file, identity(st));
    return st;
  }
  requireValid(realpathSync(dir) === dir && watch(dir).isDirectory());
  // Even a read-only ls-files can update the timestamp of a shared index.
  requireValid(!readdirSync(dir).some((file) => file.startsWith("sharedindex.")));
  requireValid(watch(join(path, ".git")).isFile());
  for (const file of ["HEAD", "gitdir", "commondir", "index"])
    requireValid(watch(join(dir, file)).isFile());

  // Walk independently of Git's excludes and stat cache. Remember directories
  // too, so a late addition (including one in an empty directory) invalidates us.
  function walk(relative) {
    const parent = join(path, relative);
    requireValid(realpathSync(parent) === parent);
    directories.add(relative);
    for (const raw of readdirSync(parent, { encoding: "buffer" })) {
      const part = utf8.decode(raw);
      if (!relative && part === ".git") continue;
      requireValid(part.toLowerCase() !== ".git");
      const file = join(relative, part);
      const st = watch(join(path, file));
      if (st.isDirectory()) walk(file);
      else {
        scanned += st.size;
        requireValid(scanned <= 64n * 1024n * 1024n);
        disk.set(file, st.mode & 0o100n ? "100755" : "100644");
      }
    }
  }
  requireValid(watch(path).isDirectory());
  walk("");
  return { watched, disk, directories };
}

function delivery(path, sha, commit) {
  requireValid(git(path, "cat-file", "-t", commit).toString() === "commit\n");
  const headers = git(path, "cat-file", "commit", commit).toString("latin1").split("\n\n", 1)[0];
  const [tree, parent, ...rest] = headers.split("\n");
  requireValid(/^tree [a-f0-9]+$/.test(tree) && tree.length === sha.length + 5 &&
    parent === "parent " + sha && !rest.some(line => line.startsWith("parent ")));
  return entries(path, commit);
}

function changes(path, sha, commit, { watched, disk, directories }) {
  const index = entries(path);
  requireValid(git(path, "cat-file", "-t", sha).toString() === "commit\n");
  const base = entries(path, sha);
  const delivered = commit && delivery(path, sha, commit);
  // ls-files reports an empty blob for intent-to-add. Compare the index only
  // to distinguish this from a tracked empty file without touching filters.
  const stagedPaths = utf8.decode(git(path, "diff-index", "--cached", "--ita-invisible-in-index",
    "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", commit ?? sha, "--"));
  requireValid(!commit || !stagedPaths);
  const stagedChanges = new Set(stagedPaths.split("\0"));

  let total = 0;
  function text(bytes) {
    total += bytes.length;
    requireValid(bytes.length <= maxFile && total <= maxTotal && !bytes.includes(0));
    return utf8.decode(bytes);
  }
  const files = [];
  const paths = new Set([...base.keys(), ...index.keys(), ...disk.keys(), ...(delivered?.keys() ?? [])]);
  for (const file of [...paths].sort()) {
    requireValid(file.split("/").every((part) => part && !/^(?:\.|\.\.|\.git)$/i.test(part)));
    // An ignored file is on disk but absent from both parts of ls-files.
    requireValid(disk.has(file) ? index.has(file) : index.get(file) !== null);
    requireValid(!directories.has(file));
    for (let parent = dirname(file); parent !== "."; parent = dirname(parent))
      requireValid(!paths.has(parent));
    const before = base.get(file) ?? null;
    const staged = index.get(file) ?? null;
    const afterMode = disk.get(file) ?? null;
    let bytes, after = null;
    if (afterMode) {
      const source = join(path, file);
      bytes = readRegular(source, watched.get(source));
      const oid = createHash(sha.length === 40 ? "sha1" : "sha256")
        .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
      after = afterMode + " " + oid;
    }
    if (delivered) requireValid(staged === after && after === (delivered.get(file) ?? null));
    if (before === after) {
      requireValid(staged === before && !stagedChanges.has(file));
      continue;
    }
    requireValid(files.length < 64);
    files.push(Object.freeze({
      path: file,
      before: before ? text(git(path, "cat-file", "blob", before.slice(7))) : null,
      after: bytes ? text(bytes) : null,
      beforeMode: before ? before.slice(0, 6) : null,
      afterMode,
    }));
  }
  return { files: Object.freeze(files), index };
}

function capture(t, commit, retiring = false) {
  const { path, name, sha } = t.workspace;
  const primary = process.cwd();
  const head = commit === undefined ? sha : commit;
  requireValid(typeof name === "string" && name && typeof sha === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) &&
    typeof head === "string" && /^[a-f0-9]+$/.test(head) && head.length === sha.length &&
    commit !== sha && realpathSync(path) === path && !process.env.GIT_INDEX_FILE);
  const { dir, sameHead } = checkWorkspaceLocation(t, head);
  const state = inventory(path, dir);
  const { files, index } = changes(path, sha, commit, state);
  requireValid(checkWorkspaceLocation(t, head).dir === dir);
  function unchanged() {
    try {
      requireValid(process.cwd() === primary && realpathSync(dir) === dir &&
        realpathSync(path) === path && t.workspace.path === path &&
        t.workspace.name === name && t.workspace.sha === sha && sameHead() &&
        primaryMatches(dirname(dirname(dir)), sha));
      for (const [file, expected] of state.watched)
        requireValid(identity(lstatSync(file, { bigint: true })) === expected);
      return true;
    } catch {
      throw new Error("Worker candidate changed.");
    }
  }
  const hash = digest(retiring ? [sha, files, [...index]] : [sha, files]);
  unchanged();
  return { hash, files, unchanged };
}

export function candidateSnapshot(t, commit) {
  try {
    const result = capture(t, commit);
    requireValid(result.files.length);
    return result;
  } catch {
    // Filesystem and Git errors may carry private paths, stderr and raw data.
    throw new Error("Cannot verify Worker candidate.");
  }
}

// A cancelled or unsuccessful turn can leave an unchanged working tree.
export function retirementSnapshot(t, commit) {
  return capture(t, commit, true);
}

// Only a previously accepted and verifiably removed R8 tree can use immutable objects for rechecks.
export function removedSnapshot(job, commit) {
  const { repo, workspace: { path, name, sha } } = job;
  requireValid(job.state === "removed" && job.tree === false && job.role === "developer" &&
    repo === process.cwd() && sha === job.base && name === "wm-" + job.id &&
    path === join(repo, ".worktrees", name) && commit === job.commit &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) && /^[a-f0-9]+$/.test(sha) && sha.length === commit.length);
  function unchanged() {
    requireValid(process.cwd() === repo && !worktree(name) &&
      git(repo, "rev-parse", "HEAD", "refs/heads/" + name).toString() === sha + "\n" + commit + "\n" &&
      !lstatSync(path, { throwIfNoEntry: false }));
    return true;
  }
  unchanged();
  const from = entries(repo, sha);
  const to = delivery(repo, sha, commit);
  let size = 0;
  function read(entry) {
    if (!entry) return null;
    const bytes = git(repo, "cat-file", "blob", entry.slice(7));
    size += bytes.length;
    requireValid(size <= maxTotal && bytes.length <= maxFile && !bytes.includes(0));
    return utf8.decode(bytes);
  }
  const files = [];
  for (const file of [...new Set([...from.keys(), ...to.keys()])].sort()) {
    const a = from.get(file), b = to.get(file);
    if (a === b) continue;
    requireValid(files.length < 64);
    files.push({ path: file, before: read(a), after: read(b),
      beforeMode: a?.slice(0, 6) ?? null, afterMode: b?.slice(0, 6) ?? null });
  }
  const hash = digest([sha, files]);
  requireValid(files.length && hash === job.candidate);
  unchanged();
  function proposal({ edit, testFile }) {
    requireValid(files.length === 1 && files[0].path === edit && files[0].afterMode === "100644" &&
      from.get(testFile)?.startsWith("100644 ") && to.get(testFile) === from.get(testFile));
    return digest([job.workspace, edit, files[0].after, testFile, read(from.get(testFile))]);
  }
  return { hash, files, unchanged, proposal };
}
