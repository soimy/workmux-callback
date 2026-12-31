import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const cli = resolve(import.meta.dirname, "../bin/workmux-callback.mjs");
const model = "gemini-4-neon-high";
const flags = ["--interactive", "--agent", "agy", "--read-only", "--model", model];
const deny = ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
const report = { result: "Title matches", tests: "Read guide", passed: true };
const proposal = {
  result: "Update headings", passed: true, edits: [
    { path: "guide.md", before: "Guide", after: "Updated guide" },
    { path: "notes.md", before: "Notes", after: "Updated notes" },
  ],
};
const testFile = "test/guide.test.mjs";
const editFlags = [...flags.filter((v) => v !== "--read-only"),
  ...proposal.edits.flatMap(({ path }) => ["--edit", path]), "--test-file", testFile];

// CLI children can launch only Git and the isolated fixture's Node test.
function replacements() {
  const cp = require("node:child_process");
  const fs = require("node:fs");
  const { join } = require("node:path");
  const home = process.env.HOME;
  const root = process.cwd();
  if (process.env.TERMINAL) Object.defineProperty(process.stdin, "isTTY", { value: true });
  const exec = cp.execFileSync;
  const spawn = cp.spawn;
  const log = (name, args) => fs.appendFileSync(join(home, name), JSON.stringify(args) + "\n");
  const config = () => JSON.parse(fs.readFileSync(join(home, "fixture")));
  let replaced = false;
  let switched;
  cp.execFileSync = (name, args, opts) => {
    if (name === "git") {
      const result = exec(name, args, opts);
      if (args.includes("cat-file") && args.at(-1) === config().wrongBlob) return "mismatch\n";
      if (replaced === "change" && args.join(" ") === "rev-parse HEAD") {
        const f = config();
        fs.writeFileSync(join(f.path, "new-file"), "changed");
      }
      if (args.includes("--literal-pathspecs")) {
        const f = config();
        replaced = f.latePid;
        switched = f.switched;
        if (f.lateAttempt) {
          const file = join(root, ".local/workmux-callback/audit.worker");
          fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), attempt: require("node:crypto").randomUUID() }));
        }
        if (f.lateGrant) fs.appendFileSync(f.lateGrant, "ApplyProjectPermissionGrants: applying grants\n");
      }
      return result;
    }
    const f = config();
    const { session, pane, window, status, pid, path } = f;
    const json = JSON.stringify;
    if (name === "ps" && json(args) === json(["-p", String(pid), "-o", "lstart="])) {
      if (f.keepDuringCheck) {
        fs.writeFileSync(join(root, ".local/workmux-callback/audit.intent"), json({
          attempt: f.keepDuringCheck, state: "retained", reason: "takeover",
        }), { mode: 0o600 });
      }
      return f.processStart ?? "Thu Dec 31 00:01:02 2026\n";
    }
    if (name === "/usr/bin/osascript" && args.at(-3) === "--") {
      const progress = JSON.parse(fs.readFileSync(join(root, ".local/workmux-callback/audit.progress")));
      log("atNotification", progress.permissionWait ?? null);
      log("notifications", args.slice(-2));
      if (f.notificationError) throw Error("Synthetic notification error");
      return "";
    }
    if (name === "codex" && args.includes("--help")) return "queue --resume";
    if (name === "workmux" && args[0] === "add") {
      log("adds", args);
      const branch = args.at(-1);
      exec("git", ["worktree", "add", "-qb", branch, path, args[args.indexOf("--base") + 1]], opts);
      return json({ branch, worktree_path: path, post_create_hooks_run: 0 });
    }
    if (name === "workmux" && args[0] === "status") {
      const a = {
        pane_id: pane, workdir: path, project_path: root, worktree: "wm-audit",
        branch: "wm-audit", status, agent_kind: "agy", window_name: f.label,
      };
      return json({
        context: { backend: "rex", instance: "fixture" }, scope: { repository: root },
        agents: !f.label || f.noAgent ? [] : f.duplicate ? [a, a] : [a],
      });
    }
    if (name === "rex" && args.includes(session)) {
      if (args.includes("session")) {
        const windows = f.label ? [{
          window_id: window, label: replaced === "rename" ? "renamed" : f.rexLabel ?? f.label,
          layers: [{ blocks: [{ block_id: f.rexPane ?? pane }] }],
        }] : [];
        if (f.duplicateLabel) windows.push({ window_id: "window:" + f.duplicateLabel, label: f.label, layers: [] });
        return json({ session_id: session, windows });
      }
      if (args.includes("window")) {
        log("launches", args);
        return json({ window_id: window, block_ids: [pane] });
      }
      if (args.includes("ls")) return pane;
      if (args.includes(pane)) {
        if (args.includes("inspect")) return json({ block: { window_id: window } });
        if (args.includes("process")) {
          const child = { name: "agy", user_id: process.getuid(), cwd: path, pid: replaced === true ? pid + 1 : pid };
          return json({ child, foreground: { ...child, ...f.foreground } });
        }
        if (args.includes("program_status")) return json({
          records: [{ app: "antigravity", owner: { pid }, state: status, ...f.osc }],
        });
      }
    }
    if (name === "lsof" && json(args) === json(["-p", String(pid), "-Fn"])) {
      log("lookups", args);
      return ["p" + pid, ...(switched ?? f.files).flatMap((p, index) => ["f" + index, "n" + p]), ""].join("\n");
    }
    log("unexpected", name);
    throw Error("Unexpected operation");
  };
  cp.spawnSync = (name, args) => {
    if (name !== "codex" || args[0] !== "queue") throw Error("Unexpected spawn");
    log("queue", args);
    return { status: config().queueError ? 1 : 0, stderr: "" };
  };
  cp.spawn = (name, args, opts) => {
    if (name === "/usr/bin/sandbox-exec" && opts.cwd === config().path && args.at(-1) === "test/guide.test.mjs") {
      const node = args.indexOf(process.execPath);
      if (node < 0 || args[node + 1] !== "--permission") throw Error("Unexpected test launch");
      log("tests", { cwd: opts.cwd, args, env: opts.env });
      if (process.env.NATIVE_SANDBOX) return spawn(name, args, opts);
      return spawn(process.execPath, args.slice(node + 1), opts);
    }
    if (name !== "rex" || !args.includes("do")) throw Error("Unexpected spawn");
    log("listeners", args.at(-1));
    const stdout = new (require("node:stream").PassThrough)();
    setInterval(() => stdout.write("event\n"), 100);
    return { stdout, on() {}, kill() {} };
  };
  require("node:module").syncBuiltinESMExports();
}

async function until(ready) {
  for (let i = 0; i < 160; i++) {
    if (ready()) return;
    await delay(50);
  }
  assert.fail("Timed out waiting for synthetic Worker");
}

