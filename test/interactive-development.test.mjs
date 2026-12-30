import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import {
  chmodSync, cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  developInteractive, interactiveBase, interactiveSnapshot, validateEdits,
} from "../src/development.mjs";
import { WorkerFailure } from "../src/worker-failure.mjs";

const paths = ["src/z.mjs", "a.mjs", "src/b.mjs", "src/a.mjs"];
const testFile = "test/value.test.mjs";
const original = "export default 41; // aaa\n";
const changed = "export default 42; // aaa\n";
const human = "export default 99; // saved\n";
const fails = (code) => (error) => error instanceof WorkerFailure && error.failure.code === code;

// Use a real linked checkout. Only the nested macOS sandbox is optional in tests.
function project(t, count = 2) {
  const cwd = process.cwd();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "interactive-")));
  const repo = join(home, "base");
  const path = join(home, "worker tree");
  const env = process.env;
  const spawn = childProcess.spawn;
  const launches = [];
  const started = Promise.withResolvers();
  const controller = new AbortController();
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  });
  process.env = { HOME: home, PATH: env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
  mkdirSync(repo);
  process.chdir(repo);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  mkdirSync("src");
  mkdirSync("test");
  const edits = paths.slice(0, count);
  for (const file of [...paths, "other.mjs"]) writeFileSync(file, original);
  const checks = edits.map((file, i) => `import v${i} from "../${file}";`).join("\n") + `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { test } from "node:test";
    test("checks all edited files", () => {
      for (const value of [${edits.map((_, i) => "v" + i)}]) assert.equal(value, 42);
      assert.equal(process.env.HOME, undefined);
      assert.throws(() => writeFileSync("bad", "1"));
    });
  `;
  writeFileSync(testFile, checks);
  writeFileSync("test/other.test.mjs", checks);
  writeFileSync(".gitignore", "ignored.mjs\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("worktree", "add", "-qb", "worker", path);
  const workspace = { path, name: "worker", sha: git("rev-parse", "HEAD") };
  const task = { workspace, edits, testFile };
  const proposal = edits.map((path) => ({ path, before: "41", after: "42" }));
  const worker = (...args) => git("-C", path, ...args);
  const file = (name) => join(path, name);
  const read = (name) => readFileSync(file(name), "utf8");
  const write = (name, contents) => writeFileSync(file(name), contents);
  const develop = (changes = proposal, active = () => {}) =>
    developInteractive(task, changes, active, controller.signal);
  t.mock.method(childProcess, "spawn", (name, args, options) => {
    launches.push({ name, args, options });
    started.resolve();
    if (name !== "/usr/bin/sandbox-exec") throw new Error("Unexpected executable");
    if (env.NATIVE_SANDBOX) return spawn(name, args, options);
    return spawn(process.execPath, args.slice(args.indexOf(process.execPath) + 1), options);
  });
  syncBuiltinESMExports();
  return { task, proposal, controller, launches, worker, file, read, write, develop, started: started.promise };
}

// Simulate a save or takeover while a slow Git command has the executor blocked.
function afterGit(t, command, action) {
  const exec = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (program, args, options) => {
    const result = exec(program, args, options);
    if (program === "git" && args.includes(command)) action(result, args);
    return result;
  });
  syncBuiltinESMExports();
}

function afterBlob(t, name, action) {
  afterGit(t, "cat-file", (_, args) => {
    if (args.at(-1).endsWith(":" + name)) action();
  });
}

test("interactive scope requires one to four distinct explicit files and a separate Node test", () => {
  validateEdits(paths, testFile);
  validateEdits([paths[0]], testFile);
  for (const invalid of [
    undefined, "a.mjs", [], new Array(1), [...paths, "extra.mjs"], ["a", "a"],
    ["a", "A"], [testFile], ["test/Value.test.mjs"], ["a", null], ["../a"], ["/a"],
    ["a//b"], ["a/./b"], ["-p"], ["api-key"], ["a*"], [".git/config"],
  ]) assert.throws(() => validateEdits(invalid, testFile));
  for (const invalid of [undefined, "x.test.mjs", "test/../x.test.mjs", "test/x.test.ts"])
    assert.throws(() => validateEdits(paths, invalid));
});

