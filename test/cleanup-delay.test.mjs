import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Resolve all module-level paths inside the fixture before loading the Worker.
const root = process.cwd();
const home = mkdtempSync(join(tmpdir(), "cleanup-delay-"));
const paths = ["HOME", "CODEX_HOME", "XDG_STATE_HOME"].map(key => [key, process.env[key]]);
for (const [key] of paths) process.env[key] = home;
after(() => {
  process.chdir(root);
  for (const [key, value] of paths) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});
const { cleanup, keep, resource, takenOver } = await import("../src/worker-cleanup.mjs");
const { bindingID, read, save } = await import("../src/worker-state.mjs");
const { hash } = await import("../src/worker-receipt.mjs");
const { writePolicy } = await import("../src/local-policy.mjs");
const { inbox, state } = await import("../src/runtime.mjs");
const now = new Date(2026, 5, 1, 12).getTime();
const seconds = now / 1000;

function fixture(t, age = 60, delay = 60) {
  process.chdir(mkdtempSync(join(home, "repo-")));
  const cwd = process.cwd();
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  mkdirSync(state, { recursive: true });
  const thread = randomUUID(), attempt = randomUUID(), id = randomUUID(), turn = randomUUID();
  const session = "session:" + randomUUID(), window = "window:" + randomUUID();
  const pane = "block:" + randomUUID(), label = "Worker-" + attempt;
  const text = `[Workmux Worker sample / ${attempt}] read-only\nCheck`;
  const report = { result: "Done", tests: "Checked", passed: true };
  save("coordinator.json", { thread, repo: cwd, codexHome: home });
  const task = { id: "sample", attempt, thread, policy: randomUUID(), binding: bindingID(),
    agent: "codex", session, window, pane, label, workspace: { path: cwd, sha: "base" },
    started: now - 120000, sandbox: "read-only", promptHash: hash(text) };
  const policy = { id: task.policy, binding: task.binding, thread, cleanup: true, review: false, delay };
  writePolicy(".workers", policy);
  const decision = { attempt, state: "completed", verifiedAt: now - age * 1000 };
  const accepted = { id, turn, pid: 23, started: "original", instance: "fixture" };
  save("sample.worker", task);
  save("sample.decision", decision);
  save("sample.progress", { attempt, window, pane, accepted, state: "pending-review", report });
  writeFileSync(join(state, "fixture__" + encodeURIComponent(pane) + ".json"), JSON.stringify({
    pane_key: { backend: "rex", pane_id: pane, instance: "fixture" }, agent_kind: "codex",
    agent_session_id: id, workdir: cwd, owner: { pid: 23, started: "original" },
  }));
  const dir = join(home, "sessions", "2026", "06", "01");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "rollout-" + id + ".jsonl");
  const rows = [
    ["session_meta", { id, cwd, timestamp: new Date(task.started).toISOString() }],
    ["turn_context", { turn_id: turn, cwd, approval_policy: "never", sandbox_policy: { type: task.sandbox } }],
    ["event_msg", { type: "item_completed", turn_id: turn, thread_id: id,
      item: { type: "UserMessage", content: [{ type: "text", text }] } }],
    ["event_msg", { type: "task_complete", turn_id: turn, last_agent_message: JSON.stringify(report) }],
  ];
  writeFileSync(file, rows.map(([type, payload]) => JSON.stringify({ type, payload }) + "\n").join(""));
  const agent = { agent_kind: "codex", workdir: cwd, project_path: cwd, pane_id: pane,
    window_name: label, worktree: "main", status: "done", updated_ts: seconds - 60, elapsed_secs: 60 };
  const sibling = "block:" + randomUUID();
  const f = { task, decision, policy, file, agent, agents: [agent], sibling, now, pid: 23, base: "base",
    scans: 0, screens: 0, closes: 0, onFormat: () => {},
    sweep: (automatic = true) => cleanup(task, decision, automatic), status: () => resource(task, decision) };
  t.mock.method(Date, "now", () => f.now);
  t.mock.method(process, "kill", () => {
    if (f.absent) throw Object.assign(Error("Exited"), { code: "ESRCH" });
    return true;
  });
  t.mock.method(childProcess, "execFileSync", (name, args) => {
    if (name === "git") return args.includes("HEAD") ? f.base : "";
    if (name === "workmux") {
      f.scans++;
      return JSON.stringify({ context: { backend: "rex", instance: "fixture" },
        scope: { repository: cwd }, agents: f.absent ? [] : f.agents });
    }
    if (name !== "rex") throw Error("Unexpected command");
    const main = "window:" + thread;
    if (args.includes("session")) {
      const windows = [{ window_id: main, layers: [{ blocks: [{ block_id: sibling }] }] }];
      if (!f.absent) windows.push({ window_id: window, label, layers: [{ blocks: [{ block_id: pane }] }] });
      return JSON.stringify({ session_id: session, active_window_id: f.focus ? window : main, windows });
    }
    if (args.includes("close")) { f.closes++; throw Error("Lost reply"); }
    if (args.includes("format")) f.onFormat(++f.screens);
    const child = { name: "codex", user_id: process.getuid(), pid: f.pid, cwd };
    if (args.includes("process")) f.onProcess?.(child);
    const content = "────────\n\x1b[0m\x1b[1m›\x1b[0m \x1b[0m\x1b[2mAsk Codex to do anything\x1b[0m\n────────\nstatus\nhelp";
    return JSON.stringify({
      program_status: { records: [{ app: "codex", state: "done", owner: { pid: 23 },
        updated_at: new Date(task.started).toISOString() }] },
      process: { child, foreground: child }, format: { content: f.input ? "unknown" : content },
    }[args.at(-2)]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); process.chdir(root); });
  return f;
}