function project(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-test-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "main project");
  mkdirSync(cwd);
  const loader = join(home, "loader.cjs");
  writeFileSync(loader, "(" + replacements.toString() + ")();");
  const env = {
    HOME: home, PATH: home + ":" + process.env.PATH, XDG_STATE_HOME: join(home, "state"),
    CODEX_THREAD_ID: randomUUID(), NODE_OPTIONS: "--import=" + pathToFileURL(loader).href,
  };
  const opts = { cwd, env, encoding: "utf8", stdio: "pipe" };
  const id = randomUUID();
  const root = join(home, ".gemini/antigravity-cli");
  const db = join(root, "conversations", id + ".db");
  const log = join(root, "log/cli-20261230_125912.log");
  const folder = join(root, "brain", id, ".system_generated/logs");
  const transcript = join(folder, "transcript_full.jsonl");
  const config = {
    session: "session:" + randomUUID(), window: "window:" + randomUUID(), pane: "block:" + randomUUID(),
    path: join(home, "worker tree"), pid: 43, status: "working", files: [db, db + "-wal", db, log, log, log, log],
  };
  const update = (next) => {
    Object.assign(config, next);
    writeFileSync(join(home, "next"), JSON.stringify(config));
    renameSync(join(home, "next"), join(home, "fixture"));
  };
  update({});
  const inbox = join(cwd, ".local/workmux-callback");
  const lines = (file) => existsSync(join(home, file))
    ? readFileSync(join(home, file), "utf8").trim().split("\n").map(JSON.parse) : [];
  const state = (key) => {
    const path = join(inbox, key);
    return existsSync(path) && JSON.parse(readFileSync(path));
  };
  const git = (...args) => execFileSync("git", args, opts);
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], opts);
  const terminal = (...args) => JSON.parse(execFileSync(process.execPath, [cli, "worker", ...args], {
    ...opts, env: { ...env, CODEX_THREAD_ID: "", TERMINAL: "1" },
  }));
  const cmd = (action, ...args) => JSON.parse(run("worker", action, "audit", ...args));
  const args = ["--session", config.session, "--brief", "Read guide.md $(touch injected)"];
  for (const name of ["rex", "workmux", "agy", "codex"]) writeFileSync(join(home, name), "");
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(cwd, "guide.md"), "Guide\n");
  writeFileSync(join(cwd, "notes.md"), "Notes\n");
  mkdirSync(join(cwd, "test"));
  writeFileSync(join(cwd, testFile), 'import { readFileSync } from "node:fs";\n' +
    'import assert from "node:assert/strict";\n' +
    'assert.equal(readFileSync("guide.md", "utf8"), "Updated guide\\n");\n' +
    'assert.equal(readFileSync("notes.md", "utf8"), "Updated notes\\n");\n');
  git("add", "guide.md", "notes.md", testFile);
  git("commit", "-qm", "base");
  run("bind");
  async function start() {
    const watcher = spawn(process.execPath, [cli, "watch", "--session", config.session, "--auto-choose"], opts);
    const exit = once(watcher, "exit");
    const stop = async () => {
      if (watcher.exitCode === null && !watcher.signalCode) watcher.kill();
      await exit;
    };
    t.after(stop);
    await until(() => state("worker-listener")?.pid === watcher.pid);
    assert.equal(state("worker-listener").labels, 1);
    assert.equal(state("worker-listener").interactive, 1);
    assert.equal(state("worker-listener").edits, 1);
    return stop;
  }
  return { home, cwd, root, folder, db, log, transcript, config, update, id, env, opts, args,
    state, lines, run, cmd, start, git, inbox, terminal };
}

test("native agy dispatch advertises the exact model and rejects unproved combinations before provisioning", (t) => {
  const f = project(t);
  assert.match(f.run("--help"), /--interactive .*--agent agy .*--model gemini-4-neon-high/);
  assert.throws(() => f.cmd("dispatch", ...f.args, ...editFlags, "--effort", "low"),
    /--read-only.*--edit FILE.*--test-file/);
  for (const bad of [
    ["--agent", "agy", "--read-only"], ["--agent", "dst", "--read-only"], [...flags, "--headless"],
    [...flags, "--effort", "low"], flags.slice(0, -2), flags.slice(1), [...flags.slice(0, -1), "auto"],
    ["--effort", "low", ...flags, "--effort", "high"], ["--agent", "dst", ...flags],
    ["--model", "fallback", ...flags],
    flags.filter((v) => v !== "--read-only"), flags.map((v) => v === "agy" ? "dst" : v),
    [...flags, "--edit", "guide.md", "--test-file", "test/guide.test.mjs"],
  ]) assert.throws(() => f.cmd("dispatch", ...f.args, ...bad), /interactive/i);
  for (const bad of [
    editFlags.slice(0, -2), [...editFlags, "--edit", "guide.md"], [...editFlags, "--edit", testFile],
  ]) assert.throws(() => f.cmd("dispatch", ...f.args, ...bad), /edit/i);
  assert.throws(() => f.run("github", "dispatch", randomUUID(), ...f.args, ...flags), /workmux-callback/);
  assert.equal(f.state("audit.worker"), false);
  assert.equal(f.lines("adds").length, 0);
});

test("explicit agy labels cannot hide credential-shaped IDs in permission notices", (t) => {
  const f = project(t);
  assert.throws(() => f.run("worker", "dispatch", "sk-private", ...f.args, ...flags,
    "--title", "review"), /Invalid Worker title/);
  assert.equal(f.state("sk-private.worker"), false);
  assert.equal(f.lines("notifications").length, 0);
});

const permission = { state: "blocked", kind: "permission", message: "Trust Folder PRIVATE" };