test("final delivery guards catch an edit while live evidence is being rechecked", (t) => {
  const f = project(t, 1);
  f.write(paths[0], changed);
  f.worker("commit", "-qam", "tested");
  const head = f.worker("rev-parse", "HEAD");
  assert.throws(() => interactiveSnapshot(f.task, head, () => f.write(paths[0], human)));
  assert.equal(f.read(paths[0]), human);
});

test("a metadata-only save does not become an edit or refresh the index", (t) => {
  const f = project(t, 1);
  const index = f.worker("rev-parse", "--path-format=absolute", "--git-path", "index");
  f.write(paths[0], changed);
  utimesSync(f.file(testFile), 10000, 10000);
  const before = readFileSync(index);
  assert.match(interactiveSnapshot(f.task), /^[0-9a-f]{64}$/);
  assert.deepEqual(readFileSync(index), before);
});

test("a branch change queued in the last live check prevents a rename", async (t) => {
  const f = project(t, 1);
  const { sha, name } = f.task.workspace;
  const other = f.worker("commit-tree", sha + "^{tree}", "-p", sha, "-m", "same files");
  let checks = 0;
  await assert.rejects(f.develop(f.proposal, () => {
    if (++checks === 4) setImmediate(() => f.worker("update-ref", "refs/heads/" + name, other));
  }));
  assert.equal(f.worker("rev-parse", "HEAD"), other);
  assert.equal(f.read(paths[0]), original);
  assert.equal(f.launches.length, 0);
});

test("interactive edits bind the authorized order, exact bytes and fixed test to a clean commit", async (t) => {
  const f = project(t, 4);
  const { task, worker } = f;
  worker("pack-refs", "--all", "--prune");
  assert.deepEqual(interactiveBase(task), paths.map(() => original));
  const result = await f.develop();
  assert.deepEqual(result, { hash: interactiveSnapshot(task), exit: 0 });
  assert.match(result.hash, /^[a-f0-9]{64}$/);
  assert.equal(f.launches.length, 1);
  const { args, options } = f.launches[0];
  assert.deepEqual(options.env, {});
  assert.equal(options.cwd, task.workspace.path);
  assert.equal(options.timeout, 30000);
  assert.equal(options.signal, f.controller.signal);
  assert.match(args[1], /deny network.*deny file-write.*deny process-fork/);
  assert.deepEqual(args.slice(4), [
    process.execPath, "--permission", "--allow-fs-read=" + options.cwd, "--test",
    "--experimental-test-isolation=none", testFile,
  ]);
  for (const name of paths) {
    assert.equal(f.read(name), changed);
    assert.equal(readFileSync(name, "utf8"), original);
  }
  assert.notEqual(interactiveSnapshot({ ...task, edits: paths.toReversed() }), result.hash);
  assert.notEqual(interactiveSnapshot({ ...task, testFile: "test/other.test.mjs" }), result.hash);
  worker("add", paths[0]);
  assert.throws(() => interactiveSnapshot(task));
  worker("commit", "-qam", "tested");
  const commit = worker("rev-parse", "HEAD");
  assert.equal(interactiveSnapshot(task, commit), result.hash);
  assert.throws(() => interactiveSnapshot(task, task.workspace.sha));
  assert.throws(() => interactiveSnapshot(task, "HEAD"));
  f.write("untracked", "extra");
  assert.throws(() => interactiveSnapshot(task, commit));
  rmSync(f.file("untracked"));
  f.write("other.mjs", human);
  assert.throws(() => interactiveSnapshot(task, commit));
  worker("commit", "-qam", "extra");
  assert.throws(() => interactiveSnapshot(task, worker("rev-parse", "HEAD")));
  worker("restore", "--source=" + commit, "other.mjs");
  f.write(paths[3], human);
  worker("commit", "-qam", "different edit");
  assert.notEqual(interactiveSnapshot(task, worker("rev-parse", "HEAD")), result.hash);
  worker("restore", "--source=" + commit, paths[3]);
  worker("commit", "-qam", "same bytes, different HEAD");
  assert.throws(() => interactiveSnapshot(task, commit));
  const head = worker("rev-parse", "HEAD");
  worker("update-index", "--assume-unchanged", paths[0]);
  f.write(paths[0], human);
  assert.equal(worker("status", "--porcelain"), "");
  assert.throws(() => interactiveSnapshot(task, head));
});