test("verification and done age run concurrently, then an uncertain close is read-only", (t) => {
  const f = fixture(t, 59);
  assert.equal(f.sweep(), now + 1000);
  assert.equal(f.scans, 0);
  f.now += 1000;
  f.sweep();
  assert.equal(f.status().state, "unconfirmed");
  f.sweep();
  f.sweep(false);
  assert.equal(f.closes, 1);
});

for (const [field, value] of [["updated_ts", seconds - 7], ["elapsed_secs", 7]]) {
  test("waits only the remaining " + field + " interval and rechecks", (t) => {
    const f = fixture(t, 10, 10);
    f.agent[field] = value;
    assert.equal(f.sweep(), now + 3000);
    assert.equal(f.status().state, "deferred");
    assert.equal(f.closes, 0);
    f.now += 3000;
    f.agent.elapsed_secs = 10;
    f.sweep();
    assert.equal(f.closes, 1);
  });
}

for (const key of ["focus", "input", "lateFocus", "offlineComposer"]) {
  test("temporary " + key + " persists a deadline without claiming takeover", (t) => {
    const f = fixture(t);
    f.onFormat = () => {
      if (f.lateFocus) f.focus = true;
      if (f.offlineComposer) throw Error("No screen");
    };
    f[key] = true;
    const due = f.sweep(), scans = f.scans;
    assert.equal(f.status().state, "deferred");
    assert.equal(read("sample.intent"), undefined);
    assert.ok(due > now && due === f.status().due);
    f[key] = f.focus = false;
    f.now = due - 1;
    assert.equal(f.sweep(), due);
    assert.equal(f.scans, scans);
    f.now++;
    f.sweep();
    assert.equal(f.closes, 1);
  });
}