async function dispatch(t, { effort = [], automatic = false, edit = false, waiting = false, planned = false } = {}) {
  const f = project(t);
  if (automatic) f.terminal("enable", "--auto-review", "--auto-cleanup", "--delay", "1");
  const stop = await f.start();
  const { config, env, root, id, lines, state } = f;
  if (planned) f.run("worker", "plan", "guide", "--steps", "audit", "--parallel", "1", "--minutes", "15",
    ...(edit ? ["--audit", "audit+review"] : []));
  const args = [...(edit ? editFlags : flags), ...(planned ? ["--plan", "guide"] : [])];
  const child = spawn(process.execPath, [cli, "worker", "dispatch", "audit", ...f.args, ...args, ...effort], f.opts);
  const exit = once(child, "close");
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  await until(() => child.exitCode !== null || state("audit.worker")?.pane);
  assert.equal(lines("launches").length, 1, "expected one native TUI launch");
  const task = state("audit.worker");
  const launch = lines("launches")[0];
  assert.equal(task.label, edit ? "audit · 开发 · agy" : "audit · 只读 · agy");
  assert.equal(launch[launch.indexOf(config.session) + 1], task.label);
  const agents = join(env.XDG_STATE_HOME, "workmux/agents");
  for (const dir of [agents, join(root, "conversations"), join(root, "log"), f.folder])
    mkdirSync(dir, { recursive: true });
  const registration = join(agents, "rex__fixture__" + encodeURIComponent(config.pane) + ".json");
  writeFileSync(registration, JSON.stringify({
    pane_key: { backend: "rex", instance: "fixture", pane_id: config.pane },
    owner: { pid: config.pid, started: (Date.now() / 1000).toFixed(3) + "123" },
    agent_kind: "agy", workdir: config.path,
  }));
  writeFileSync(f.db, "");
  const cleared = 'ApplyProjectPermissionGrants: no grants for project "CLI Project", cleared project permissions';
  const selected = 'Propagating selected model override to backend: label="Gemini Neon (High)"';
  const init = [
    "Creating CLI server backend: product=antigravity workspaceDirs=[" + config.path +
      "] appDataDir=" + root + " languageServer=true codeAssist=true",
    "CLI settings initialized: permissions=&{Allow:[] Deny:[" + deny.join(" ") +
      "] Ask:[] V2Migrated:false}, toolPermission=request-review",
    "--sandbox: enabling terminal sandbox for this session",
    cleared, "failed to apply model override", selected,
    "Created conversation " + id + " (backend=BACKEND_TYPE_UNSPECIFIED)",
    cleared, selected,
  ].map((s) => "I1230 12:59:12.000000 cli.go:12] " + s + "\n").join("");
  writeFileSync(f.log, init);
  const created_at = new Date(task.started).toISOString().replace(/\.\d+Z$/, "Z");
  const localTime = new Date(task.started + 8 * 3600000).toISOString().replace(/\.\d+Z$/, "+08:00");
  const counters = { model, input_tokens: 12, cache_read_tokens: 0, output_tokens: 4 };
  const step = (step_index, type, patch) => ({
    step_index, created_at, type, status: "DONE", source: "MODEL", ...patch,
  });
  const reads = edit ? proposal.edits : proposal.edits.slice(0, 1);
  const rows = [
    step(0, "USER_INPUT", { source: "USER_EXPLICIT",
      content: "<USER_REQUEST>\n" + launch.at(-1) + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPRIVATE\n</ADDITIONAL_METADATA>" }),
    step(1, "PLANNER_RESPONSE", { ...counters, response_id: "fixture-planner",
      tool_calls: reads.map(({ path }) => ({ name: "read_file", args: { Path: join(config.path, path) } })),
    }),
    ...reads.map(({ before }, i) => step(i + 2, "GENERIC", {
      content: "Created At: " + localTime + "\nCompleted At: " + localTime + "\nShowing lines 1-1 of 1\n" + before,
    })),
    step(2 + reads.length, "PLANNER_RESPONSE", { ...counters, response_id: "fixture-final",
      content: JSON.stringify(edit ? proposal : report),
    }),
  ];
  const record = (values) => writeFileSync(f.transcript, values.map((r) => JSON.stringify(r) + "\n").join(""));
  record(rows.slice(0, 3));
  f.update({ label: task.label, ...(waiting ? { noAgent: true, osc: permission } : {}) });
  assert.equal((await exit)[0], waiting ? 1 : 0, "unexpected dispatch exit");
  const initial = JSON.parse(output);
  if (waiting) {
    await stop();
    return { ...f, task, registration, init, rows, record, initial };
  }
  assert.equal(initial.state, "running");
  record(rows);
  f.update({ status: "done" });
  await until(() => state("audit.progress")?.delivery === "queued");
  await stop();
  return { ...f, launch, init, rows, record, task, registration };
}

test("native agy running, pending review, restart, verify and retain the same TUI without screen access", async (t) => {
  const f = await dispatch(t, { effort: ["--effort", "high"], automatic: true });
  const { config, launch, task } = f;
  assert.ok(launch.includes("--focus=false") && launch.includes("--shell=none"));
  assert.equal(launch[launch.indexOf("-c") + 1], config.path);
  assert.equal(task.workspace.name, "wm-audit");
  assert.notEqual(config.path, f.cwd);
  const command = launch.slice(launch.indexOf("--") + 1);
  assert.deepEqual(command.slice(0, -3), [
    "agy", "--no-server", "--sandbox", "--mode", "plan", "--model", model, "--settings",
  ]);
  assert.deepEqual(JSON.parse(command.at(-3)), { toolPermission: "request-review", permissions: { deny } });
  assert.equal(command.at(-2), "--prompt-interactive");
  assert.ok(command.at(-1).endsWith(f.args.at(-1)));
  const status = f.cmd("status");
  assert.equal(status.state, "pending-review");
  assert.equal(status.permissionWait, undefined);
  assert.deepEqual(f.lines("notifications"), []);
  assert.equal(status.label, task.label);
  assert.equal(status.interactive, true);
  assert.equal(status.model, model);
  assert.equal(status.effort, "high");
  assert.equal(status.reviewRequested, true);
  const index = f.git("-C", config.path, "rev-parse", "--git-path", "index").trim();
  const before = statSync(index).ctimeMs;
  utimesSync(join(config.path, "guide.md"), new Date(0), new Date(0));
  assert.deepEqual(f.cmd("review", "--request", task.attempt).report, report);
  assert.deepEqual(f.cmd("review").report, report);
  assert.equal(statSync(index).ctimeMs, before, "read-only review must not refresh the Git index");
  assert.throws(() => f.cmd("verify", "--checks", "Read guide", "--commit", task.workspace.sha));
  assert.throws(() => f.cmd("dispatch", ...f.args, "--agent", "agy", "--headless", "--read-only"), /different/);
  await f.start();
  assert.equal(f.cmd("dispatch", ...f.args, ...flags).attempt, task.attempt);
  assert.equal(f.lines("launches").length, 1);
  assert.equal(f.lines("queue").length, 1);
  assert.equal(f.cmd("verify", "--checks", "Checked guide independently").state, "completed");
  assert.equal(f.cmd("status").resource.reason, "interactive");
  assert.equal(f.terminal("cleanup", "audit").resource.reason, "interactive");
  assert.equal(f.state("audit.runner"), false);
  assert.doesNotMatch(JSON.stringify([task, f.state("audit.progress"), f.lines("queue")]), /PRIVATE|USER_REQUEST|touch injected|read_file/);
  assert.deepEqual(f.lines("unexpected"), []);
});

// Re-run one listener observation without a saved receipt. This exercises the first
// observation on restart, independently of the prefix and proof checks on review.
function observe(f, reset = true, now, advisor = false) {
  const watcher = pathToFileURL(resolve(import.meta.dirname, "../src/worker-watch.mjs")).href;
  const state = pathToFileURL(resolve(import.meta.dirname, "../src/worker-state.mjs")).href;
  if (reset) rmSync(join(f.inbox, "audit.progress"), { force: true });
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { observeWorker } from "${watcher}";
    import { worker } from "${state}";
    if (${now} !== undefined) Date.now = () => ${now};
    const task = worker("audit");
    const advisor = () => { throw Error("Unexpected advice request"); };
    observeWorker(task, [], task.thread, task.session, ${advisor} ? advisor : undefined);
  `], f.opts);
  return f.state("audit.progress");
}

test("native agy permission wait has one local reminder per phase, including after restart and timeout", async (t) => {
  const f = await dispatch(t, { waiting: true, edit: true, automatic: true });
  const { initial, task } = f;
  assert.equal(initial.state, "blocked");
  assert.deepEqual(initial.failure, { stage: "init", code: "permission-required" });
  assert.equal(initial.label, task.label);
  assert.equal(initial.workspace.path, f.config.path);
  assert.equal(initial.permissionWait.handedBack, false);
  assert.match(f.lines("listeners")[0], /ev\.record\.app == "antigravity"/);
  assert.equal(f.lines("notifications").length, 1);
  const { since, deadline, elapsedMs } = initial.permissionWait;
  assert.ok(since >= task.started && elapsedMs >= 0);
  assert.equal(deadline - since, 300000);
  const stop = await f.start();
  assert.equal(f.cmd("status").permissionWait.since, since);
  assert.throws(() => f.cmd("apply"));
  await stop();
  assert.equal(observe(f, false, deadline - 1).failure.code, "permission-required");
  assert.equal(f.lines("notifications").length, 1);
  const expired = observe(f, false, deadline);
  assert.deepEqual(expired.failure, { stage: "init", code: "permission-timeout" });
  assert.equal(expired.accepted, undefined);
  assert.equal(expired.reviewRequested, undefined);
  const status = f.cmd("status");
  assert.equal(status.state, "blocked");
  assert.equal(status.permissionWait.handedBack, true);
  assert.equal(status.permissionWait.elapsedMs, 300000);
  assert.equal(status.permissionWait.timeout, "sent");
  assert.equal(status.permissionWait.first, "sent");
  f.record(f.rows);
  f.update({ noAgent: false, osc: {}, status: "done" });
  await f.start();
  assert.equal(f.cmd("status").failure.code, "permission-timeout");
  assert.throws(() => f.cmd("dispatch", ...f.args, ...editFlags),
    (error) => JSON.parse(error.stdout).failure.code === "permission-timeout");
  assert.throws(() => f.cmd("apply"));
  assert.throws(() => f.cmd("verify", "--checks", "Too late"));
  assert.equal(f.state("audit.apply"), false);
  assert.equal(f.state("audit.decision"), false);
  assert.equal(f.git("-C", f.config.path, "status", "--porcelain"), "");
  const local = f.lines("notifications");
  assert.equal(local.length, 2);
  const [first, timeout] = f.lines("atNotification");
  assert.equal(first.first, "sending");
  assert.equal(timeout.timeout, "sending");
  for (const parts of local) {
    const text = parts.join(" ");
    assert.ok(text.includes(task.label) && text.includes(task.workspace.name));
    assert.match(text, /权限.*\d+ 秒/);
  }
  assert.match(local[1].join(" "), /超时.*维护者/);
  const messages = f.lines("queue").map((args) => args.at(-1));
  assert.equal(messages.length, 2);
  for (const message of messages) {
    assert.match(message, /worker status audit.*只读/);
    assert.doesNotMatch(message, /--request|开发 · agy|wm-audit/);
  }
  assert.doesNotMatch(JSON.stringify([local, messages, status, expired]), /PRIVATE|Trust Folder|read_file|touch injected/);
  assert.ok(!JSON.stringify([local, messages]).includes(f.config.path));
  assert.equal(f.lines("launches").length, 1);
  assert.deepEqual(f.lines("unexpected"), []);
});

test("planned agy timeout reminds locally even with an unclaimed wake and never requests review", async (t) => {
  const f = await dispatch(t, { waiting: true, automatic: true, planned: true });
  assert.equal(f.initial.plan, "guide");
  assert.equal(f.initial.permissionWait.first, "sent");
  const timeout = observe(f, false, f.initial.permissionWait.deadline);
  assert.equal(timeout.failure.code, "permission-timeout");
  assert.equal(timeout.permissionWait.timeout, "sent");
  assert.equal(f.lines("notifications").length, 2);
  assert.equal(f.lines("queue").length, 1);
  const batch = f.lines("queue")[0].at(-1).match(/worker collect ([a-f0-9-]{36})/)[1];
  assert.deepEqual(JSON.parse(f.run("worker", "collect", batch)), [
    { plan: "guide", id: "audit", attempt: f.task.attempt, state: "blocked" },
  ]);
  assert.throws(() => f.cmd("review", "--request", f.task.attempt));
  assert.equal(f.lines("launches").length, 1);
});

test("planned agy first receipt replaces a permission wait with a single verifiable event", async (t) => {
  const f = await dispatch(t, { waiting: true, automatic: true, planned: true });
  f.record(f.rows);
  f.update({ noAgent: false, osc: {}, status: "done" });
  const ready = observe(f);
  assert.equal(ready.state, "pending-review");
  assert.equal(ready.permissionWait, undefined);
  assert.equal(f.lines("notifications").length, 1);
  assert.equal(f.lines("queue").length, 1);
  const batch = f.lines("queue")[0].at(-1).match(/worker collect ([a-f0-9-]{36})/)[1];
  const items = JSON.parse(f.run("worker", "collect", batch));
  assert.deepEqual(items, [
    { plan: "guide", id: "audit", attempt: f.task.attempt, state: "pending-review", request: f.task.attempt },
  ]);
  assert.deepEqual(f.cmd("review", "--request", items[0].request).report, report);
  assert.equal(f.lines("launches").length, 1);
});

test("native agy permission wait only resumes with the original verified turn and effective permissions", async (t) => {
  const f = await dispatch(t, { waiting: true, automatic: true });
  const { deadline, since } = f.initial.permissionWait;
  f.update({ osc: {} });
  const registering = observe(f, false);
  assert.equal(registering.permissionWait.since, since);
  assert.equal(registering.accepted, undefined);
  f.update({ noAgent: false });
  writeFileSync(f.log, f.init.replace("request-review", "always-proceed"));
  assert.equal(observe(f, false).failure.code, "unsafe-mode");
  writeFileSync(f.log, f.init);
  const [user, ...rest] = f.rows;
  f.record([{ ...user, content: user.content.replace("guide.md", "other.md") }, ...rest]);
  assert.equal(observe(f, false).failure.code, "receipt-mismatch");
  assert.equal(f.state("audit.progress").accepted, undefined);
  f.record(f.rows.slice(0, 3));
  const running = observe(f, false, deadline - 1);
  assert.equal(running.state, "running");
  assert.equal(running.permissionWait, undefined);
  assert.equal(running.attempt, f.task.attempt);
  f.record(f.rows);
  f.update({ status: "done" });
  const ready = observe(f, false, deadline + 1);
  assert.equal(ready.state, "pending-review");
  assert.deepEqual(f.cmd("review", "--request", f.task.attempt).report, report);
  assert.equal(f.cmd("verify", "--checks", "Reviewed original guide").state, "completed");
  assert.equal(f.lines("notifications").length, 1);
  assert.equal(f.lines("queue").length, 2);
  assert.equal(f.lines("launches").length, 1);
  assert.deepEqual(f.lines("unexpected"), []);
});

test("native agy permission wait hands back on refusal or loss of the claimed Rex tab", async (t) => {
  const f = await dispatch(t);
  const original = structuredClone(f.config);
  for (const patch of [
    { osc: { state: "error", message: "PRIVATE refusal" } }, { osc: { state: "idle" } },
    { foreground: { name: "zsh" } }, { foreground: { cwd: f.cwd } },
    { rexLabel: "renamed" }, { duplicateLabel: randomUUID() }, { rexPane: "block:" + randomUUID() },
    { osc: { ...permission, owner: { pid: 44 } } },
  ]) {
    f.update({ osc: permission });
    const { deadline } = observe(f).permissionWait;
    const count = f.lines("notifications").length;
    f.update(patch);
    const stopped = observe(f, false, deadline);
    assert.equal(stopped.state, "blocked");
    assert.equal(stopped.failure.code, "permission-interrupted");
    assert.equal(stopped.stage, "retained");
    assert.equal(stopped.accepted, undefined);
    for (const key of Object.keys(patch)) delete f.config[key];
    f.update({ ...original, osc: {} });
    assert.deepEqual(observe(f, false, deadline + 1), stopped);
    assert.equal(f.lines("notifications").length, count);
    assert.throws(() => f.cmd("review"));
  }
  assert.equal(f.lines("launches").length, 1);
  assert.doesNotMatch(JSON.stringify([f.lines("notifications"), f.lines("queue")]), /PRIVATE/);
  assert.deepEqual(f.lines("unexpected"), []);
});

for (const action of ["keep", "cancel"]) {
  test("native agy permission wait stops after " + action + " even on listener restart", async (t) => {
    const f = await dispatch(t, { waiting: true, edit: true });
    const result = action === "keep" ? f.terminal("keep", "audit") : f.cmd("cancel");
    assert.equal(result.permissionWait, undefined);
    if (action === "keep") assert.equal(result.resource.reason, "takeover");
    else assert.equal(result.state, "cancelled");
    const before = f.state("audit.progress");
    assert.deepEqual(observe(f, false, before.permissionWait.deadline), before);
    f.record(f.rows);
    f.update({ noAgent: false, osc: {}, status: "done" });
    await f.start();
    assert.throws(() => f.cmd("apply"));
    assert.throws(() => f.cmd("review"));
    assert.equal(f.state("audit.apply"), false);
    assert.deepEqual(f.state("audit.progress"), before);
    assert.equal(f.lines("notifications").length, 1);
    assert.equal(f.lines("queue").length, 1);
    assert.equal(f.lines("launches").length, 1);
    assert.deepEqual(f.lines("unexpected"), []);
  });
}

test("native agy permission wait does not retry a failed notice or accept late approval on restart", async (t) => {
  const f = await dispatch(t);
  f.update({ osc: permission, noAgent: true, notificationError: true, queueError: true });
  const wait = observe(f).permissionWait;
  assert.equal(wait.first, "failed");
  assert.equal(observe(f, false).delivery, "failed");
  assert.equal(f.lines("notifications").length, 1);
  f.update({ osc: {}, noAgent: false });
  const expired = observe(f, false, wait.deadline);
  assert.equal(expired.failure.code, "permission-timeout");
  assert.equal(expired.permissionWait.timeout, "failed");
  f.update({ notificationError: false, queueError: false });
  assert.deepEqual(observe(f, false), expired);
  assert.equal(f.lines("notifications").length, 2);
  assert.throws(() => f.cmd("review"));
  assert.deepEqual(f.lines("unexpected"), []);
});

test("native agy permission wait preserves uncertain delivery and rechecks takeover before reminders", async (t) => {
  const f = await dispatch(t, { waiting: true });
  const p = f.state("audit.progress");
  p.permissionWait.first = "sending";
  p.delivery = "sending";
  writeFileSync(join(f.inbox, "audit.progress"), JSON.stringify(p));
  assert.equal(observe(f, false).permissionWait.first, "sending");
  f.update({ keepDuringCheck: p.attempt });
  assert.equal(observe(f, false, p.permissionWait.deadline).permissionWait.timeout, undefined);
  assert.equal(f.cmd("status").resource.reason, "takeover");
  assert.equal(f.lines("queue").length, 1);
  assert.equal(f.lines("notifications").length, 1);
  assert.deepEqual(f.lines("unexpected"), []);
});

test("native agy permission wait sends only fixed local reminders under an advisor", async (t) => {
  const f = await dispatch(t);
  const queued = f.lines("queue").length;
  f.update({ noAgent: true, osc: permission });
  const first = observe(f, true, Date.now(), true);
  assert.equal(first.permissionWait.first, "sent");
  const timeout = observe(f, false, first.permissionWait.deadline, true);
  assert.equal(timeout.permissionWait.timeout, "sent");
  assert.equal(f.lines("notifications").length, 2);
  assert.equal(f.lines("queue").length, queued);
  assert.deepEqual(f.lines("unexpected"), []);
});

test("native agy permission wait binds the original process before the first receipt", async (t) => {
  const f = await dispatch(t);
  f.update({ noAgent: true, osc: permission });
  const hook = JSON.parse(readFileSync(f.registration));
  const pid = f.config.pid;
  for (const patch of [{ pid: pid + 1 }, { processStart: "Thu Dec 31 00:02:03 2026" }]) {
    f.update({ pid, processStart: undefined, noAgent: true, osc: permission });
    assert.equal(observe(f).failure.code, "permission-required");
    f.update({ ...patch, noAgent: false, osc: {} });
    writeFileSync(f.registration, JSON.stringify({ ...hook, owner: { ...hook.owner, pid: f.config.pid } }));
    const replaced = observe(f, false);
    assert.equal(replaced.state, "blocked");
    assert.equal(replaced.accepted, undefined);
    assert.equal(replaced.report, undefined);
    writeFileSync(f.registration, JSON.stringify(hook));
    f.update({ pid, processStart: undefined });
    assert.equal(observe(f, false).state, "blocked");
  }
});

test("native agy allows optional opaque thinking only on planner responses", async (t) => {
  const f = await dispatch(t);
  const [user, planner, tool, final] = f.rows;
  const thinking = "PRIVATE-PLANNER-FIXTURE";
  const call = { ...planner, thinking };
  const answer = { ...final, thinking };
  for (const rows of [[user, call, tool, final], [user, planner, tool, answer], [user, call, tool, answer]]) {
    f.record(rows);
    assert.equal(observe(f).state, "pending-review");
  }
  const review = f.cmd("review");
  assert.deepEqual(review.report, report);
  const outputs = [f.state("audit.progress"), f.cmd("status"), review, f.lines("queue")];
  assert.equal(JSON.stringify(outputs).includes(thinking), false);
  for (const rows of [
    [{ ...user, thinking }, call, tool, answer],
    [user, call, { ...tool, thinking }, answer],
    [user, { ...call, thinking: "" }, tool, answer],
    [user, { ...call, thinking: [] }, tool, answer],
    [user, call, tool, { ...answer, thinking: null }],
    [user, { ...call, extra: true }, tool, answer],
    [user, call, tool, { ...answer, extra: true }],
    [user, call, { ...tool, content: "Error" }, answer],
  ]) {
    f.record(rows);
    const result = observe(f);
    assert.equal(result.state, "blocked");
    assert.equal(result.accepted, undefined);
    assert.equal(JSON.stringify(result).includes(thinking), false);
  }
  const content = JSON.stringify({ ...report, result: "x".repeat(1447) });
  f.record([user, call, tool, { ...answer, content }]);
  assert.equal(observe(f).failure.code, "too-long");
});

test("native agy needs every declared read before a proposal can await application without writing", async (t) => {
  const f = await dispatch(t, { edit: true, automatic: true });
  assert.equal(f.task.sandbox, "read-only");
  assert.deepEqual(f.task.edits, ["guide.md", "notes.md"]);
  assert.equal(f.task.testFile, testFile);
  assert.match(f.launch.at(-1), /^\[Workmux Worker audit \/ [^\]]+\] read-only\n/);
  const status = f.cmd("status");
  assert.equal(status.state, "pending-apply");
  assert.notEqual(status.reviewRequested, true);
  assert.notEqual(status.report?.passed, true);
  assert.doesNotMatch(JSON.stringify([status, f.state("audit.progress"), f.lines("queue")]), /Updated guide|Updated notes/);
  assert.equal(f.git("-C", f.config.path, "status", "--porcelain"), "");
  assert.equal(f.state("audit.apply"), false);
  assert.equal(f.state("audit.tested"), false);
  assert.equal(f.state("audit.decision"), false);
  assert.throws(() => f.cmd("verify", "--checks", "Skipped approval"));
  const [user, planner, first, second, final] = f.rows;
  const [call] = planner.tool_calls;
  const other = { ...proposal, edits: [proposal.edits[0], { ...proposal.edits[1], path: testFile }] };
  for (const [rows, code] of [
    [[user, { ...planner, tool_calls: [call] }, first, { ...final, step_index: 3 }], "tool-incomplete"],
    [[user, { ...planner, tool_calls: [call, call] }, first, { ...first, step_index: 3 }, final], "tool-incomplete"],
    [[user, planner, first, { ...second, content: first.content }, final], "tool-mismatch"],
    [[user, planner, first, second, { ...final, content: JSON.stringify(other) }], "proposal-fields"],
  ]) {
    f.record(rows);
    const blocked = observe(f);
    assert.equal(blocked.state, "blocked");
    assert.equal(blocked.failure.code, code);
  }
  f.record(f.rows);
  assert.equal(observe(f).state, "pending-apply");
  await f.start();
  assert.equal(f.terminal("keep", "audit").resource.reason, "takeover");
  assert.throws(() => f.cmd("apply"));
  assert.equal(f.state("audit.apply"), false);
  assert.equal(f.state("audit.decision"), false);
  assert.equal(f.git("-C", f.config.path, "status", "--porcelain"), "");
});

test("native agy applies the approved files once, tests and verifies the same delivery", async (t) => {
  const f = await dispatch(t, { edit: true, automatic: true });
  if (process.env.NATIVE_SANDBOX === "1") f.env.NATIVE_SANDBOX = "1";
  await f.start();
  assert.equal(f.cmd("status").state, "pending-apply");
  assert.equal(f.cmd("apply").state, "tested");
  await until(() => f.state("audit.progress")?.state === "pending-review" &&
    f.state("audit.progress")?.delivery === "queued");
  assert.throws(() => f.cmd("apply"));
  const tests = f.lines("tests");
  assert.equal(tests.length, 1);
  assert.equal(tests[0].cwd, f.config.path);
  assert.deepEqual(tests[0].env, {});
  assert.equal(tests[0].args.at(-1), testFile);
  assert.equal(f.state("audit.tested").check.exit, 0);
  for (const { path, before, after } of proposal.edits) {
    assert.equal(readFileSync(join(f.config.path, path), "utf8"), after + "\n");
    assert.equal(readFileSync(join(f.cwd, path), "utf8"), before + "\n");
  }
  const index = f.git("-C", f.config.path, "rev-parse", "--git-path", "index").trim();
  const before = statSync(index).ctimeMs;
  utimesSync(join(f.config.path, testFile), new Date(0), new Date(0));
  const review = f.cmd("review", "--request", f.task.attempt);
  assert.equal(statSync(index).ctimeMs, before, "read-only review must not refresh the Git index");
  assert.equal(review.report.checked, true);
  assert.equal(review.report.result, proposal.result);
  assert.equal(review.dirty, true);
  assert.equal(f.lines("queue").length, 2);
  assert.throws(() => f.cmd("verify", "--checks", "Checked both headings"));
  f.git("-C", f.config.path, "commit", "-qam", "synthetic delivery");
  const commit = f.git("-C", f.config.path, "rev-parse", "HEAD").trim();
  assert.equal(f.cmd("review", "--commit", commit).dirty, false);
  assert.equal(f.cmd("verify", "--commit", commit, "--checks", "Checked both headings").state, "completed");
  assert.equal(f.cmd("status").resource.reason, "interactive");
  assert.deepEqual(f.lines("unexpected"), []);
});

test("native agy replays the original read evidence against the dispatch commit only after application", async (t) => {
  const f = await dispatch(t, { edit: true });
  const adapter = pathToFileURL(resolve(import.meta.dirname, "../src/agy-interactive.mjs")).href;
  const state = pathToFileURL(resolve(import.meta.dirname, "../src/worker-state.mjs")).href;
  const replay = (applied, accepted = true) => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { agyReceipt } from "${adapter}";
    import { worker, read } from "${state}";
    const p = read("audit.progress");
    const turn = agyReceipt(worker("audit"), ${accepted} && p.accepted, ${applied});
    process.stdout.write(turn.proof);
  `], f.opts);
  const proof = replay(false);
  for (const { path, after } of proposal.edits)
    writeFileSync(join(f.config.path, path), after + "\n");
  assert.throws(() => replay(false));
  assert.throws(() => replay(1));
  assert.throws(() => replay(true, false));
  assert.equal(replay(true), proof);
  f.update({ wrongBlob: f.task.workspace.sha + ":notes.md" });
  assert.throws(() => replay(true));
  f.update({ wrongBlob: null });
  f.git("-C", f.config.path, "commit", "-qam", "synthetic delivery");
  assert.equal(replay(true), proof);
  assert.throws(() => replay(false));
  f.update({ latePid: "rename" });
  assert.throws(() => replay(true));
  f.update({ latePid: false });
  f.git("-C", f.config.path, "branch", "-m", "unrelated");
  assert.throws(() => replay(true));
  f.git("-C", f.config.path, "branch", "-m", f.task.workspace.name);
  assert.equal(replay(true), proof);
  f.git("commit", "--allow-empty", "-qm", "advance primary checkout");
  assert.throws(() => replay(true));
});