test("interactive proposals cannot forge paths, add fields or partially apply a bad last edit", async (t) => {
  const f = project(t);
  const [a, b] = f.proposal;
  for (const invalid of [
    null, { edits: f.proposal }, [], [a], [b, a], [a, b, b], [a, a], [a, null], [a, ,],
    [a, { ...b, path: "other.mjs" }], [a, { ...b, path: testFile }],
    [a, { ...b, command: "ignored" }], [a, { ...b, passed: true }], [a, { ...b, hash: "fake" }],
  ]) await assert.rejects(f.develop(invalid), fails("proposal-fields"));
  for (const before of ["absent", "aa"])
    await assert.rejects(f.develop([a, { ...b, before }]), fails("replacement-not-unique"));
  for (const patch of [
    { before: "" }, { before: 41 }, { after: 42 }, { after: "41" }, { after: "\0" },
    { after: "\ufffd" }, { after: "\ud800" }, { after: "a".repeat(256 * 1024) },
    { before: original, after: "  " },
  ]) await assert.rejects(f.develop([a, { ...b, ...patch }]), fails("replacement-invalid"));
  assert.equal(f.worker("status", "--porcelain"), "");
  assert.equal(f.launches.length, 0);
});

test("interactive preflight checks every target and the test against the dedicated base", async (t) => {
  const f = project(t);
  const base = () => interactiveBase(f.task);
  const target = f.file(paths[1]);
  chmodSync(target, 0o755);
  assert.throws(base, fails("workspace-changed"));
  chmodSync(target, 0o644);
  linkSync(target, "linked");
  await assert.rejects(f.develop(), fails("workspace-changed"));
  rmSync("linked");
  rmSync(target);
  symlinkSync("other.mjs", target);
  assert.throws(base, fails("workspace-changed"));
  rmSync(target);
  f.write(paths[1], original);
  f.worker("update-index", "--assume-unchanged", testFile);
  f.write(testFile, "throw Error();");
  assert.equal(f.worker("status", "--porcelain"), "");
  await assert.rejects(f.develop(), fails("workspace-changed"));
  assert.equal(f.read(paths[0]), original);
  assert.equal(f.launches.length, 0);
});

test("interactive checks refuse extra work hidden from Git status", (t) => {
  const f = project(t);
  f.write("ignored.mjs", human);
  assert.equal(f.worker("status", "--porcelain"), "");
  assert.throws(() => interactiveBase(f.task), fails("workspace-changed"));
  rmSync(f.file("ignored.mjs"));
  for (const file of f.task.edits) f.write(file, changed);
  f.worker("commit", "-qam", "tested");
  const head = f.worker("rev-parse", "HEAD");
  f.worker("update-index", "--assume-unchanged", "other.mjs");
  f.write("other.mjs", human);
  assert.equal(f.worker("status", "--porcelain"), "");
  assert.throws(() => interactiveSnapshot(f.task, head));
});