for (const [key, change] of Object.entries({
  process: f => { f.pid++; },
  receipt: () => writeFileSync(join(inbox, "sample.progress"), "{"),
  attempt: () => save("sample.progress", { ...read("sample.progress"), attempt: randomUUID() }),
  duplicate: f => { f.agents.push({ ...f.agent }); },
  conflictingOwner: f => { f.agents.push({ ...f.agent, agent_kind: "agy", window_name: "other" }); },
  sameSession: f => { f.agents.push({ ...f.agent, pane_id: f.sibling }); },
  missing: f => { delete f.agent.elapsed_secs; },
  negative: f => { f.agent.elapsed_secs = -1; },
  fractional: f => { f.agent.elapsed_secs = 60.1; },
  excessive: f => { f.agent.elapsed_secs = Number.MAX_SAFE_INTEGER; },
  future: f => { f.agent.updated_ts = f.now / 1000 + 1; },
  stale: f => { f.agent.updated_ts = seconds - 121; },
  text: f => { f.agent.updated_ts = "0"; },
  working: f => { f.agent.status = "working"; },
  workspace: f => { f.base = "changed"; },
  turn: f => { writeFileSync(f.file, ""); },
  policy: () => writePolicy(".workers"),
  lateTurn: f => { f.onFormat = () => writeFileSync(f.file, ""); },
  latePolicy: f => { f.onFormat = () => writePolicy(".workers"); },
  lateWorkspace: f => { f.onFormat = () => { f.base = "changed"; }; },
  lateProcess: f => { f.onFormat = () => { f.pid++; }; },
  lateRegistration: f => { f.onFormat = () => { delete f.agent.updated_ts; }; },
})) {
  test("deferral ends without takeover on " + key, (t) => {
    const f = fixture(t);
    f.focus = true;
    f.now = f.sweep();
    assert.ok(f.now > now);
    f.focus = false;
    change(f);
    f.sweep();
    assert.equal(f.status().state, key === "receipt" ? "failed" : "retained");
    assert.equal(takenOver(f.task), false);
    const scans = f.scans;
    f.now += 120000;
    f.sweep();
    assert.equal(f.scans, scans);
    assert.equal(f.closes, 0);
  });
}

for (const age of [NaN, -1, 121]) {
  test("refuses invalid verification age " + age, (t) => {
    const f = fixture(t, age);
    assert.equal(f.sweep(), undefined);
    assert.equal(f.status().state, "retained");
    f.sweep(false);
    assert.equal(f.scans, 0);
    assert.equal(f.closes, 0);
  });
}

test("a matching label outside the target session does not block cleanup", (t) => {
  const f = fixture(t);
  f.agents.push({ ...f.agent, pane_id: "block:" + randomUUID() });
  f.sweep();
  assert.equal(f.closes, 1);
});

test("manual cleanup skips the wait even without automatic enrollment", (t) => {
  const f = fixture(t, 0);
  writePolicy(".workers");
  Object.assign(f.agent, { updated_ts: seconds, elapsed_secs: 0 });
  f.sweep(false);
  assert.equal(f.closes, 1);
});

for (const [reason, change] of Object.entries({
  "agent-changed": f => f.agents.push({ ...f.agent, pane_id: f.sibling }),
  "invalid-done-time": f => { f.agent.elapsed_secs = -1; },
})) {
  test("manual cleanup still rejects " + reason, (t) => {
    const f = fixture(t, 1);
    change(f);
    f.sweep(false);
    assert.equal(f.closes, 0);
    assert.equal(f.status().reason, reason);
  });
}

test("a reserved close only reconciles even if verification is now in the future", (t) => {
  const f = fixture(t);
  f.sweep();
  assert.equal(f.status().state, "unconfirmed");
  f.now = f.decision.verifiedAt - 1;
  f.sweep(false);
  assert.equal(f.status().state, "unconfirmed");
  f.absent = true;
  f.sweep();
  assert.equal(f.status().state, "cleaned");
  assert.equal(f.closes, 1);
});

for (const fault of ["pid", "unreadable"]) {
  test("a single process fault permanently stops automatic cleanup: " + fault, (t) => {
    const f = fixture(t);
    f.onProcess = child => {
      delete f.onProcess;
      if (fault === "unreadable") throw Error("Process unavailable");
      child.pid++;
    };
    f.sweep();
    assert.equal(f.status().state, fault === "pid" ? "retained" : "failed");
    assert.equal(f.screens, 0);
    assert.equal(takenOver(f.task), false);
    f.now += 120000;
    f.sweep();
    assert.equal(f.closes, 0);
  });
}