test("native agy diagnoses an owned permission prompt before registration without accepting or sending keys", async (t) => {
  const f = await dispatch(t);
  const osc = { state: "blocked", kind: "permission", message: "PRIVATE" };
  f.update({ status: "working" });
  f.record(f.rows.slice(0, 3));
  assert.equal(observe(f).state, "running");
  const lookups = f.lines("lookups").length;
  rmSync(f.registration);
  rmSync(f.transcript);
  f.update({ noAgent: true, osc });
  const later = observe(f, false);
  assert.equal(later.state, "blocked");
  assert.notEqual(later.failure.code, "permission-required");
  const pending = observe(f);
  assert.equal(pending.state, "blocked");
  assert.equal(pending.failure.code, "permission-required");
  assert.equal(pending.accepted, undefined);
  assert.doesNotMatch(JSON.stringify(pending), /PRIVATE/);
  for (const patch of [
    { osc: { ...osc, owner: { pid: 44 } } }, { osc: { ...osc, kind: "auth" } },
    { osc: { ...osc, kind: "question" } }, { osc: { ...osc, state: "working" } },
    { foreground: { cwd: f.cwd } }, { rexLabel: "renamed" },
  ]) {
    f.update({ osc, foreground: {}, rexLabel: f.task.label, ...patch });
    const result = observe(f);
    assert.notEqual(result.failure.code, "permission-required");
    assert.equal(result.accepted, undefined);
  }
  assert.equal(f.lines("lookups").length, lookups);
  assert.deepEqual(f.lines("unexpected"), []);
});

