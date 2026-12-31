import assert from "node:assert/strict";
import cp from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import modules, { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { inbox, state } from "../src/runtime.mjs";
import { nativeReadiness } from "../src/worker-native-idle.mjs";

const now = Date.parse("2026-01-01T00:02:00Z");
const done = now - 60000;
const iso = (ms) => new Date(ms).toISOString();

// Isolate native UI validation from the engines' own receipt stores.
// registerHooks is optional on older Node 22 releases.
async function completedReceipt() {
  const url = new URL("../src/worker-native-idle.mjs?completed", import.meta.url);
  const hook = modules.registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL !== url.href || specifier !== "./worker-receipt.mjs")
        return next(specifier, context);
      const stub = "export const evidence = (t, p, d) => t.attempt === d.attempt && p.attempt === d.attempt";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub) };
    },
  });
  try {
    const { nativeReadiness: check } = await import(url);
    return (...args) => check(...args) === "idle";
  } finally {
    hook.deregister();
  }
}

// In-memory files and a closed list of read-only commands. Stop the real receipt
// verifier at its first Git query, without opening any engine session files.
function fixture(ctx, engine) {
  const attempt = randomUUID();
  const task = {
    id: "audit", agent: engine, attempt, interactive: true, sandbox: "read-only",
    stage: "registration", started: done - 1000, binding: "1-2", label: "Worker-" + attempt,
    session: "session:" + randomUUID(), window: "window:" + randomUUID(), pane: "block:" + randomUUID(),
    workspace: { name: "wm-audit", path: "/fixture/wm-audit", sha: "a".repeat(40) },
    promptHash: "a".repeat(64),
  };
  const { window, pane } = task;
  const agy = engine === "agy";
  const accepted = {
    id: randomUUID(), pid: 23, length: 500, prefix: "b".repeat(64),
    ...(agy ? { identity: "c".repeat(64) } : {
      launcher: 22, foreground: 22, owner: 23, turn: 1, window, pane, promptHash: task.promptHash,
    }),
  };
  const progress = {
    attempt, window, pane, accepted, proof: agy ? "d".repeat(64) : accepted.prefix,
    state: "pending-review", stage: "done", at: done + 1,
    report: { result: "OK", tests: "Read guide", passed: true },
  };
  const decision = { attempt, state: "completed", verifiedAt: done + 2, checks: "Reviewed" };
  const files = new Map(["worker", "progress", "decision"].map((suffix, i) =>
    [join(inbox, "audit." + suffix), JSON.stringify([task, progress, decision][i])]));
  const hook = "rex__fixture__" + encodeURIComponent(pane) + ".json";
  const stat = { isFile: () => true, uid: process.getuid(), mode: 0o600, nlink: 1 };
  const registration = { ...stat, dev: 1, ino: 3, mtimeMs: done, ctimeMs: done };
  const workmux = {
    context: { backend: "rex", instance: "fixture" }, scope: { repository: process.cwd() },
    agents: [{
      agent_kind: "agy", agent_session_id: accepted.id, pane_id: pane, status: "done",
      workdir: task.workspace.path, worktree: task.workspace.name, branch: task.workspace.name,
      project_path: process.cwd(), window_name: task.label, updated_ts: done / 1000, elapsed_secs: 60,
    }],
  };
  const proc = { name: agy ? "agy" : "node", pid: agy ? 23 : 22, user_id: stat.uid, cwd: task.workspace.path };
  const record = { app: agy ? "antigravity" : "dsh-tui", state: "done", owner: { pid: 23 }, updated_at: iso(done) };
  const replies = {
    process: { child: { ...proc }, foreground: { ...proc } },
    program_status: { records: [record] },
    size: { columns: 49, rows: 40 }, format: { eof: true, content: "" },
  };
  const active = "window:" + randomUUID();
  const session = { session_id: task.session, active_window_id: active, windows: [
    { window_id: active, layers: [] },
    { window_id: window, label: task.label, layers: [{ blocks: [{ block_id: pane }] }] },
  ] };
  const hooks = agy ? [hook] : [];
  const unexpected = [];
  let receipts = 0;
  const calls = [];
  ctx.mock.method(Date, "now", () => now);
  ctx.mock.method(fs, "lstatSync", (path) => {
    if (path === join(inbox, "coordinator.json")) return { ino: 1n, birthtimeNs: 2n };
    if (path === join(state, hook)) return registration;
    return files.has(path) ? stat : undefined;
  });
  ctx.mock.method(fs, "readFileSync", (path) => files.get(path));
  ctx.mock.method(fs, "readdirSync", (path) => {
    if (path === state && agy) return hooks;
    unexpected.push("directory");
    throw new Error("Unexpected hook lookup");
  });
  ctx.mock.method(cp, "execFileSync", (file, args) => {
    const command = [file, ...args].join(" ");
    calls.push(command);
    if (agy && command === "workmux status --json") return JSON.stringify(workmux);
    if (command === "git rev-parse --absolute-git-dir") {
      receipts++;
      throw new Error("No original transcript in this fixture");
    }
    if (command === `rex --autostart=false session inspect ${task.session} --json`)
      return JSON.stringify(session);
    if (file === "rex" && args.at(-2) === "format" && args.includes(pane) &&
      args.includes(task.session) && JSON.parse(args.at(-1)).extra_cursor)
      return JSON.stringify(replies.format);
    for (const [method, result] of Object.entries(replies))
      if (command === `rex --autostart=false block call -s ${task.session} -b ${pane} ${method} {}`)
        return JSON.stringify(result);
    unexpected.push(file);
    throw new Error("Unexpected command");
  });
  syncBuiltinESMExports();
  ctx.after(() => {
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(unexpected, []);
  });
  function check(reachedReceipt = false, delay = 60) {
    receipts = 0;
    assert.notEqual(nativeReadiness(task, progress, decision, delay), "idle");
    assert.equal(receipts, Number(reachedReceipt));
  }
  return { task, progress, decision, files, registration, hooks, session, record, ...replies, check, workmux, calls };
}

