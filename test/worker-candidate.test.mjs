import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { candidateSnapshot, retirementSnapshot } from "../src/worker-candidate.mjs";

function project(t, extra = {}) {
  const cwd = process.cwd();
  const env = process.env;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "candidate-")));
  const path = join(home, "worker tree");
  const file = (name) => join(path, name);
  const write = (name, data) => writeFileSync(file(name), data);
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  });
  process.env = { HOME: home, PATH: env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
  mkdirSync(join(home, "base"));
  process.chdir(join(home, "base"));
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  mkdirSync("src");
  for (const [name, data] of Object.entries({
    ".gitignore": "ignored\n", "a": "one\n", "b": "two", "src/run": "#!test\n", ...extra,
  })) writeFileSync(name, data);
  git("add", ".");
  git("commit", "-qm", "base");
  const sha = git("rev-parse", "HEAD");
  git("worktree", "add", "-qb", "worker", path);
  const task = { workspace: { name: "worker", path, sha } };
  const worker = (...args) => git("-C", path, ...args);
  const snapshot = (commit) => candidateSnapshot(task, commit);
  const commit = () => {
    worker("add", "-A");
    worker("commit", "-qm", "candidate");
    return worker("rev-parse", "HEAD");
  };
  return { file, write, worker, task, commit, snapshot, sha };
}

test("Retirement pins the index independently of the review candidate", t => {
  const { task, write, worker, snapshot } = project(t);
  write("a", "draft");
  const before = retirementSnapshot(task);
  const reviewed = snapshot();
  write("a", "only staged");
  worker("add", "a");
  write("a", "draft");
  assert.notEqual(retirementSnapshot(task).hash, before.hash);
  assert.equal(snapshot().hash, reviewed.hash);
});

test("the complete raw working tree and its single-parent commit have the same digest", (t) => {
  const { file, write, worker, snapshot, commit } = project(t);
  const raw = "\ufeff中文\r\n\ufffd\n\n";
  write("a", "staged");
  write("new", "");
  worker("add", "a", "new");
  write("a", raw);
  rmSync(file("b"));
  chmodSync(file("src/run"), 0o755);
  write("src/空 格\tline\n", "no final newline");
  const first = snapshot();
  assert.match(first.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.files, [
    { path: "a", before: "one\n", after: raw, beforeMode: "100644", afterMode: "100644" },
    { path: "b", before: "two", after: null, beforeMode: "100644", afterMode: null },
    { path: "new", before: null, after: "", beforeMode: null, afterMode: "100644" },
    { path: "src/run", before: "#!test\n", after: "#!test\n", beforeMode: "100644", afterMode: "100755" },
    { path: "src/空 格\tline\n", before: null, after: "no final newline", beforeMode: null, afterMode: "100644" },
  ]);
  first.unchanged();
  worker("add", "-A");
  assert.throws(first.unchanged);
  assert.equal(snapshot().hash, first.hash);
  const head = commit();
  const delivered = snapshot(head);
  assert.deepEqual(delivered.files, first.files);
  assert.equal(delivered.hash, first.hash);
  delivered.unchanged();
  assert.throws(() => snapshot());
  worker("config", "core.filemode", "false");
  chmodSync(file("src/run"), 0o644);
  assert.throws(() => snapshot(head));
  chmodSync(file("src/run"), 0o755);
  worker("config", "core.filemode", "true");
  const clean = snapshot(head);
  write("other", "late");
  assert.throws(clean.unchanged);
  assert.throws(() => snapshot(head));
  rmSync(file("other"));
  write("a", "extra staged content");
  worker("add", "a");
  write("a", raw);
  assert.throws(() => snapshot(head));
});

test("mode, path, bytes and staged deletions contribute to the digest", (t) => {
  const { file, write, worker, snapshot } = project(t);
  worker("rm", "-q", "a");
  const hashes = [snapshot().hash];
  write("new", "one\n");
  hashes.push(snapshot().hash);
  chmodSync(file("new"), 0o755);
  hashes.push(snapshot().hash);
  renameSync(file("new"), file("other"));
  hashes.push(snapshot().hash);
  write("other", "two\n");
  hashes.push(snapshot().hash);
  assert.equal(new Set(hashes).size, hashes.length);
});