test("native agy requires an unambiguous live process, fresh session and exact effective policy before acceptance", async (t) => {
  const f = await dispatch(t);
  const { config, update, init } = f;
  const original = structuredClone(config);
  const lookups = f.lines("lookups").length;
  for (const patch of [
    { duplicate: true }, { foreground: { name: "node" } }, { foreground: { pid: 44 } },
    { foreground: { cwd: f.cwd } }, { foreground: { user_id: process.getuid() + 1 } },
    { osc: { owner: { pid: 44 } } }, { osc: { app: "codex" } }, { osc: { state: "working" } },
    { rexLabel: "renamed" }, { duplicateLabel: randomUUID() }, { rexPane: "block:" + randomUUID() },
    { window: "window:" + randomUUID() }, { pid: 44 },
  ]) {
    update(patch);
    assert.equal(observe(f).accepted, undefined);
    for (const key of Object.keys(patch)) delete config[key];
    update(original);
  }
  assert.equal(f.lines("lookups").length, lookups, "identity mismatches must stop before lsof");
  const hook = JSON.parse(readFileSync(f.registration));
  for (const patch of [
    { owner: { pid: config.pid } }, { owner: { pid: config.pid, started: -1 } },
    { owner: { pid: config.pid, started: hook.owner.started + "1" } },
    { owner: { pid: config.pid, started: "-1" } }, { agent_session_id: randomUUID() },
  ]) {
    writeFileSync(f.registration, JSON.stringify({ ...hook, ...patch }));
    assert.equal(observe(f).accepted, undefined);
  }
  writeFileSync(f.registration, JSON.stringify({ ...hook, agent_session_id: f.id }));
  assert.equal(observe(f).state, "pending-review");
  writeFileSync(f.registration, JSON.stringify(hook));
  const brain = join(f.root, "brain", f.id);
  update({ files: [f.log, brain, join(brain, ".system_generated")] });
  assert.equal(observe(f).state, "pending-review");
  for (const files of [
    [f.db, f.log, join(f.root, "brain", randomUUID())],
    [f.db], [f.log], [f.db, f.log, join(f.root, "conversations", randomUUID() + ".db")],
    [f.db, f.log, join(f.root, "log/cli-20261230_121000.log")],
    [f.db, join(f.root, "log/other.log")], [f.db, f.log.replace("cli-", "../log/cli-")],
  ]) {
    update({ files });
    assert.equal(observe(f).accepted, undefined);
  }
  update(original);
  for (const [value, code] of [
    [init.replace("request-review", "always-proceed"), "unsafe-mode"],
    [init.replace("Allow:[]", "Allow:[command(*)]"), "unsafe-mode"],
    ...deny.map((rule) => [init.replace(rule, ""), "unsafe-mode"]),
    [init.replace("--sandbox:", "off"), "unsafe-mode"],
    [init.replace("no grants", "applying grants"), "unsafe-mode"],
    [init.replaceAll("ApplyProjectPermissionGrants:", "other:"), "unsafe-mode"],
    [init + "permissions=&{Allow:[command(*)]}\n", "unsafe-mode"],
    [init + "failed to apply model override: --effort is not supported for model\n", "unsafe-mode"],
    [init + "effort=low\n", "unsafe-mode"],
    [init + "--effort low\n", "unsafe-mode"],
    [init + '{"effort":"low"}\n', "unsafe-mode"],
    [init.replace("Gemini Neon (High)", "Gemini Neon (Low)"), "unsafe-mode"],
    [init + "failed to apply model override\n", "unsafe-mode"],
    [init.replace(f.root, f.cwd), "wrong-directory"],
    [init + "workspaceDirs=[" + f.cwd + "]\n", "wrong-directory"],
    [init.replace(config.path, f.cwd), "wrong-directory"],
    [init.replace(f.id, randomUUID()), "wrong-session"],
    [init + "Created conversation " + f.id + "\n", "wrong-session"],
    [init + "toolPermission=always-proceed\n", "unsafe-mode"],
    [init.replace("CLI settings", "toolPermission=always-proceed CLI settings"), "unsafe-mode"],
    [init + " ".repeat(1024 * 1024), "record-incomplete"],
  ]) {
    writeFileSync(f.log, value);
    const result = observe(f);
    assert.equal(result.failure?.code, code);
    assert.equal(result.accepted, undefined);
  }
  writeFileSync(f.log, init);
  chmodSync(f.db, 0o666);
  assert.equal(observe(f).accepted, undefined);
  chmodSync(f.db, 0o600);
  const saved = join(f.folder, "other");
  renameSync(f.transcript, saved);
  symlinkSync(saved, f.transcript);
  assert.equal(observe(f).accepted, undefined);
  rmSync(f.transcript);
  renameSync(saved, f.transcript);
  assert.equal(observe(f).state, "pending-review");
  // On macOS backdating mtime can permanently move birthtime back too.
  utimesSync(f.db, new Date(0), new Date(0));
  assert.equal(observe(f).accepted, undefined);
});