test("interactive checks reject a .git pointer to another checkout at the same HEAD", async (t) => {
  const f = project(t);
  const other = f.file("../other tree");
  f.worker("worktree", "add", "-qb", "manual", other);
  f.write(".git", readFileSync(join(other, ".git")));
  assert.equal(f.worker("rev-parse", "HEAD"), f.task.workspace.sha);
  assert.equal(f.worker("branch", "--show-current"), "manual");
  await assert.rejects(f.develop(), fails("workspace-changed"));
  assert.equal(f.read(paths[0]), original);
  assert.equal(f.launches.length, 0);
});

test("interactive checks require the checkout's own gitdir backlink even on the same branch", (t) => {
  const f = project(t);
  const other = f.file("../zzz tree");
  f.worker("worktree", "add", "--force", "-q", other, "worker");
  f.write(".git", readFileSync(join(other, ".git")));
  assert.equal(f.worker("branch", "--show-current"), "worker");
  assert.throws(() => interactiveBase(f.task), fails("workspace-changed"));
});

test("interactive checks reject a copy of the primary repository with matching registration", (t) => {
  const f = project(t);
  const common = f.worker("rev-parse", "--git-common-dir");
  const copy = f.file("../copy/.git");
  cpSync(common, copy, { recursive: true });
  f.write(".git", f.read(".git").replace(common, copy));
  assert.equal(f.worker("rev-parse", "--git-common-dir"), copy);
  assert.throws(() => interactiveBase(f.task), fails("workspace-changed"));
});

test("interactive checks refuse gitlinks hidden by .gitmodules at commit and in local status", (t) => {
  const f = project(t);
  f.write(".gitmodules", '[submodule "dep"]\n  path = dep\n  ignore = all\n');
  f.worker("add", ".gitmodules");
  f.worker("commit", "-qm", "configure submodule");
  const base = f.worker("rev-parse", "HEAD");
  f.task.workspace.sha = base;
  mkdirSync(f.file("dep"));
  f.worker("update-index", "--add", "--cacheinfo", "160000", base, "dep");
  for (const file of f.task.edits) f.write(file, changed);
  f.worker("commit", "-qam", "also add a gitlink");
  const head = f.worker("rev-parse", "HEAD");
  assert.throws(() => interactiveSnapshot(f.task, head));
  f.task.workspace.sha = head;
  for (const file of f.task.edits) f.write(file, original);
  f.worker("commit", "-qam", "change only the authorized files");
  const clean = f.worker("rev-parse", "HEAD");
  assert.doesNotThrow(() => interactiveSnapshot(f.task, clean));
  f.worker("init", "-qb", "main", "dep");
  f.worker("-C", "dep", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "commit", "-qm", "new submodule HEAD", "--allow-empty");
  assert.equal(f.worker("status", "--porcelain"), "");
  assert.throws(() => interactiveSnapshot(f.task, clean));
  f.task.workspace.sha = clean;
  assert.throws(() => interactiveBase(f.task), fails("workspace-changed"));
});

test("interactive edits reject a same-HEAD branch switch before the first rename", async (t) => {
  const f = project(t);
  await assert.rejects(f.develop(f.proposal, () => {
    if (readdirSync(f.file("src")).some((p) => p.startsWith("z.mjs.")))
      f.worker("switch", "-qc", "manual");
  }));
  assert.equal(f.worker("branch", "--show-current"), "manual");
  assert.equal(f.read(paths[0]), original);
  assert.equal(f.worker("ls-files", "--others"), "");
  assert.equal(f.launches.length, 0);
});

for (const stage of ["rename", "test launch", "result"]) {
  test("interactive takeover during the final index check blocks " + stage, async (t) => {
    const f = project(t);
    let retained = false;
    let checks = 0;
    afterGit(t, "ls-files", (records) => {
      if (stage === "rename") retained ||= records.includes("? " + paths[0] + ".");
      else if (f.read(paths[1]) === changed && Boolean(f.launches.length) === (stage === "result"))
        retained ||= ++checks === 2;
    });
    await assert.rejects(f.develop(f.proposal, () => !retained), fails("inactive"));
    assert.equal(retained, true);
    assert.equal(f.read(paths[0]), stage === "rename" ? original : changed);
    assert.equal(f.launches.length, stage === "result" ? 1 : 0);
  });
}