test("requires a nonempty change, exact HEAD and the original sole parent", (t) => {
  const { write, worker, snapshot, sha, commit } = project(t);
  assert.throws(() => snapshot());
  write("a", "changed");
  for (const ref of [null, "", sha, "HEAD", "--help", sha.slice(0, 10)])
    assert.throws(() => snapshot(ref));
  worker("commit", "--allow-empty", "-qm", "empty");
  const empty = worker("rev-parse", "HEAD");
  const second = commit();
  assert.throws(() => snapshot(second));
  const merge = worker("commit-tree", "HEAD^{tree}", "-p", sha, "-p", empty, "-m", "two parents");
  worker("reset", "--hard", merge);
  assert.throws(() => snapshot(merge));
  worker("reset", "--hard", empty);
  assert.throws(() => snapshot(empty));
});

test("ignored files, hidden index entries, concealed staged edits and conflicts block review", (t) => {
  const { file, write, worker, snapshot } = project(t);
  write("candidate", "visible");
  write("src/ignored", "hidden");
  assert.throws(() => snapshot());
  rmSync(file("src/ignored"));
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    worker("update-index", "--" + flag, "a");
    write("a", "hidden");
    assert.throws(() => snapshot());
    worker("update-index", "--no-" + flag, "a");
    write("a", "one\n");
  }
  write("a", "only in index");
  worker("add", "a");
  write("a", "one\n");
  assert.throws(() => snapshot());
  worker("reset", "-q", "HEAD", "--", "a");
  const oid = worker("rev-parse", "HEAD:a");
  execFileSync("git", ["-C", file("."), "update-index", "--index-info"], {
    input: `0 ${"0".repeat(40)}\ta\n100644 ${oid} 2\ta\n100644 ${oid} 3\ta\n`, stdio: "pipe",
  });
  assert.ok(worker("ls-files", "-u"));
  assert.throws(() => snapshot());
});

test("an intent-to-add entry cannot masquerade as an unchanged empty blob", (t) => {
  const { write, worker, snapshot, commit } = project(t, { empty: "" });
  write("b", "changed");
  const head = commit();
  snapshot(head).unchanged();
  worker("rm", "--cached", "empty");
  worker("add", "-N", "empty");
  assert.throws(() => snapshot(head));
});

test("reject links, nested repositories, gitlinks and file/directory substitutions", (t) => {
  const { file, write, worker, snapshot, sha } = project(t);
  write("b", "visible");
  symlinkSync(process.cwd(), file("outside"));
  assert.throws(() => snapshot());
  rmSync(file("outside"));
  linkSync("a", file("hard"));
  assert.throws(() => snapshot());
  rmSync(file("hard"));
  worker("init", "-q", "nested");
  assert.throws(() => snapshot());
  rmSync(file("nested"), { recursive: true });
  worker("update-index", "--add", "--cacheinfo", "160000", sha, "dep");
  assert.throws(() => snapshot());
  worker("update-index", "--force-remove", "dep");
  rmSync(file("a"));
  mkdirSync(file("a"));
  write("a/new", "inside");
  worker("add", "-A");
  assert.throws(() => snapshot());
  worker("reset", "--hard", sha);
  rmSync(file("src"), { recursive: true });
  write("src", "replacement");
  assert.throws(() => snapshot());
});

test("rejects binary, malformed UTF-8, oversized text and invalid names without leaking input", (t) => {
  const { file, write, worker, snapshot } = project(t);
  const name = "private-name";
  for (const data of ["private-text\0", Buffer.from([0xc0, 0x80]), "x".repeat(256 * 1024 + 1)]) {
    write(name, data);
    assert.throws(() => snapshot(), (error) =>
      !error.message.includes("private") && !error.message.includes(file(".")) && !error.cause);
  }
  rmSync(file(name));
  // macOS may refuse to create a non-UTF-8 name. The index can still contain it.
  write("bad\ufffd", "one\n");
  const oid = worker("rev-parse", "HEAD:a");
  execFileSync("git", ["-C", file("."), "update-index", "-z", "--index-info"], {
    input: Buffer.concat([Buffer.from(`100644 ${oid}\tbad`), Buffer.from([0xff, 0])]), stdio: "pipe",
  });
  assert.throws(() => snapshot());
});

test("validates deleted blobs and the aggregate size of a candidate", (t) => {
  const { file, write, snapshot } = project(t, { binary: "old\0data", invalid: Buffer.from([0xff]) });
  write("b", "visible");
  snapshot().unchanged();
  rmSync(file("binary"));
  assert.throws(() => snapshot());
  write("binary", "old\0data");
  rmSync(file("invalid"));
  assert.throws(() => snapshot());
  write("invalid", Buffer.from([0xff]));
  for (let i = 0; i < 5; i++) write("big-" + i, "x".repeat(256 * 1024));
  assert.throws(() => snapshot());
});