test("native agy rejects altered input, model, tool scope, malformed turns and unsafe reports on first observation", async (t) => {
  const f = await dispatch(t);
  const [user, planner, tool, final] = f.rows;
  const [call] = planner.tool_calls;
  const withCall = (change) => ({ ...planner, tool_calls: [{ ...call, ...change }] });
  for (const rows of [
    [user, planner, { ...tool, content: "Error: file not found" }, final],
    [user, planner, { ...tool, content: undefined }, final],
    [user, planner, { ...tool, content: tool.content.replace("Guide", "Other") }, final],
    [user, planner, { ...tool, content: tool.content.replace("1-1 of 1", "1-1 of 2") }, final],
    [user, planner, { ...tool, content: tool.content.replace("Completed At:", "Failed At:") }, final],
    [user, planner, { ...tool, content: tool.content.replace(/Completed At: \S+/, "Completed At: 2099") }, final],
    [user, planner, { ...tool, truncated_fields: ["content"] }, final],
    [user, planner, { ...tool, tool_info: { name: "read_file" } }, final],
    [user, planner, { ...tool, source: undefined }, final],
    [user, { ...planner, effort: "low" }, tool, final],
    [user, { ...planner, response_id: undefined }, tool, final],
    [user, planner, tool, { ...final, response_id: planner.response_id }],
    [user, planner, tool, { ...final, output_tokens: undefined }],
    [user, planner, tool, { ...final, tool_calls: [{ name: "write_file" }] }],
    [user, withCall({ id: "x" }), { ...tool, tool_call_id: "y" }, final],
    [user, withCall({ truncated_fields: ["Path"] }), tool, final],
    [user, { ...final, step_index: 1 }],
    [user], [{ ...user, content: user.content.replace("guide.md", "other.md") }, planner, tool, final],
    [{ ...user, created_at: new Date(f.task.started - 1000).toISOString() }, planner, tool, final],
    [{ ...user, source: "MODEL" }, planner, tool, final],
    [user, { ...planner, model: "auto" }, tool, final],
    [user, planner, tool, { ...final, model: undefined }],
    [user, planner, tool, { ...final, step_index: 4 }],
    [user, planner, tool, { ...final, status: "ACTIVE" }],
    [user, planner, tool, { ...final, subagent_info: {} }],
    [...f.rows, { ...user, step_index: 4 }],
    [user, planner, { ...tool, type: "USER_INPUT" }, final],
    [user, withCall({ name: "command" }), tool, final],
    [user, withCall({ args: { Path: JSON.stringify(join(f.cwd, "guide.md")) } }), tool, final],
    [user, withCall({ args: { Path: "guide.md" } }), tool, final],
    [user, withCall({ args: { ...call.args, Command: "x" } }), tool, final],
    [user, planner, { ...final, step_index: 2 }],
    [user, planner, { ...tool, error: "PRIVATE" }, final],
    [user, planner, { ...tool, source: "USER_IMPLICIT" }, final],
    [user, planner, { ...tool, tool_result: { success: false } }, final],
    [user, planner, { ...tool, model: "different" }, final],
    [user, planner, { ...tool, tool_name: "write_file" }, final],
    [user, planner, tool],
  ]) {
    f.record(rows);
    const result = observe(f);
    assert.equal(result.state, "blocked");
    assert.equal(result.accepted, undefined);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|read_file|guide.md/);
  }
  f.record(f.rows);
  appendFileSync(f.transcript, "{");
  assert.equal(observe(f).accepted, undefined);
  writeFileSync(f.transcript, "x".repeat(4 * 1024 * 1024 + 1));
  assert.equal(observe(f).accepted, undefined);
  for (const [content, error] of [
    ["PRIVATE", "invalid-json"],
    ['{"result":"A","tests":"B","passed":false,"passed":true}', "invalid-json"],
    ['{"result":"A","tests":"B","passed":false,"p\\u0061ssed":true}', "invalid-json"],
    ['{"result":"\\ud800","tests":"B","passed":true}', "invalid-fields"],
    [JSON.stringify({ ...report, result: "secret PRIVATE" }), "sensitive-content"],
    [JSON.stringify({ ...report, tests: "x".repeat(1201) }), "too-long"],
    [JSON.stringify({ ...report, passed: "true" }), "invalid-fields"],
    [JSON.stringify({ ...report, extra: "secret PRIVATE" }), "invalid-fields"],
    [JSON.stringify({ ...report, passed: false }), "reported-failure"],
  ]) {
    f.record([user, planner, tool, { ...final, content }]);
    const result = observe(f);
    assert.equal(result.failure.code, error);
    assert.equal(result.state, "blocked");
    assert.doesNotMatch(JSON.stringify([result, f.lines("queue")]), /PRIVATE/);
  }
  f.record(f.rows);
  assert.equal(observe(f).state, "pending-review");
});

