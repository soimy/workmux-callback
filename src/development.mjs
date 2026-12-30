import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

export function developmentBase(t) {
  const { path, sha } = t.workspace;
  try {
    validateFiles(t.edit, t.testFile);
    checkWorkspace(t, sha);
    textFile(path, t.testFile, sha);
    return textFile(path, t.edit, sha);
  } catch {
    throw new WorkerFailure("workspace-changed");
  }
}

// Bind the bytes tested to the sole changed file, its test and the reserved base.
export function snapshot(t, commit) {
  const { path, name, sha } = t.workspace;
  validateFiles(t.edit, t.testFile);
  const git = (...args) => run("git", ["-C", path, ...args]);
  if (
    worktree(name) !== path ||
    (!commit && git("rev-parse", "HEAD").trim() !== sha) ||
    git("status", "--porcelain", "-z", "--untracked-files=all") !==
      (commit ? "" : " M " + t.edit + "\0") ||
    git(
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--name-only",
      "-z",
      sha,
      ...(commit ? [commit] : []),
      "--",
    ) !==
      t.edit + "\0"
  )
    throw new Error("Unexpected changes in development worktree.");
  return digest([
    t.workspace,
    t.edit,
    textFile(path, t.edit, commit),
    t.testFile,
    textFile(path, t.testFile, sha),
  ]);
}

const profile = `(version 1)(allow default)
(deny network*)(deny file-write*)(deny process-fork)
(deny process-exec* (require-not (literal (param "NODE"))))`;

function replace(t, { before, after }, active) {
  const original = developmentBase(t);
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
  const cwd = t.workspace.path;
  const dest = join(cwd, t.edit);
  const temp = dest + "." + randomUUID();
  active();
  writeFileSync(temp, next, { flag: "wx", mode: lstatSync(dest).mode & 0o777 });
  try {
    if (textFile(cwd, t.edit, t.workspace.sha) !== original)
      throw new WorkerFailure("replacement-changed");
    // Finish Git and Rex checks before the last local comparison and rename.
    active();
    if (textFile(cwd, t.edit) !== original) throw new WorkerFailure("replacement-changed");
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
  return snapshot(t);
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
    hash = replace(t, proposal, active);
  } catch (error) {
    throw error instanceof WorkerFailure ? error : new WorkerFailure("replacement-write");
  }
  active();
  let exit;
  try {
    exit = await sandboxTest(t, signal);
  } catch {
    throw new WorkerFailure(signal.aborted ? "test-unconfirmed" : "test-launch");
  }
  active();
  if (!Number.isInteger(exit)) throw new WorkerFailure("test-unconfirmed");
  try {
    if (snapshot(t) === hash) return { hash, exit };
  } catch {
    // A missing or changed file no longer proves which bytes were tested.
  }
  throw new WorkerFailure("test-changed");
}