for (const engine of ["agy", "dst"]) {
  test(engine + " accepts only the calibrated blank frame and original insertion point",
    { skip: !modules.registerHooks }, async (ctx) => {
      const inspect = await completedReceipt();
      const f = fixture(ctx, engine);
      const agy = engine === "agy";
      const border = "\x1b[0m\x1b[38;2;60;64;67m" + "─".repeat(49) + "\x1b[0m";
      const vt = (agy ? [
        border, "\x1b[0m\x1b[38;2;138;180;248m>\x1b[0m \x1b[0m\x1b[38;2;154;160;166m" +
          "Plan mode: research & plan only (shift+tab ...\x1b[0m", border, "", "\x1b[36;3H",
      ] : [
        "\x1b[2C\x1b[0m\x1b[38;5;102m╭" + "─".repeat(43) + "╮\x1b[0m",
        "\x1b[2C\x1b[0m\x1b[38;5;145m\u2338 \x1b[0m\x1b[1m\x1b[38;5;153m❯ \x1b[40C" +
          "\x1b[0m\x1b[38;5;145m\u26f6\x1b[0m",
        "\x1b[2C\x1b[0m\x1b[38;5;102m╰" + "─".repeat(43) + "╯\x1b[0m", "", "\x1b[35;7H",
      ]).join("\r\n");
      const check = () => inspect(f.task, f.progress, f.decision, 59);
      f.format.content = vt;
      assert.equal(check(), true);
      for (const altered of [
        vt.slice(0, -2) + "8H", vt.replace(agy ? "154;160;166" : "153m", "1m"),
        vt.replace(agy ? "Plan" : "❯ ", "draft"), vt.replace("\r\n", "\r\nextra\r\n"),
      ]) {
        f.format.content = altered;
        assert.equal(check(), false);
      }
      f.format.content = vt;
      f.format.eof = false;
      assert.equal(check(), false);
      f.format.eof = true;
      f.size.rows++;
      assert.equal(check(), false);
      f.size.rows--;
      Object.defineProperty(f.format, "content", { configurable: true, get() {
        f.process.foreground.pid = 999;
        return vt;
      } });
      assert.equal(check(), false);
      f.process.foreground.pid = agy ? 23 : 22;
      Object.defineProperty(f.format, "content", { value: vt });
      assert.equal(check(), true);
      let n = 0;
      Object.defineProperty(f.record, "state", { get: () => ++n === 1 ? "done" : "working" });
      assert.equal(check(), false);
    });
  test(engine + " retains an unknown composer even after a matching completed receipt",
    { skip: !modules.registerHooks }, async (ctx) => {
      const inspect = await completedReceipt();
      const f = fixture(ctx, engine);
      // Text supplied in a status record never establishes the native input state.
      f.record.message = "Empty input";
      const check = () => assert.equal(inspect(f.task, f.progress, f.decision, 60), false);
      check();
      const polls = () => f.calls.filter((cmd) => cmd.includes("program_status")).length;
      assert.equal(polls(), 3);
      f.calls.length = 0;
      let count = 0;
      Object.defineProperty(f.record, "state", { get: () => ++count === 1 ? "done" : "working" });
      check();
      assert.equal(polls(), 2);
    });

  test(engine + " requires original delivery, decision and background window", (ctx) => {
    const f = fixture(ctx, engine);
    f.check(true);
    for (const [obj, key, value] of [
      [f.task, "interactive", false], [f.task, "agent", "codex"], [f.task, "window", undefined],
      [f.progress, "state", "running"], [f.progress, "proof", "f".repeat(64)],
      [f.decision, "state", "cancelled"], [f.decision, "attempt", randomUUID()],
      [f.decision, "verifiedAt", now + 1], [f.session, "active_window_id", f.task.window],
    ]) {
      const old = obj[key];
      obj[key] = value;
      f.check();
      obj[key] = old;
    }
    f.files.set(join(inbox, "audit.intent"), '{"state":"retained"}');
    f.check();
  });

  test(engine + " requires one original Rex done owner, live process and elapsed time", (ctx) => {
    const f = fixture(ctx, engine);
    f.check(true);
    for (const delay of [0, 1.5, "60", NaN, 61]) f.check(false, delay);
    for (const time of [null, "", "2026", "2025-12-31", iso(f.task.started - 1),
      iso(done).replace("Z", "001Z"), iso(done + 1), iso(f.decision.verifiedAt), iso(now + 1)]) {
      f.record.updated_at = time;
      f.check();
    }
    f.record.updated_at = iso(f.decision.verifiedAt);
    f.check(false, 1);
    f.record.updated_at = "2026-01-01T08:01:00+08:00";
    f.check(true);
    f.record.updated_at = iso(done);
    for (const [obj, key, value] of [
      [f.record, "state", "idle"], [f.record, "app", "other"], [f.record.owner, "pid", 22],
      [f.record, "id", false], [f.record, "id", "secondary"],
      [f.process.foreground, "pid", 99], [f.process.child, "user_id", -1],
      [f.process.child, "cwd", "/other"], [f.process.child, "name", "sh"],
    ]) {
      const old = obj[key];
      obj[key] = value;
      f.check();
      obj[key] = old;
    }
    f.program_status.records.push({ app: "other", state: "working" });
    f.check();
  });
}

test("agy needs one stable, old enough Workmux registration even when Rex is done", (ctx) => {
  const f = fixture(ctx, "agy");
  f.check(true);
  const [agent] = f.workmux.agents;
  for (const patch of [{ status: "working" }, { agent_session_id: randomUUID() }, { branch: "other" }]) {
    f.workmux.agents = [{ ...agent, ...patch }];
    f.check();
  }
  f.workmux.agents = [agent, agent];
  f.check();
  f.workmux.agents = [agent];
  for (const key of ["mtimeMs", "ctimeMs"]) {
    for (const time of [undefined, f.task.started - 1, done + 1, f.decision.verifiedAt]) {
      f.registration[key] = time;
      f.check();
    }
    f.check(false, 1);
    f.registration[key] = done;
  }
  f.hooks.push("other__" + encodeURIComponent(f.task.pane) + ".json");
  f.check();
  f.hooks.length = 0;
  f.check();
});
