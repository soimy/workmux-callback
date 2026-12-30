import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { digest } from "./local-policy.mjs";
import { sensitive } from "./prompt.mjs";
import { run } from "./runtime.mjs";
import { checkWorkspace, worktree } from "./workspace.mjs";
import { WorkerFailure } from "./worker-failure.mjs";

export function validateFiles(edit, testFile) {
  if (
    ![edit, testFile].every(
      (file) =>
        typeof file === "string" &&
        file.length <= 200 &&
        !sensitive.test(file) &&
        file.split("/").every((part) => /^[\w][\w.-]*$/.test(part)),
    ) ||
    !/^test\/.+\.test\.mjs$/.test(testFile) ||
    edit === testFile
  )
    throw new Error("Specify distinct --edit FILE and --test-file test/NAME.test.mjs paths.");
}

export function validateEdits(paths, testFile) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 4)
    throw new Error("Specify one to four edit paths.");
  const seen = new Set();
  for (const file of paths) {
    validateFiles(file, testFile);
    // A case alias must not give a second authorization on macOS.
    const key = file.toLowerCase();
    if (key === testFile.toLowerCase() || seen.has(key))
      throw new Error("Specify distinct edit and test paths.");
    seen.add(key);
  }
}

function textFile(root, file, commit) {
  const path = join(root, file);
  const st = lstatSync(path);
  if (
    realpathSync(path) !== path ||
    st.uid !== process.getuid() ||
    !st.isFile() ||
    st.nlink !== 1 ||
    st.mode & 0o111 ||
    st.size > 256 * 1024
  )
    throw new Error("Expected a small, regular, non-executable file.");
  const text = readFileSync(path, "utf8");
  if (
    text.includes("\0") ||
    text.includes("\ufffd") ||
    (commit &&
      (!run("git", ["-C", root, "ls-tree", commit, "--", file]).startsWith("100644 blob ") ||
        run("git", ["-C", root, "cat-file", "blob", commit + ":" + file]) !== text))
  )
    throw new Error("Expected unchanged tracked UTF-8 text.");
  return text;
}

function changedAt(file) {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false })?.ctimeNs;
}

// Porcelain status omits ignored files and may trust assume-unchanged or
// skip-worktree entries. Only plain tracked entries are verifiable here.
function checkIndex(path, dir, temporary) {
  const index = join(dir, "index");
  const times = new Map([index, path, join(path, ".git"), join(dir, "HEAD"),
    join(dir, "gitdir"), join(dir, "commondir")].map((file) => [file, changedAt(file)]));
  const records = run("git", [
    "-C", path, "ls-files", "-v", "-z", "--cached", "--others", "--directory", "--no-empty-directory",
  ]).split("\0").filter(Boolean);
  const extra = records.filter((entry) => !entry.startsWith("H "));
  if (temporary ? extra.length !== 1 || extra[0] !== "? " + temporary : extra.length)
    throw new Error("Unexpected files or hidden changes in development worktree.");
  // Detect saves and new files during the final guard without invoking Git again.
  for (const entry of records) {
    let file = join(path, entry.slice(2));
    while (!times.has(file)) {
      times.set(file, changedAt(file));
      file = dirname(file);
    }
  }
  return times;
}

function baseFiles(t, interactive) {
  try {
    const paths = interactive ? t.edits : [t.edit];
    if (interactive) validateEdits(paths, t.testFile);
    else validateFiles(t.edit, t.testFile);
    const { path, sha } = t.workspace;
    if (interactive) checkChanges(t, []);
    else checkWorkspace(t, sha);
    const test = textFile(path, t.testFile, sha);
    return { test, originals: paths.map((file) => textFile(path, file, sha)) };
  } catch {
    throw new WorkerFailure("workspace-changed");
  }
}

export function developmentBase(t) {
  return baseFiles(t, false).originals[0];
}

export function interactiveBase(t) {
  return baseFiles(t, true).originals;
}

// Git path order is independent of the order authorized at dispatch.
function exactList(output, expected) {
  const records = output.split("\0");
  return (
    records.pop() === "" &&
    records.length === expected.length &&
    records.sort().every((record, i) => record === expected[i])
  );
}

function branchMatches(common, branch, head) {
  const ref = join(common, branch);
  if (lstatSync(ref, { throwIfNoEntry: false }))
    return readFileSync(ref, "utf8").trimEnd() === head;
  return readFileSync(join(common, "packed-refs"), "utf8").split("\n").includes(head + " " + branch);
}