for (const [name, change] of Object.entries({
  policy: () => writePolicy(".workers"),
  workmux: f => { f.agent.status = "working"; },
  base: f => { f.base = "new"; },
  clock: f => { f.now = f.decision.verifiedAt - 1; },
  process: f => { f.pid++; },
  progress: () => save("sample.progress", { ...read("sample.progress"), attempt: randomUUID() }),
  turn: f => appendFileSync(f.file, JSON.stringify({ type: "turn_context", payload: { turn_id: randomUUID() } }) + "\n"),
  manualTurn: f => writeFileSync(f.file, ""),
  keep: f => keep(f.task, "takeover"),
})) {
  test("rechecks " + name + " after the second screen read", (t) => {
    const f = fixture(t);
    f.onFormat = count => { if (count === 2) change(f); };
    const manual = name === "manualTurn";
    f.sweep(!manual);
    assert.equal(f.screens, 2);
    assert.equal(f.closes, 0);
    assert.equal(f.status().state, "retained");
    assert.equal(takenOver(f.task), manual || name === "keep");
    if (manual) assert.equal(f.status().reason, "turn-or-evidence-changed");
  });
}

test("a new done timestamp during the last screen read restarts the delay", (t) => {
  const f = fixture(t);
  f.onFormat = count => { if (count === 2) f.agent.updated_ts += 59; };
  f.sweep();
  assert.equal(f.status().state, "deferred");
  assert.equal(f.closes, 0);
});

for (const takeover of [false, true]) {
  test("old automatic retention needs an explicit sweep and honors later keep " + takeover, (t) => {
    const f = fixture(t);
    const old = { attempt: f.task.attempt, at: now, state: "retained",
      reason: "process-or-input-changed", automatic: true };
    save("sample.intent", old);
    f.sweep();
    assert.equal(takenOver(f.task), true, "upgrading must not revive an old plan");
    assert.equal(f.closes, 0);
    if (takeover) keep(f.task, "takeover");
    cleanup(f.task, f.decision, true, f.policy, () => true);
    cleanup(f.task, f.decision, true, f.policy, () => true);
    assert.deepEqual(read("sample.intent"), old);
    assert.equal(takenOver(f.task), true);
    assert.equal(f.status().state, takeover ? "retained" : "unconfirmed");
    assert.equal(f.closes, takeover ? 0 : 1);
  });
}

test("manual keep wins over deferred checks", (t) => {
  const f = fixture(t);
  f.focus = true;
  f.sweep();
  keep(f.task, "takeover");
  f.focus = false;
  f.now += 120000;
  f.sweep();
  f.sweep(false);
  assert.equal(f.status().reason, "takeover");
  assert.equal(f.closes, 0);
});

const { pinRetirement, lateCancellation } = await import("../src/worker-retirement.mjs");
function cancelled(t, late = false) {
  const f = fixture(t, 60, 10);
  f.task.stage = "registration";
  f.policy.retire = true;
  writePolicy(".workers", f.policy);
  f.decision = { state: "cancelled", cancelledAt: now - 60000, attempt: f.task.attempt };
  save("sample.worker", f.task);
  save("sample.decision", f.decision);
  const p = { ...read("sample.progress"), at: now - 60000, stage: "done" };
  if (late) {
    const { report, ...working } = p;
    Object.assign(working, { state: "running", stage: "working" });
    save("sample.progress", working);
    lateCancellation(f.task, working, f.decision, { state: p.state, stage: p.stage, report });
    f.now += 12000;
  } else {
    pinRetirement(f.task, p);
    save("sample.progress", p);
  }
  f.named = (preview = false, current = () => true) =>
    cleanup(f.task, f.decision, true, f.policy, current, preview ? "preview" : "retire");
  return f;
}

test("Retirement pins commandless reports even before serialization", t => {
  const f = cancelled(t);
  const p = read("sample.progress");
  p.report.checked = undefined;
  delete p.retirementHash;
  pinRetirement(f.task, p);
  assert.ok(p.retirementHash);
});

test("Retirement never adopts later transcript edits during a named sweep", t => {
  const f = cancelled(t);
  const file = readFileSync(f.file, "utf8");
  writeFileSync(f.file, file.replace('"type":"task_complete"', '"extra":true,"type":"task_complete"'));
  assert.equal(f.named(true)?.state, "retained");
  f.named();
  assert.equal(f.closes, 0);
});

test("Retirement keeps a late cancellation linked to the original observation", t => {
  const f = cancelled(t, true);
  const p = read("sample.progress");
  assert.equal(p.state, "running");
  assert.equal(f.named(true).state, "ready");
  p.accepted.turn = randomUUID();
  save("sample.progress", p);
  f.named();
  assert.equal(f.closes, 0);
});