test("native agy review and verification pin the original transcript, registration and untouched base", async (t) => {
  const f = await dispatch(t);
  const reject = () => {
    assert.throws(() => f.cmd("review"), /changed Worker|active Worker review/);
    assert.throws(() => f.cmd("verify", "--checks", "Checked guide"), /pending review/);
    assert.equal(f.state("audit.decision"), false);
  };
  f.update({ osc: { owner: { pid: 44 } } });
  reject();
  f.update({ osc: {} });
  appendFileSync(f.log, "Created conversation " + randomUUID() + "\n");
  reject();
  writeFileSync(f.log, f.init);
  const hook = JSON.parse(readFileSync(f.registration));
  const changed = { ...hook.owner, started: hook.owner.started.slice(0, -3) + "987" };
  writeFileSync(f.registration, JSON.stringify({ ...hook, owner: changed }));
  reject();
  writeFileSync(f.registration, JSON.stringify({ ...hook, owner: { pid: 44 } }));
  reject();
  writeFileSync(f.registration, JSON.stringify(hook));
  const extra = join(f.config.path, "human");
  writeFileSync(extra, "change");
  reject();
  rmSync(extra);
  assert.deepEqual(f.cmd("review").report, report);
  f.git("commit", "--allow-empty", "-qm", "advance base");
  reject();
  assert.deepEqual(f.lines("unexpected"), []);
});