test("does not refresh the index or run Git filters, hooks, monitors or diff programs", (t) => {
  const { write, worker, snapshot } = project(t);
  write("a", "staged");
  worker("add", "a");
  const index = worker("rev-parse", "--absolute-git-dir") + "/index";
  const original = readFileSync(index);
  const time = statSync(index, { bigint: true }).ctimeNs;
  const marker = join(process.env.HOME, "triggered");
  const trap = join(process.cwd(), "post-index-change");
  writeFileSync(trap, '#!/bin/sh\n: > "$HOME/triggered"\nexit 1\n', { mode: 0o755 });
  for (const key of ["filter.test.clean", "filter.test.smudge", "diff.test.textconv", "diff.external", "core.fsmonitor"])
    worker("config", key, trap);
  worker("config", "core.hooksPath", process.cwd());
  worker("config", "filter.test.required", "true");
  write(".gitattributes", "a filter=test diff=test\n");
  write("a", "raw\r\n");
  const result = snapshot();
  result.unchanged();
  assert.equal(result.files.find((entry) => entry.path === "a").after, "raw\r\n");
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readFileSync(index), original);
  assert.equal(statSync(index, { bigint: true }).ctimeNs, time);
});

test("refuses split indexes before Git can freshen a shared index file", (t) => {
  const { write, worker, snapshot } = project(t);
  write("a", "candidate");
  const dir = worker("rev-parse", "--absolute-git-dir");
  worker("update-index", "--split-index");
  const shared = readdirSync(dir).filter((name) => name.startsWith("sharedindex."));
  assert.ok(shared.length);
  const times = () => shared.map((name) => statSync(join(dir, name), { bigint: true }).ctimeNs);
  const before = times();
  assert.throws(() => snapshot());
  assert.deepEqual(times(), before);
});

test("a symlink back to the original Git registration cannot pass the local guard", (t) => {
  const { write, worker, snapshot, file } = project(t);
  write("a", "candidate");
  const dir = worker("rev-parse", "--absolute-git-dir");
  const saved = snapshot();
  const moved = file("../moved");
  renameSync(dir, moved);
  symlinkSync(moved, dir);
  assert.throws(saved.unchanged);
  assert.throws(() => snapshot());
});

test("rechecks the registration, HEAD, index and all files, including a late save during Git", (t) => {
  const { file, write, worker, task, snapshot } = project(t);
  write("a", "candidate");
  const saved = snapshot();
  write("src/run", "changed");
  assert.throws(saved.unchanged);
  const staged = snapshot();
  worker("add", "a");
  assert.throws(staged.unchanged);
  const switched = snapshot();
  worker("switch", "-qc", "another");
  assert.throws(switched.unchanged);
  assert.throws(() => snapshot());
  worker("switch", "-q", task.workspace.name);
  const registered = snapshot();
  const pointer = readFileSync(file(".git"));
  write(".git", "gitdir: ../missing\n");
  assert.throws(registered.unchanged);
  assert.throws(() => snapshot());
  write(".git", pointer);
  const exec = childProcess.execFileSync;
  let altered = false;
  t.mock.method(childProcess, "execFileSync", (program, args, options) => {
    const result = exec(program, args, options);
    if (!altered && args.includes("cat-file")) {
      altered = true;
      write("a", "late save");
    }
    return result;
  });
  syncBuiltinESMExports();
  assert.throws(() => snapshot());
  assert.ok(altered);
});

test("moving the primary checkout invalidates a Codex candidate", (t) => {
  const { write, snapshot } = project(t);
  write("a", "change");
  const view = snapshot();
  execFileSync("git", ["commit", "-qm", "move", "--allow-empty"]);
  assert.throws(view.unchanged);
  assert.throws(() => snapshot());
});

test("reject a misplaced parent and an annotated tag even when the tree matches", (t) => {
  const { write, worker, snapshot, commit, sha } = project(t);
  write("a", "change");
  const head = commit();
  const raw = worker("cat-file", "commit", head)
    .replace("parent " + sha + "\n", "").replace("\n\n", "\nparent " + sha + "\n\n");
  const malformed = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"],
    { input: raw, encoding: "utf8" }).trim();
  worker("update-ref", "HEAD", malformed);
  assert.throws(() => snapshot(malformed));
  worker("tag", "-am", "tag", "probe", head);
  const tag = worker("rev-parse", "probe");
  writeFileSync(".git/refs/heads/worker", tag + "\n");
  assert.throws(() => snapshot(tag));
});