for (const [change, timing, mutate] of [
  ["branch switch", "index check", (f) => f.worker("switch", "-qc", "manual")],
  ["branch switch", "last guard", (f) => f.worker("switch", "-qc", "manual")],
  ["HEAD advance", "last guard", (f) => f.worker("commit", "--allow-empty", "-qm", "advance")],
  ["index flag", "last guard", (f) => f.worker("update-index", "--skip-worktree", "other.mjs")],
  ["manual save", "last guard", (f) => f.write("other.mjs", human)],
  ["new ignored file", "last guard", (f) => f.write("ignored.mjs", human)],
]) {
  test("interactive rename rejects " + change + " during the " + timing, async (t) => {
    const f = project(t);
    let pending = false;
    let altered = false;
    const alter = () => {
      mutate(f);
      altered = true;
    };
    afterGit(t, "ls-files", (records) => {
      if (!records.includes("? " + paths[0] + ".")) return;
      if (timing === "index check") alter();
      else pending = true;
    });
    await assert.rejects(f.develop(f.proposal, () => {
      if (pending && !altered) alter();
    }));
    assert.equal(altered, true);
    assert.equal(f.read(paths[0]), original);
    assert.equal(f.launches.length, 0);
  });
}

for (const [change, args] of [
  ["branch switch", ["switch", "-qc", "manual"]],
  ["HEAD advance", ["commit", "--allow-empty", "-qm", "advance"]],
]) {
  test("interactive snapshot rejects a " + change + " during the index check", (t) => {
    const f = project(t);
    for (const file of f.task.edits) f.write(file, changed);
    f.worker("commit", "-qam", "tested");
    const head = f.worker("rev-parse", "HEAD");
    let altered = false;
    afterGit(t, "ls-files", () => {
      if (!altered) f.worker(...args);
      altered = true;
    });
    assert.throws(() => interactiveSnapshot(f.task, head));
    assert.equal(altered, true);
  });
}

for (const [change, alter] of [
  ["a branch switch", (f) => f.worker("switch", "-qc", "manual")],
  ["an index flag", (f) => f.worker("update-index", "--skip-worktree", "other.mjs")],
  ["an unrelated save", (f) => f.write("other.mjs", human)],
  ["an ignored file", (f) => f.write("ignored.mjs", human)],
]) {
  test("interactive checks refuse " + change + " during the last pre-test guard", async (t) => {
    const f = project(t);
    let verified = false;
    afterBlob(t, testFile, () => {
      if (f.read(paths[1]) === changed) verified = true;
    });
    await assert.rejects(f.develop(f.proposal, () => {
      if (verified && !f.launches.length) alter(f);
    }));
    assert.equal(verified, true);
    assert.equal(f.launches.length, 0);
  });
}

for (const name of [paths[0], paths[1]]) {
  test("interactive edit preserves a human save before rename of " + name, async (t) => {
    const f = project(t);
    const active = () => {
      if (readdirSync(f.task.workspace.path, { recursive: true }).some((p) => p.startsWith(name + ".")))
        f.write(name, human);
    };
    await assert.rejects(f.develop(f.proposal, active));
    assert.equal(f.read(name), human);
    assert.equal(f.read(paths[0]), name === paths[0] ? human : changed);
    if (name === paths[0]) assert.equal(f.read(paths[1]), original);
    assert.equal(f.worker("ls-files", "--others"), "");
    assert.equal(f.launches.length, 0);
  });
}

test("interactive edits stop between writes on takeover and do not roll back", async (t) => {
  const f = project(t);
  const active = () => {
    if (f.read(paths[0]) === changed) throw new WorkerFailure("inactive");
  };
  await assert.rejects(f.develop(f.proposal, active), fails("inactive"));
  assert.equal(f.read(paths[0]), changed);
  assert.equal(f.read(paths[1]), original);
  assert.equal(f.launches.length, 0);
});

