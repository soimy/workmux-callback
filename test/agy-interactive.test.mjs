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

// Preload in CLI children only. No external process other than Git can run.
function replacements() {
  const cp = require("node:child_process");
  const fs = require("node:fs");
  const { join } = require("node:path");
  const home = process.env.HOME;
  const root = process.cwd();
  if (process.env.TERMINAL) Object.defineProperty(process.stdin, "isTTY", { value: true });
  const exec = cp.execFileSync;
  const log = (name, args) => fs.appendFileSync(join(home, name), JSON.stringify(args) + "\n");
  const config = () => JSON.parse(fs.readFileSync(join(home, "fixture")));
  let replaced = false;
  let switched;
  cp.execFileSync = (name, args, opts) => {
    if (name === "git") {
      const result = exec(name, args, opts);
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
        agents: !f.label ? [] : f.duplicate ? [a, a] : [a],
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
    return { status: 0, stderr: "" };
  };
  cp.spawn = (name, args) => {
    if (name !== "rex" || !args.includes("do")) throw Error("Unexpected spawn");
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
  git("add", "guide.md");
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
    return stop;
  }
  return { home, cwd, root, folder, db, log, transcript, config, update, id, env, opts, args,
    state, lines, run, cmd, start, git, inbox, terminal };
}

test("native agy dispatch advertises the exact model and rejects unproved combinations before provisioning", (t) => {
  const f = project(t);
  assert.match(f.run("--help"), /--interactive .*--agent agy .*--model gemini-4-neon-high/);
  for (const bad of [
    ["--agent", "agy", "--read-only"], ["--agent", "dst", "--read-only"], [...flags, "--headless"],
    [...flags, "--effort", "low"], flags.slice(0, -2), flags.slice(1), [...flags.slice(0, -1), "auto"],
    ["--effort", "low", ...flags, "--effort", "high"], ["--agent", "dst", ...flags],
    ["--model", "fallback", ...flags],
    flags.filter((v) => v !== "--read-only"), flags.map((v) => v === "agy" ? "dst" : v),
    [...flags, "--edit", "guide.md", "--test-file", "test/guide.test.mjs"],
  ]) assert.throws(() => f.cmd("dispatch", ...f.args, ...bad), /interactive/i);
  assert.throws(() => f.run("github", "dispatch", randomUUID(), ...f.args, ...flags), /workmux-callback/);
  assert.equal(f.state("audit.worker"), false);
  assert.equal(f.lines("adds").length, 0);
});

async function dispatch(t, effort = [], automatic = false) {
  const f = project(t);
  if (automatic) f.terminal("enable", "--auto-review", "--auto-cleanup", "--delay", "1");
  const stop = await f.start();
  const { config, env, root, id, lines, state } = f;
  const child = spawn(process.execPath, [cli, "worker", "dispatch", "audit", ...f.args, ...flags, ...effort], f.opts);
  const exit = once(child, "close");
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  await until(() => child.exitCode !== null || state("audit.worker")?.pane);
  assert.equal(lines("launches").length, 1, "expected one native TUI launch");
  const task = state("audit.worker");
  const launch = lines("launches")[0];
  assert.equal(task.label, "audit · 只读 · agy");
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
  const rows = [
    step(0, "USER_INPUT", { source: "USER_EXPLICIT",
      content: "<USER_REQUEST>\n" + launch.at(-1) + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPRIVATE\n</ADDITIONAL_METADATA>" }),
    step(1, "PLANNER_RESPONSE", { ...counters, response_id: "fixture-planner", tool_calls: [
      { name: "read_file", args: { Path: join(config.path, "guide.md") } },
    ] }),
    step(2, "GENERIC", {
      content: "Created At: " + localTime + "\nCompleted At: " + localTime + "\nShowing lines 1-1 of 1\nGuide",
    }),
    step(3, "PLANNER_RESPONSE", { ...counters, response_id: "fixture-final", content: JSON.stringify(report) }),
  ];
  const record = (values) => writeFileSync(f.transcript, values.map((r) => JSON.stringify(r) + "\n").join(""));
  record(rows.slice(0, 3));
  f.update({ label: task.label });
  assert.equal((await exit)[0], 0, "dispatch did not confirm receipt");
  assert.equal(JSON.parse(output).state, "running");
  record(rows);
  f.update({ status: "done" });
  await until(() => state("audit.progress")?.delivery === "queued");
  await stop();
  return { ...f, launch, init, rows, record, task, registration };
}

test("native agy running, pending review, restart, verify and retain the same TUI without screen access", async (t) => {
  const f = await dispatch(t, ["--effort", "high"], true);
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
function observe(f, reset = true) {
  const watcher = pathToFileURL(resolve(import.meta.dirname, "../src/worker-watch.mjs")).href;
  const state = pathToFileURL(resolve(import.meta.dirname, "../src/worker-state.mjs")).href;
  if (reset) rmSync(join(f.inbox, "audit.progress"), { force: true });
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { observeWorker } from "${watcher}";
    import { worker } from "${state}";
    const task = worker("audit");
    observeWorker(task, [], task.thread, task.session);
  `], f.opts);
  return f.state("audit.progress");
}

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
