import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { interactiveSnapshot } from "../src/development.mjs";
import { applyInteractive } from "../src/interactive-apply.mjs";
import { digest } from "../src/local-policy.mjs";
import { inbox } from "../src/runtime.mjs";
import { failure, WorkerFailure } from "../src/worker-failure.mjs";
import { read, save } from "../src/worker-state.mjs";

const original = "export default 41; // PRIVATE file\n";
const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
const listeners = () => signals.map((name) => process.listeners(name));

function project(t, agent = "agy", value = "42") {
  const cwd = process.cwd();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "interactive-apply-")));
  const env = process.env;
  const spawn = childProcess.spawn;
  const launches = [];
  const started = Promise.withResolvers();
  const before = listeners();
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
    assert.deepEqual(listeners(), before);
  });
  process.env = { HOME: home, PATH: env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
  const repo = join(home, "base");
  mkdirSync(repo);
  process.chdir(repo);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-qb", "main");
  const edits = ["one.mjs", "two.mjs"];
  for (const file of edits) writeFileSync(file, original);
  const testFile = "test/value.test.mjs";
  mkdirSync("test");
  writeFileSync(testFile, `
    import assert from "node:assert/strict";
    import one from "../one.mjs";
    import two from "../two.mjs";
    assert.deepEqual([one, two], [42, 42], "PRIVATE test output");
  `);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const workspace = { name: "wm-apply", path: join(home, "tree"), sha: git("rev-parse", "HEAD") };
  git("worktree", "add", "-qb", workspace.name, workspace.path);
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const task = {
    id: "apply", attempt: randomUUID(), thread: randomUUID(), binding: "fixture",
    agent, interactive: true, sandbox: "read-only", edits, testFile, workspace,
    pane: "block:" + randomUUID(), window: "window:" + randomUUID(),
  };
  const proposal = {
    result: "PRIVATE proposal", passed: true,
    edits: edits.map((path) => ({ path, before: "41", after: value + " /* PRIVATE edit */" })),
  };
  const message = JSON.stringify(proposal);
  const claim = { attempt: task.attempt, proof: digest(message) };
  const progress = {
    ...claim, state: "pending-apply", pane: task.pane, window: task.window,
    accepted: { id: randomUUID(), pid: 123 },
  };
  save("apply.progress", progress);
  // Keep the real Git checks and Node test. Only substitute the nested macOS sandbox.
  t.mock.method(childProcess, "spawn", (name, args, options) => {
    assert.equal(name, "/usr/bin/sandbox-exec");
    launches.push(options);
    started.resolve();
    if (env.NATIVE_SANDBOX) return spawn(name, args, options);
    return spawn(process.execPath, args.slice(args.indexOf(process.execPath) + 1), options);
  });
  syncBuiltinESMExports();
  const apply = (recheck = () => message) => applyInteractive(task, progress, recheck);
  const contents = (name) => readFileSync(join(workspace.path, name), "utf8");
  return { task, progress, claim, message, proposal, apply, contents, launches, started: started.promise };
}

function recorded(f, result, expected) {
  assert.deepEqual(result, { ...f.claim, ...expected });
  assert.deepEqual(read("apply.tested"), result);
  assert.equal(read("worker-change"), f.task.attempt);
}

test("apply claims once, runs the fixed test and publishes only its verified digest", async (t) => {
  const f = project(t);
  let checks = 0;
  const running = f.apply(() => {
    checks++;
    return f.message;
  });
  await Promise.race([f.started, running]);
  assert.deepEqual(read("apply.apply"), f.claim);
  assert.equal(read("apply.tested"), undefined);
  await assert.rejects(f.apply(), WorkerFailure);
  const result = await running;
  assert.ok(checks > 1);
  recorded(f, result, { check: { hash: interactiveSnapshot(f.task), exit: 0 } });
  assert.deepEqual(read("apply.progress"), f.progress);
  assert.equal(read("apply.decision"), undefined);
  for (const file of f.task.edits) {
    assert.equal(readFileSync(file, "utf8"), original);
    assert.equal(f.contents(file), original.replace("41", f.proposal.edits[0].after));
  }
  await assert.rejects(f.apply(), WorkerFailure);
  assert.deepEqual(read("apply.tested"), result);
  assert.equal(f.launches.length, 1);
});

test("rejects invalid bindings, scope and live evidence before claiming", async (t) => {
  const f = project(t);
  for (const patch of [
    { agent: "codex" }, { interactive: false }, { sandbox: "workspace-write" },
    { thread: "dst:" + randomUUID() }, { id: randomUUID() }, { edits: [] },
  ]) {
    const task = { ...f.task, ...patch };
    await assert.rejects(applyInteractive(task, f.progress, () => f.message), WorkerFailure);
  }
  for (const patch of [
    { state: "pending-review" }, { attempt: randomUUID() }, { pane: "other" },
    { window: "other" }, { accepted: null }, { proof: "PRIVATE proof" },
  ]) {
    const changed = { ...f.progress, ...patch };
    save("apply.progress", changed);
    await assert.rejects(applyInteractive(f.task, changed, () => f.message), WorkerFailure);
  }
  await assert.rejects(f.apply(), WorkerFailure);
  save("apply.progress", f.progress);
  await assert.rejects(f.apply(() => "PRIVATE invalid JSON"), WorkerFailure);
  await assert.rejects(f.apply(() => { throw new Error("PRIVATE source"); }), (error) =>
    error instanceof WorkerFailure && !error.stack.includes("PRIVATE"));
  await assert.rejects(applyInteractive(
    { ...f.task, testFile: "other.mjs" }, f.progress, () => f.message,
  ), WorkerFailure);
  await assert.rejects(f.apply(() => {
    save("apply.intent", { state: "retained", attempt: f.task.attempt });
    return f.message;
  }), WorkerFailure);
  assert.equal(read("apply.apply"), undefined);
  assert.equal(read("apply.tested"), undefined);
  assert.equal(read("worker-change"), undefined);
  assert.equal(f.contents("one.mjs"), original);
  assert.equal(f.launches.length, 0);
});