test("native agy rejects changes to the owner or grant log during Git checks", async (t) => {
  const f = await dispatch(t);
  for (const update of [
    { switched: [f.log, join(f.root, "brain", randomUUID())] },
    { switched: [f.log] }, { switched: null, latePid: "rename" }, { latePid: true }, { latePid: false, lateGrant: f.log },
  ]) {
    f.update(update);
    assert.throws(() => f.cmd("review"), /changed Worker/);
    writeFileSync(f.log, f.init);
    assert.throws(() => f.cmd("verify", "--checks", "Checked guide"), /pending review/);
    assert.equal(f.state("audit.decision"), false);
  }
});

test("native agy checks the worker tree and reservation after the last slow lookup", async (t) => {
  const f = await dispatch(t);
  f.update({ latePid: "change" });
  assert.throws(() => f.cmd("review"), /changed Worker/);
  rmSync(join(f.config.path, "new-file"));
  f.update({ latePid: false, lateAttempt: true });
  assert.throws(() => f.cmd("verify", "--checks", "Checked guide"), /pending review/);
  assert.equal(f.state("audit.decision"), false);
});

test("native agy rejects a restored transcript after another input without rewriting progress on review", async (t) => {
  const f = await dispatch(t);
  const before = f.state("audit.progress");
  f.record([...f.rows, { ...f.rows[0], step_index: 4 }]);
  assert.throws(() => f.cmd("review"), /changed Worker/);
  assert.equal(f.cmd("status").state, "blocked");
  assert.equal(f.cmd("status").report, undefined);
  assert.deepEqual(f.state("audit.progress"), before);
  f.record(f.rows);
  assert.throws(() => f.cmd("review"), /changed Worker/);
  assert.throws(() => f.cmd("verify", "--checks", "Checked guide"), /pending review/);
  assert.equal(f.state("audit.decision"), false);
  await f.start();
  assert.equal(f.cmd("status").state, "blocked");
  assert.equal(f.lines("queue").length, 1);
});

test("native agy keeps a turn change blocked across observations before a final response", async (t) => {
  const f = await dispatch(t);
  f.update({ status: "working" });
  f.record(f.rows.slice(0, 3));
  assert.equal(observe(f).state, "running");
  f.record([...f.rows.slice(0, 3), { ...f.rows[0], step_index: 3 }]);
  assert.equal(observe(f, false).failure.code, "turn-changed");
  f.record(f.rows);
  f.update({ status: "done" });
  assert.equal(observe(f, false).state, "blocked");
  assert.throws(() => f.cmd("review"), /active Worker review/);
  assert.throws(() => f.cmd("verify", "--checks", "Checked guide"), /pending review/);
});

test("native agy takeover leaves the TUI open and disallows approval of a previous turn", async (t) => {
  const f = await dispatch(t);
  assert.equal(f.terminal("keep", "audit").resource.reason, "takeover");
  assert.throws(() => f.cmd("review"), /active Worker review/);
  assert.throws(() => f.cmd("verify", "--checks", "Checked guide"), /pending review/);
  assert.equal(f.cmd("status").resource.reason, "takeover");
  assert.equal(f.lines("launches").length, 1);
  assert.deepEqual(f.lines("unexpected"), []);
});

test("audited agy proposals need an explicit application and a new review after testing", async t => {
  const f = await dispatch(t, { edit: true, planned: true, automatic: true });
  if (process.env.NATIVE_SANDBOX === "1") f.env.NATIVE_SANDBOX = "1";
  const pending = () => JSON.parse(f.run("worker", "pending", "guide"));
  const take = () => {
    const [batch] = pending().batches;
    assert.equal(batch.action, "next");
    const [event] = JSON.parse(f.run("worker", "next", batch.id));
    assert.equal(event.request, undefined);
    f.run("worker", "ack", batch.id);
    return event.state;
  };
  assert.equal(take(), "pending-apply");
  assert.equal(f.state("audit.apply"), false);
  assert.equal(pending().steps[1].ready, false);
  await f.start();
  assert.equal(f.cmd("apply").state, "tested");
  await until(() => f.state("audit.progress")?.state === "pending-review" &&
    f.state("audit.progress")?.delivery === "queued");
  assert.equal(take(), "pending-review");
  assert.equal(pending().steps[1].ready, true);
  assert.equal(f.cmd("review").report.checked, true);
  assert.throws(() => f.cmd("verify", "--checks", "Missing independent verdict"));
});