function checkLocation(t, commit, active) {
  const { path, name, sha } = t.workspace;
  if (!path || path === process.cwd() || worktree(name) !== path)
    throw new Error("Unexpected development worktree.");
  // The primary registry alone cannot detect a swapped .git file at the same HEAD.
  const [root, common, dir, head, branch] = run("git", [
    "-C", path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir",
    "--git-dir", "HEAD", "--symbolic-full-name", "HEAD",
  ]).split("\n");
  const link = join(path, ".git");
  if (
    root !== path || head !== (commit ?? sha) || branch !== "refs/heads/" + name ||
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
  return { dir, sameHead: () => branchMatches(common, branch, head) };
}

function checkChanges(t, paths, commit, { temporary, active } = {}) {
  const { dir, sameHead } = checkLocation(t, commit);
  const { path, sha } = t.workspace;
  const times = t.edits && checkIndex(path, dir, temporary);
  const git = (...args) => run("git", ["-C", path, "--no-optional-locks", ...args]);
  const files = paths.toSorted();
  const status = commit ? [] : files.map((file) => " M " + file);
  if (
    !exactList(
      git(
        "-c", "diff.autoRefreshIndex=false", "diff",
        "--no-ext-diff",
        "--no-renames",
        "--ignore-submodules=none",
        "--no-textconv",
        "--numstat",
        "-z",
        sha,
        ...(commit ? [commit] : []),
        "--",
      // --name-only includes stat-only changes when auto-refresh is disabled.
      ).replace(/(^|\0)(?:\d+|-)\t(?:\d+|-)\t/g, "$1"),
      files,
    ) ||
    !exactList(
      git(
        "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none",
        ...(temporary ? ["--", ":(exclude,literal)" + temporary] : []),
      ),
      status,
    )
  )
    throw new Error("Unexpected changes in development worktree.");
  if (times) {
    if (checkLocation(t, commit, active).dir !== dir)
      throw new Error("Development worktree changed during verification.");
    function unchanged() {
      if (!sameHead()) throw new WorkerFailure("replacement-changed");
      for (const [file, before] of times)
        if (changedAt(file) !== before) throw new WorkerFailure("replacement-changed");
    }
    unchanged();
    return unchanged;
  }
}

// Retain the original receipt format for one-shot workers.
export function snapshot(t, commit) {
  const { path, sha } = t.workspace;
  validateFiles(t.edit, t.testFile);
  checkChanges(t, [t.edit], commit);
  return digest([
    t.workspace,
    t.edit,
    textFile(path, t.edit, commit),
    t.testFile,
    textFile(path, t.testFile, sha),
  ]);
}

function interactiveHash(t, contents, test) {
  return digest([t.workspace, t.edits, contents, t.testFile, test]);
}

// Do the last local comparisons together, after any slow Git or takeover checks.
function requireContents(t, contents, test) {
  const { path } = t.workspace;
  if (
    textFile(path, t.testFile) !== test ||
    t.edits.some((file, i) => textFile(path, file) !== contents[i])
  )
    throw new WorkerFailure("replacement-changed");
}

export function interactiveSnapshot(t, commit) {
  validateEdits(t.edits, t.testFile);
  const { path, sha } = t.workspace;
  if (
    commit !== undefined &&
    (typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit) || commit === sha)
  )
    throw new Error("Expected a new commit.");
  checkLocation(t, commit);
  if (commit) run("git", ["-C", path, "merge-base", "--is-ancestor", sha, commit]);
  const test = textFile(path, t.testFile, sha);
  const contents = t.edits.map((file) => textFile(path, file, commit));
  checkChanges(t, t.edits, commit);
  requireContents(t, contents, test);
  return interactiveHash(t, contents, test);
}

const profile = `(version 1)(allow default)
(deny network*)(deny file-write*)(deny process-fork)
(deny process-exec* (require-not (literal (param "NODE"))))`;

function replacement(original, { before, after }) {
  if (typeof before !== "string" || !before || typeof after !== "string" || before === after)
    throw new WorkerFailure("replacement-invalid");
  if (!original.includes(before) || original.indexOf(before) !== original.lastIndexOf(before))
    throw new WorkerFailure("replacement-not-unique");
  const next = original.replace(before, () => after);
  if (
    !next.trim() ||
    next.includes("\0") ||
    next.includes("\ufffd") ||
    !next.isWellFormed() ||
    Buffer.byteLength(next) > 256 * 1024
  )
    throw new WorkerFailure("replacement-invalid");
  return next;
}

// Signals raised during synchronous Git and TUI checks are delivered in the poll phase.
// The first immediate can precede that phase, so cross a full event-loop turn.
export async function checkInterrupt(signal) {
  await nextTurn();
  await nextTurn();
  if (signal?.aborted) throw new WorkerFailure("inactive");
}