test("a prior test receipt alone prevents another claim", async (t) => {
  const f = project(t);
  const prior = { ...f.claim, failure: failure("inactive") };
  save("apply.tested", prior, true);
  await assert.rejects(f.apply(), WorkerFailure);
  assert.equal(read("apply.apply"), undefined);
  assert.deepEqual(read("apply.tested"), prior);
  assert.equal(f.launches.length, 0);
});

for (const [reason, code, change] of [
  ["the raw JSON changes", "turn-changed", (f) => f.message + "\n"],
  ["the claim changes", "inactive", (f) => save("apply.apply", { ...f.claim, proof: digest("other") })],
  ["progress changes", "inactive", (f) => save("apply.progress", { ...f.progress, listener: 456 })],
  ["recheck throws", "unconfirmed", () => { throw new Error("PRIVATE exception"); }],
]) {
  test("apply stops before the first edit when " + reason, async (t) => {
    const f = project(t);
    const result = await f.apply(() => {
      if (read("apply.apply")) return change(f) ?? f.message;
      return f.message;
    });
    recorded(f, result, { failure: failure(code) });
    assert.equal(f.contents("one.mjs"), original);
    assert.equal(f.launches.length, 0);
  });
}

test("takeover between edits preserves the earlier change and blocks testing", async (t) => {
  const f = project(t);
  const result = await f.apply(() => {
    if (f.contents("one.mjs") !== original)
      save("apply.intent", { state: "retained", attempt: f.task.attempt });
    return f.message;
  });
  recorded(f, result, { failure: failure("inactive") });
  assert.notEqual(f.contents("one.mjs"), original);
  assert.equal(f.contents("two.mjs"), original);
  assert.equal(f.launches.length, 0);
});

test("cancellation during testing blocks success without overwriting the decision", async (t) => {
  const f = project(t, "dst");
  const running = f.apply();
  await Promise.race([f.started, running]);
  assert.equal(f.launches.length, 1);
  const decision = { state: "cancelled", attempt: f.task.attempt };
  save("apply.decision", decision, true);
  recorded(f, await running, { failure: failure("inactive") });
  assert.deepEqual(read("apply.decision"), decision);
  assert.deepEqual(read("apply.progress"), f.progress);
});

test("a nonzero Node exit records a safe failure and cannot be retried", async (t) => {
  const f = project(t, "dst", "43");
  const result = await f.apply();
  recorded(f, result, { failure: failure("test-failed") });
  await assert.rejects(f.apply(), WorkerFailure);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(read("apply.tested"), result);
});

test("a competing receipt during testing is preserved and the listener is woken", async (t) => {
  const f = project(t);
  const running = f.apply();
  await Promise.race([f.started, running]);
  const other = { ...f.claim, failure: failure("test-launch") };
  save("apply.tested", other, true);
  assert.deepEqual(await running, { ...f.claim, failure: failure("unconfirmed") });
  assert.deepEqual(read("apply.tested"), other);
  assert.equal(read("worker-change"), f.task.attempt);
});

for (const stage of ["validation", "before rename", "between files", "before test", "last guard", "after test"]) {
  test("a real SIGTERM " + stage + " cannot confirm the delivery", async (t) => {
    const f = project(t);
    let sent = false, checks = 0, pretest = 0;
    const running = f.apply(() => {
      if (!sent && (
        stage === "validation" ||
        (stage === "before rename" && ++checks === 5) ||
        (stage === "last guard" && f.contents("two.mjs") !== original && ++pretest === 3) ||
        (stage === "between files" && f.contents("one.mjs") !== original) ||
        (stage === "before test" && f.contents("two.mjs") !== original) ||
        (stage === "after test" && f.launches.length)
      )) {
        sent = true;
        process.kill(process.pid, "SIGTERM");
      }
      return f.message;
    });
    if (stage === "validation") {
      await assert.rejects(running, WorkerFailure);
      assert.equal(read("apply.apply"), undefined);
      assert.equal(f.contents("one.mjs"), original);
    } else {
      recorded(f, await running, { failure: failure("inactive") });
      if (stage === "before rename") assert.equal(f.contents("one.mjs"), original);
      if (stage === "between files") assert.equal(f.contents("two.mjs"), original);
    }
    assert.equal(sent, true);
    assert.equal(f.launches.length, stage === "after test" ? 1 : 0);
  });
}

test("a missed wakeup does not contradict a published test receipt", async (t) => {
  const f = project(t);
  mkdirSync(join(inbox, "worker-change"));
  const result = await f.apply();
  assert.equal(result.check.exit, 0);
  assert.deepEqual(read("apply.tested"), result);
  await assert.rejects(f.apply(), WorkerFailure);
});

for (const name of signals) {
  test(name + " aborts the test and releases only the apply handlers", async (t) => {
    const other = () => {};
    process.on(name, other);
    const f = project(t);
    t.after(() => process.off(name, other));
    const existing = process.listeners(name);
    const running = f.apply();
    await Promise.race([f.started, running]);
    const added = process.listeners(name).filter((fn) => !existing.includes(fn));
    assert.equal(added.length, 1);
    added[0]();
    assert.equal(f.launches[0].signal.aborted, true);
    recorded(f, await running, { failure: failure("test-unconfirmed") });
    assert.deepEqual(process.listeners(name), existing);
  });
}