test("interactive edits do not replace any file after an abort", async (t) => {
  const f = project(t);
  f.controller.abort();
  await assert.rejects(f.develop(), fails("inactive"));
  assert.equal(f.worker("status", "--porcelain"), "");
  assert.equal(f.launches.length, 0);
});

test("interactive checks reject a changed authorization even for identical files", async (t) => {
  const f = project(t);
  await assert.rejects(f.develop(f.proposal, () => {
    f.task.edits[1] = "other.mjs";
    f.task.testFile = "test/other.test.mjs";
  }), fails("inactive"));
  assert.equal(f.worker("status", "--porcelain"), "");
  assert.equal(f.launches.length, 0);
});

test("interactive edits refuse a changed first file before testing the complete set", async (t) => {
  const f = project(t);
  await assert.rejects(f.develop(f.proposal, () => {
    if (f.read(paths[1]) === changed) f.write(paths[0], human);
  }));
  assert.equal(f.read(paths[0]), human);
  assert.equal(f.read(paths[1]), changed);
  assert.equal(f.launches.length, 0);
});

test("interactive test rechecks takeover after the final Git read before launch", async (t) => {
  const f = project(t);
  let retained = false;
  afterBlob(t, testFile, () => {
    if (f.read(paths[1]) === changed) retained = true;
  });
  await assert.rejects(f.develop(f.proposal, () => {
    if (retained) throw new WorkerFailure("inactive");
  }), fails("inactive"));
  assert.equal(f.launches.length, 0);
});

test("interactive test cannot confirm a result after takeover during verification", async (t) => {
  const f = project(t);
  let retained = false;
  afterBlob(t, testFile, () => {
    if (f.launches.length) retained = true;
  });
  await assert.rejects(f.develop(f.proposal, () => {
    if (retained) throw new WorkerFailure("inactive");
  }), fails("inactive"));
  assert.equal(f.launches.length, 1);
});

for (const name of [paths[0], testFile, "other.mjs"]) {
  test("interactive results reject a save to " + name + " during the final guard", async (t) => {
    const f = project(t);
    let verified = false;
    afterBlob(t, testFile, () => {
      if (f.launches.length) verified = true;
    });
    await assert.rejects(f.develop(f.proposal, () => {
      if (verified) f.write(name, human);
    }), fails("test-changed"));
    assert.equal(f.read(name), human);
    assert.equal(f.launches.length, 1);
  });
}

for (const name of [paths[0], "other.mjs"]) {
  test("interactive commit validation catches a late save to " + name, (t) => {
    const f = project(t);
    for (const file of f.task.edits) f.write(file, changed);
    f.worker("commit", "-qam", "tested");
    const head = f.worker("rev-parse", "HEAD");
    afterBlob(t, paths[1], () => f.write(name, human));
    assert.throws(() => interactiveSnapshot(f.task, head));
    assert.equal(f.read(name), human);
  });
}

for (const name of [paths[0], paths[1], testFile, "extra"]) {
  test("interactive test invalidates evidence for a concurrent change to " + name, async (t) => {
    const f = project(t);
    const running = f.develop();
    await Promise.race([f.started, running]);
    assert.equal(f.launches.length, 1);
    f.write(name, human);
    await assert.rejects(running, fails("test-changed"));
    assert.equal(f.read(name), human);
  });
}

test("interactive single edit returns the real failed test exit and preserves literal text", async (t) => {
  const f = project(t, 1);
  f.proposal[0].after = "43 /* $& */";
  const result = await f.develop();
  assert.deepEqual(result, { hash: interactiveSnapshot(f.task), exit: 1 });
  assert.equal(f.read(paths[0]), original.replace("41", () => "43 /* $& */"));
});