test("Retirement cannot replace a failed first observation with later evidence", t => {
  const f = cancelled(t);
  const { report, accepted, attempt, window, pane } = read("sample.progress");
  const p = { accepted, attempt, window, pane, state: "running", stage: "working" };
  save("sample.progress", p);
  const finish = () => lateCancellation(f.task, p, f.decision, { state: "pending-review", stage: "done", report });
  const file = readFileSync(f.file);
  writeFileSync(f.file, "");
  finish();
  writeFileSync(f.file, file);
  finish();
  f.now += 12000;
  f.named();
  assert.equal(f.closes, 0);
  assert.deepEqual(read("sample.progress"), p);
});

for (const [name, change] of Object.entries({
  draft: f => { f.input = true; },
  owner: f => { f.pid++; },
  base: f => { f.base = "advanced"; },
})) test("Retirement catches a changed " + name + " during the second listener check", t => {
  const f = cancelled(t);
  let checks = 0;
  f.named(false, () => { if (++checks === 2) change(f); return true; });
  assert.equal(checks, 2);
  assert.equal(f.closes, 0);
});

for (const [name, change] of Object.entries({
  focus: f => { f.focus = true; },
  policy: () => writePolicy(".workers"),
  keep: f => keep(f.task, "takeover"),
  decision: f => save("sample.decision", { ...f.decision, cancelledAt: 0 }),
  turn: f => writeFileSync(f.file, ""),
})) test("Retirement rechecks " + name + " after slow final listener validation", t => {
  const f = cancelled(t);
  assert.equal(f.named(true).state, "ready");
  const result = f.named(true, () => { change(f); return true; });
  assert.notEqual(result.state, "ready");
  f.named();
  assert.equal(f.closes, 0);
});

test("Retirement rechecks actual auto authorization and preserves an uncertain close", t => {
  const f = cancelled(t);
  cleanup(f.task, f.decision, true);
  assert.equal(f.closes, 1);
  assert.equal(read("sample.intent").state, "unconfirmed");
  cleanup(f.task, f.decision, true);
  f.named();
  assert.equal(f.closes, 1);
  f.absent = true;
  cleanup(f.task, f.decision, true);
  assert.equal(read("sample.resource").state, "cleaned");
  assert.deepEqual(read("sample.decision"), f.decision);
});

for (const [name, change] of Object.entries({
  "new owner": f => { f.pid++; },
  "new done time": f => { f.agent.updated_ts = seconds; },
  "changed working state": f => { f.agent.status = "working"; },
  "changed head": f => { f.base = "advanced"; },
  "revoked policy": () => writePolicy(".workers"),
})) test("Retirement rejects " + name + " during the final screen read", t => {
  const f = cancelled(t);
  f.onFormat = n => { if (n === 3) change(f); };
  f.named();
  assert.equal(f.screens, 3);
  assert.equal(f.closes, 0);
});

test("Retirement checks strict turn termination and never closes a draft or a taken-over pane", t => {
  const f = cancelled(t);
  const rows = readFileSync(f.file, "utf8").trim().split("\n").map(s => JSON.parse(s));
  const original = rows.pop();
  const p = read("sample.progress");
  delete p.retirementHash;
  delete p.retirementReceipt;
  save("sample.progress", p);
  for (const item of [
    { type: "turn_context", payload: { turn_id: randomUUID() } },
    { type: "event_msg", payload: { type: "item_started", turn_id: p.accepted.turn,
      item: { type: "CommandExecution", id: "unfinished" } } },
    { type: "event_msg", payload: { type: "turn_aborted", turn_id: p.accepted.turn } },
  ]) {
    writeFileSync(f.file, [...rows, item, original].map(s => JSON.stringify(s)).join("\n") + "\n");
    assert.equal(f.named().state, "retained");
  }
  writeFileSync(f.file, [...rows, original].map(s => JSON.stringify(s)).join("\n") + "\n");
  f.input = true;
  assert.equal(f.named().state, "deferred");
  f.input = false;
  keep(f.task, "takeover");
  assert.equal(f.named().reason, "takeover");
  assert.equal(f.closes, 0);
});