async function writeReplacement(t, file, original, next, active, signal) {
  const cwd = t.workspace.path;
  const dest = join(cwd, file);
  const temporary = file + "." + randomUUID();
  const temp = join(cwd, temporary);
  active();
  if (textFile(cwd, file) !== original) throw new WorkerFailure("replacement-changed");
  writeFileSync(temp, next, { flag: "wx", mode: lstatSync(dest).mode & 0o777 });
  try {
    if (textFile(cwd, file, t.workspace.sha) !== original)
      throw new WorkerFailure("replacement-changed");
    // Finish Git and Rex checks before the last local comparison and rename.
    const unchanged = active(temporary);
    if (signal) {
      await checkInterrupt(signal);
      unchanged();
    }
    if (textFile(cwd, temporary) !== next || textFile(cwd, file) !== original)
      throw new WorkerFailure("replacement-changed");
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
}

async function sandboxTest(t, signal) {
  const cwd = t.workspace.path;
  const child = spawn(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      profile,
      "-D",
      "NODE=" + process.execPath,
      process.execPath,
      "--permission",
      "--allow-fs-read=" + cwd,
      "--test",
      "--experimental-test-isolation=none",
      t.testFile,
    ],
    { cwd, env: {}, signal, stdio: "ignore", timeout: 30000, killSignal: "SIGKILL" },
  );
  const [exit] = await once(child, "close");
  return exit;
}

export async function develop(t, proposal, active, signal) {
  let hash;
  try {
    const original = developmentBase(t);
    await writeReplacement(t, t.edit, original, replacement(original, proposal), active);
    hash = snapshot(t);
  } catch (error) {
    throw error instanceof WorkerFailure ? error : new WorkerFailure("replacement-write");
  }
  active();
  return testChanges(t, hash, active, signal, snapshot);
}

async function applyEdits(t, edits, active, signal, current) {
  if (!Array.isArray(edits) || edits.length !== t.edits?.length)
    throw new WorkerFailure("proposal-fields");
  for (const [i, edit] of edits.entries()) {
    if (
      !edit || typeof edit !== "object" || Array.isArray(edit) ||
      Reflect.ownKeys(edit).length !== 3 ||
      !["path", "before", "after"].every((key) => Object.hasOwn(edit, key)) ||
      edit.path !== t.edits[i]
    )
      throw new WorkerFailure("proposal-fields");
  }

  const { originals, test } = baseFiles(t, true);
  const next = originals.map((original, i) => replacement(original, edits[i]));
  const expected = [...originals];
  const check = (count, temporary) => {
    const unchanged = checkChanges(t, t.edits.slice(0, count), undefined, { temporary, active });
    requireContents(t, expected, test);
    // Repeat only local checks after polling. Another slow callback could mask a pending signal.
    return () => {
      current?.();
      unchanged();
      requireContents(t, expected, test);
    };
  };
  for (const [i, file] of t.edits.entries()) {
    await writeReplacement(t, file, originals[i], next[i], (temporary) => {
      active();
      return check(i, temporary);
    }, signal);
    // On a later failure leave earlier edits and any human changes in place.
    expected[i] = next[i];
  }
  // Bind the proposed bytes, not whatever happens to be present at test time.
  const hash = interactiveHash(t, next, test);
  active();
  if (interactiveSnapshot(t) !== hash) throw new WorkerFailure("replacement-changed");
  active();
  const unchanged = check();
  await checkInterrupt(signal);
  unchanged();
  return { hash, check };
}

export async function developInteractive(t, edits, active, signal, current) {
  const scope = () => digest([t.workspace, t.edits, t.testFile]);
  const authorized = scope();
  const guard = () => {
    if (active() === false || signal?.aborted || scope() !== authorized)
      throw new WorkerFailure("inactive");
  };
  let applied;
  try {
    applied = await applyEdits(t, edits, guard, signal, current);
  } catch (error) {
    throw error instanceof WorkerFailure ? error : new WorkerFailure("replacement-write");
  }
  const result = await testChanges(t, applied.hash, guard, signal, interactiveSnapshot);
  guard();
  try {
    const unchanged = applied.check();
    await checkInterrupt(signal);
    unchanged();
  } catch (error) {
    if (error instanceof WorkerFailure && error.failure.code === "inactive") throw error;
    throw new WorkerFailure("test-changed");
  }
  return result;
}

async function testChanges(t, hash, active, signal, verify) {
  let exit;
  try {
    exit = await sandboxTest(t, signal);
  } catch {
    throw new WorkerFailure(signal?.aborted ? "test-unconfirmed" : "test-launch");
  }
  active();
  if (!Number.isInteger(exit)) throw new WorkerFailure("test-unconfirmed");
  try {
    if (verify(t) === hash) return { hash, exit };
  } catch {
    // A missing or changed file no longer proves which bytes were tested.
  }
  throw new WorkerFailure("test-changed");
}
