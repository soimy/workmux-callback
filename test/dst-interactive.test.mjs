import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { apply, hash, preset, provider } from "../src/dst-guard.mjs";

// Policy storage and coordinator paths are fixed when their modules first load.
const policyHome = realpathSync(mkdtempSync(join(tmpdir(), "wm-dst-policy-")));
const previousEnv = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
process.env.HOME = policyHome;
process.env.CODEX_HOME = join(policyHome, ".codex");
after(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(policyHome, { recursive: true, force: true });
});
const { dstCommand, dstRuntimeSupported, dstTurn } = await import("../src/dst-interactive.mjs");
const { observeWorker } = await import("../src/worker-watch.mjs");
const { keep } = await import("../src/worker-cleanup.mjs");
const { bind, lock } = await import("../src/tickets.mjs");
const { read, save } = await import("../src/worker-state.mjs");
const { launch, reserve, reviewWorker, summary, verifyWorker } = await import("../src/workers.mjs");

// The base CLI supports older Node releases than this dsh distribution.
const nativeTest = dstRuntimeSupported() ? test : test.skip;
const cli = resolve(import.meta.dirname, "../bin/workmux-callback.mjs");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const options = {
  session: "session:" + randomUUID(), brief: "核对 README.md；$(false) --resume x",
  agent: "dst", interactive: true, "read-only": true,
  model: "deepseek-v4-pro", effort: "high",
};

function project(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wm-dst-")));
  const cwd = join(home, "test project");
  const original = { ...process.env };
  const previous = process.cwd();
  const bin = join(home, "bin");
  mkdirSync(cwd);
  mkdirSync(bin);
  process.env.HOME = home;
  symlinkSync(process.execPath, join(bin, "node"));
  process.env.PATH = bin + ":/usr/bin:/bin";
  process.env.CODEX_THREAD_ID = randomUUID();
  process.chdir(cwd);
  t.after(() => {
    process.chdir(previous);
    for (const key of ["HOME", "PATH", "CODEX_THREAD_ID"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync("README.md", "hello");
  git("add", "README.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test");
  bind(process.env.CODEX_THREAD_ID);
  writeFileSync(lock, String(process.pid));
  save("worker-listener", { session: options.session, pid: process.pid, labels: 1, interactive: 1 });
  function fake(name, text) {
    writeFileSync(join(bin, name), "#!/usr/bin/env node\n" + text, { mode: 0o700 });
  }
  fake("workmux", `
    const args = process.argv.slice(2);
    if (args[0] !== 'add' || !args.includes('--headless') || !args.includes('--no-hooks')) process.exit(1);
    const branch = args.at(-1);
    const path = process.cwd() + '/.worktrees/' + branch;
    require('node:child_process').execFileSync('git', ['worktree', 'add', '-qb', branch, path]);
    console.log(JSON.stringify({ branch, worktree_path: path, post_create_hooks_run: 0 }));
  `);
  fake("rex", `
    const fs = require('node:fs');
    const args = process.argv.slice(3);
    const file = name => process.env.HOME + '/' + name;
    const [group, action] = args;
    const windowId = "window:${randomUUID()}", paneId = "block:${randomUUID()}";
    if (group === 'session' && action === 'inspect') {
      if (args[2] !== '${options.session}') process.exit(2);
      const windows = [];
      if (fs.existsSync(file('window'))) {
        const label = JSON.parse(fs.readFileSync(file('window')))[4];
        const view = fs.existsSync(file('view')) ? JSON.parse(fs.readFileSync(file('view'))) : {};
        windows.push({ window_id: windowId, label: view.rexLabel ?? label,
          layers: [{ blocks: [{ block_id: view.rexPane ?? paneId }] }] });
        if (view.duplicateLabel) windows.push({ window_id: view.duplicateLabel, label, layers: [] });
      }
      console.log(JSON.stringify({ session_id: args[2], windows }));
    } else if (group === 'window' && action === 'new') {
      if (args[2] !== '-s' || args[3] !== '${options.session}') process.exit(2);
      fs.writeFileSync(file('window'), JSON.stringify(args), { flag: 'wx' });
      console.log(JSON.stringify({window_id: windowId, block_ids: [paneId]}));
    } else if (group === 'block') {
      const { pane, window, processInfo, records } = JSON.parse(fs.readFileSync(file('view')));
      if (!args.includes('${options.session}')) process.exit(2);
      if (action === 'ls') console.log(pane);
      else if (!args.includes(pane)) process.exit(3);
      else if (action === 'inspect') console.log(JSON.stringify({block: {window_id: window}}));
      else if (action === 'call' && args.includes('process')) console.log(JSON.stringify(processInfo));
      else if (action === 'call' && args.includes('program_status')) console.log(JSON.stringify({records}));
      else process.exit(4);
    } else process.exit(1);
  `);
  fake("ps", `
    if (process.argv.slice(2).join(" ") !== "-p ${process.pid} -o ppid=,uid=") process.exit(2);
    console.log("${process.ppid} ${process.getuid()}");
  `);
  fake("codex", "process.exit(process.argv[2] === 'queue' ? 0 : 1)");
  return { home, cwd, bin };
}

test("dst interactive dispatch requires explicit read-only and never reuses headless tasks", (t) => {
  project(t);
  for (const changes of [
    { "read-only": false }, { agent: "agy" }, { agent: "codex" }, { interactive: false }, { headless: true },
    { brief: "@../private" }, { model: "unknown" }, { effort: "medium" }, { edit: "README.md" },
  ]) assert.throws(() => reserve("audit", { ...options, ...changes }));
  assert.throws(() => reserve(randomUUID(), options, {}), /local interactive Worker/);
  const listener = read("worker-listener");
  for (const missing of ["labels", "interactive"]) {
    save("worker-listener", { ...listener, [missing]: undefined });
    assert.throws(() => reserve("audit", options), /interactive support/);
  }
  save("worker-listener", listener);
  const { task } = reserve("audit", options);
  assert.equal(task.interactive, true);
  assert.throws(() => reserve("audit", { ...options, effort: "max" }));
  const once = { ...options, headless: true, interactive: false, effort: undefined, model: undefined };
  assert.throws(() => reserve("audit", once), /already reserved/);
  assert.equal(reserve("once", once).task.interactive, undefined);
  assert.throws(() => reserve("once", options), /already reserved/);
  const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.match(help, /--interactive --agent dst --read-only/);
  assert.match(help, /--headless --agent agy\|dst --read-only/);
});

test("unsupported dst fails before opening a tab or running a task", (t) => {
  const { home } = project(t);
  const { task } = reserve("audit", options);
  assert.throws(() => launch(task, options), /blocked/);
  assert.equal(read("audit.worker").failure.code, "engine-launch");
  assert.equal(existsSync(join(home, "window")), false);
});

const report = { result: "已核对", tests: "读取仓库说明", passed: true };
const lines = (rows) => rows.map((r) => JSON.stringify(r) + "\n").join("");

function records(task, id, prompt, refresh = false) {
  const input = { id: randomUUID(), role: "user", source: { kind: "user" },
    content: [{ type: "text", text: prompt }] };
  const time = Date.now();
  const events = [{
    type: "session", version: 4, id, createdAt: time, cwd: task.workspace.path, agentPreset: preset,
    isSeeded: false, delegationDepth: 0,
  }];
  function add(type, data, extra) {
    const seq = events.length - 1;
    events.push({ type, seq, time, data, ...extra });
    return seq;
  }
  const append = { surfaceOp: "append" };
  const config = { provider, model: task.model, reasoningEffort: task.effort };
  const pos = { turn: 1, step: 1 };
  const answer = (block, kind) => add("assistant/message", {
    ...pos, message: { role: "assistant", source: { kind: "model", provider, model: task.model },
      content: [block] },
    stream: [
      { type: "chunk", time, chunk: { type: "block-start", index: 0, blockType: block.type } },
      ...(block.type === "tool-call" ? [
        { type: "tool-call-chunks", index: 0, time0: time, dt: [], id: block.id, name: block.name, args: [""] },
        { type: "tool-call-chunks", index: 0, time0: time, dt: [], id: block.id, args: [block.arguments] },
      ] : [
        { type: "text-chunks", index: 0, time0: time, dt: [0], texts: [block.text.slice(0, 4), block.text.slice(4)] },
      ]),
      { type: "chunk", time, chunk: { type: "block-end", index: 0, block: { ...block } } },
      { type: "chunk", time, chunk: { type: "finish", reason: { kind } } },
    ],
  }, append);
  add("permission/preset", { preset: "read-only" });
  add("sandbox/mode", { mode: "read-only" });
  add("approval/policy", { policy: "never" });
  add("agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [input] });
  add("turn/start", { turn: 1 });
  add("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 1, inserted: [] });
  add("model/selection", config);
  add("step/start", { ...pos });
  add("system/message", { ...pos, message: { role: "system" } }, append);
  add("user/message", input, append);
  add("user/message", { role: "user", source: { kind: "runtime-context", form: "snapshot", sections: [] },
    content: [{ type: "text", text: "<system-reminder>workspace</system-reminder>" }] }, append);
  const header = {
    config: { ...config, maxTokens: 256000 }, tools: [{ name: "read" }],
    adapterDefaults: { maxTokens: true, reasoningEffort: true },
  };
  add("request/header", { reason: "initial", header });
  add("request/context", { provider, model: task.model });
  if (refresh) add("session/title", { title: "Synthetic" });
  const call = { type: "tool-call", name: "read", id: "one", arguments: '{"file_path":"README.md"}' };
  answer(call, "tool-calls");
  const seq = add("tool/call", { ...pos, callId: call.id, name: call.name, arguments: call.arguments });
  add("tool/result", { ...pos, message: { role: "tool", toolCallId: call.id,
    source: { kind: "tool", callId: call.id }, content: [{ type: "text", text: "hello" }] } },
  { ...append, sourceEventSeqs: [seq] });
  add("step/end", { ...pos });
  pos.step++;
  add("step/start", pos);
  if (refresh) add("request/header", {
    reason: "change", header: { ...structuredClone(header), adapterDefaults: { maxTokens: true } },
  });
  answer({ type: "text", text: JSON.stringify(report) }, "stop");
  add("step/end", pos);
  add("turn/end", { turn: 1, reason: { kind: "completed" } });
  return events;
}

test("v4 receipt binds the raw inbox, admitted request, tool call results and final model stream", () => {
  const prompt = "one task";
  const task = { ...options, started: Date.now(), workspace: { path: "/tmp/fake" }, promptHash: hash(prompt) };
  const id = randomUUID();
  const original = records(task, id, prompt);
  const parse = (events) => dstTurn(task, id, lines(events));
  assert.deepEqual(JSON.parse(parse(original)), report);
  assert.equal(parse(original.slice(0, -1)), undefined);
  for (const [type, change] of [
    ["session", (e) => e.cwd += "/other"],
    ["session", (e) => e.id = randomUUID()],
    ["session", (e) => e.createdAt = 0],
    ["session", (e) => e.agentPreset = "minimal"],
    ["session", (e) => e.isSeeded = true],
    ["agent/inbox/spliced", (e) => e.data.inserted[0].content[0].text += " edited"],
    ["user/message", (e) => e.data.content.push({ type: "text", text: "appended" })],
    ["permission/preset", (e) => e.data.preset = "custom"],
    ["sandbox/mode", (e) => e.data.mode = "workspace-write"],
    ["approval/policy", (e) => e.data.policy = "ask"],
    ["request/header", (e) => e.data.header.tools.push({ name: "bash" })],
    ["request/header", (e) => e.data.header.config.reasoningEffort = "max"],
    ["request/header", (e) => e.data.header.config.model = "deepseek-flash"],
    ["request/context", (e) => e.data.provider = "other"],
    ["tool/call", (e) => e.data.name = "bash"],
    ["tool/result", (e) => e.data.message.isError = true],
    ["tool/result", (e) => e.data.message.toolCallId = "other"],
    ["assistant/message", (e) => e.data.interrupted = true],
    ["assistant/message", (e) => e.data.stream.pop()],
    ["assistant/message", (e) => e.data.stream[1].name = "bash"],
    ["assistant/message", (e) => e.data.stream[2].args = ["{}"]],
    ["assistant/message", (e) => e.data.message.content[0].arguments = "{}"],
    ["step/end", (e) => e.data.step++],
    ["turn/end", (e) => e.data.turn++],
    ["turn/end", (e) => e.data.reason.kind = "aborted"],
  ]) {
    const altered = JSON.parse(JSON.stringify(original));
    change(altered.find((e) => e.type === type));
    assert.throws(() => parse(altered), undefined, type);
  }
  const incoherent = structuredClone(original);
  incoherent.findLast((e) => e.type === "assistant/message").data.stream[1].texts[0] = "other";
  assert.throws(() => parse(incoherent));
  for (const type of ["user/message", "agent/inbox/spliced", "request/header", "workspace-root/change"]) {
    const added = { ...original.find((e) => e.type === type), type, time: Date.now(), seq: original.length - 1 };
    assert.throws(() => parse([...original, added]));
  }
});

test("v4 permits the resolved effort default marker to disappear only on a later tool step", () => {
  const prompt = "one task";
  const task = { ...options, started: Date.now(), workspace: { path: "/tmp/fake" }, promptHash: hash(prompt) };
  const id = randomUUID();
  const rows = records(task, id, prompt, true);
  const parse = (events) => dstTurn(task, id, lines(events));
  assert.deepEqual(JSON.parse(parse(rows)), report);
  const canonical = structuredClone(rows);
  delete canonical.find((event) => event.type === "request/header").data.header.adapterDefaults.maxTokens;
  delete canonical.findLast((event) => event.type === "request/header").data.header.adapterDefaults;
  assert.deepEqual(JSON.parse(parse(canonical)), report);
  for (const mutate of [
    (d) => d.reason = "initial",
    (d) => d.reason = "resume",
    (d) => d.startsSeries = true,
    (d) => d.step = 99,
    (d) => d.header.config.provider = "other",
    (d) => d.header.config.model = "deepseek-flash",
    (d) => d.header.config.reasoningEffort = "max",
    (d) => delete d.header.config.reasoningEffort,
    (d) => d.header.config.maxTokens++,
    (d) => d.header.config.temperature = 1,
    (d) => d.header.tools.push({ name: "bash" }),
    (d) => d.header.tools[0].parameters = {},
    (d) => delete d.header.adapterDefaults,
    (d) => d.header.adapterDefaults.reasoningEffort = true,
    (d) => d.header.adapterDefaults.reasoningEffort = false,
  ]) {
    const copy = structuredClone(rows);
    mutate(copy.findLast((event) => event.type === "request/header").data);
    assert.throws(() => parse(copy), { failure: { code: "unsafe-mode", stage: "init" } });
  }
  const index = rows.findLastIndex((event) => event.type === "request/header");
  for (const position of [13, index]) {
    const copy = structuredClone(rows);
    copy.splice(position, 0, structuredClone(rows[index]));
    copy.slice(1).forEach((event, seq) => event.seq = seq);
    assert.throws(() => parse(copy), { failure: { code: "unsafe-mode", stage: "init" } });
  }
});

const tui = "@deepseek-harness-tui/dsh-tui";
const profile = (home) => join(home, ".dsh/profiles/dsh-tui/node_modules", tui);

function distribution({ bin, home }, name, version, command, file, source) {
  const root = join(home, name);
  mkdirSync(join(root, file, ".."), { recursive: true });
  const dsh = { bundle: { patch: "./cordis.patch.yml" } };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, version, bin: { [command]: file }, dsh }));
  const base = "@deepseek-ai/dsh-base";
  const bundle = command === "dsh" ? join(root, "node_modules", base) : profile(home);
  mkdirSync(bundle, { recursive: true, mode: 0o700 });
  if (command === "dsh") {
    writeFileSync(join(bundle, "package.json"), JSON.stringify({ name: base, version, dsh }));
  } else {
    // npm installs a thin global launcher. Only its separate profile has the TUI bundle.
    const main = "lib/bundle/index.js";
    mkdirSync(join(bundle, "lib/bundle"), { recursive: true });
    mkdirSync(join(bundle, "bin"));
    writeFileSync(join(bundle, file), "");
    writeFileSync(join(bundle, main), "");
    writeFileSync(join(bundle, "package.json"), JSON.stringify({
      name, version, dsh, main, bin: { dst: "./" + file }, exports: { ".": { import: "./" + main } },
    }));
  }
  writeFileSync(join(bundle, "cordis.patch.yml"), "[]");
  writeFileSync(join(root, file), "#!/usr/bin/env node\n" + source, { mode: 0o700 });
  symlinkSync(join(root, file), join(bin, command));
}

function install(f) {
  distribution(f, "@deepseek-ai/dsh", "0.4.0-rc.2", "dsh", "lib/bin.js", `
    const { DSH_TUI_SESSION_ROOT, DSH_TUI_PRESET, HOME, DSH_HOME,
      DSH_TUI_RESUME_SESSION, DSH_TUI_EXTRA_WORKSPACES, NODE_OPTIONS } = process.env;
    console.log(JSON.stringify({ DSH_TUI_SESSION_ROOT, DSH_TUI_PRESET, HOME, DSH_HOME,
      DSH_TUI_RESUME_SESSION, DSH_TUI_EXTRA_WORKSPACES, NODE_OPTIONS, argv: process.argv.slice(2) }));
  `);
  distribution(f, tui, "0.22.2", "dst", "bin/dsh-tui.js", `
    require("node:child_process").execFileSync("dsh", process.argv.slice(2), {stdio:"inherit"});
  `);
}

nativeTest("CLI pins the default route and rejects an unknown TUI version before opening Rex", (t) => {
  const f = project(t);
  install(f);
  const file = join(f.home, "@deepseek-harness-tui/dsh-tui/package.json");
  writeFileSync(file, JSON.stringify({ ...json(file), version: "0.22.3" }));
  const env = {
    PATH: process.env.PATH, HOME: f.home, CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
    CODEX_HOME: read("coordinator.json").codexHome,
  };
  assert.throws(() => execFileSync(process.execPath, [
    cli, "worker", "dispatch", "audit", "--session", options.session, "--brief", options.brief,
    "--interactive", "--agent", "dst", "--read-only",
  ], { env, stdio: "pipe" }), /blocked at window/);
  const task = read("audit.worker");
  assert.equal(task.interactive, true);
  assert.equal(task.model, "deepseek-flash");
  assert.equal(task.effort, "max");
  assert.equal(task.failure.code, "engine-launch");
  assert.equal(existsSync(join(f.home, "window")), false);
});

nativeTest("private launcher strips inherited controls and runs the synthetic TUI in a new background worktree", (t) => {
  const f = project(t);
  install(f);
  const request = { ...options, title: "文档核对" };
  const { task } = reserve("audit", request);
  launch(task, request);
  const args = json(join(f.home, "window"));
  const command = args.slice(args.indexOf("--") + 1);
  const root = join(f.home, ".workmux-callback", "dst-" + task.attempt);
  assert.ok(args.includes("--focus=false") && args.includes("--shell=none"));
  assert.equal(task.labels, 1);
  assert.equal(task.label, "文档核对 · 只读 · dst");
  assert.equal(args[4], task.label);
  assert.ok(command.at(-1).endsWith(request.brief));
  assert.equal(args[args.indexOf("-c") + 1], task.workspace.path);
  assert.equal(task.workspace.name, "wm-audit");
  assert.equal(reserve("audit", request).fresh, undefined);
  const actual = JSON.parse(execFileSync(command[0], command.slice(1), {
    cwd: task.workspace.path, env: {
      HOME: f.home, DSH_TUI_RESUME_SESSION: "wrong", DSH_TUI_EXTRA_WORKSPACES: "wrong",
      DSH_TUI_PRESET: "minimal", NODE_OPTIONS: "--invalid", PATH: process.env.PATH,
    },
  }));
  const patch = join(root, "readonly.json");
  assert.deepEqual(actual, {
    HOME: root, DSH_HOME: root, DSH_TUI_PRESET: preset, DSH_TUI_SESSION_ROOT: join(root, "sessions"),
    argv: ["--patch", patch, "--backend", "dsh", task.workspace.path, "--", command.at(-1)],
  });
  assert.equal(hash(command.at(-1)), task.promptHash);
  const rows = json(patch);
  const row = (id) => rows.find((r) => r.id === id);
  assert.equal(row("session-persistence-jsonl").config.compression, "none");
  assert.equal(row("permission").config.presets["read-only"].approval, "never");
  assert.deepEqual(row("tool-registry-native").config.allow, ["read"]);
  assert.equal(row("dsh-tui").config.model, task.model);
  assert.equal(row("dsh-tui").config.effort, task.effort);
  assert.ok(row("dsh-tui").inject.includes("workmuxDst"));
  const roster = rows.find((r) => r.insert).insert.filter((r) => r.name.endsWith("dsh-agent-preset"));
  assert.deepEqual(roster.filter((r) => r.config.plugins.length).map((r) => r.config.id), [preset]);
  assert.deepEqual(roster.filter((r) => !r.config.plugins.length).map((r) => r.config.id),
    ["standard", "chat", "ptc", "minimal", "cordis"]);
  assert.equal(realpathSync(join(root, "profiles/dsh-tui/node_modules", tui)), profile(f.home));
  const refused = () => assert.throws(() => execFileSync(command[0], command.slice(1), {
    cwd: task.workspace.path, env: { HOME: f.home, PATH: process.env.PATH }, stdio: "pipe",
  }));
  for (const extra of ["cordis.patch.yml", "profiles/dsh-tui/cordis.patch.yml",
    "profiles/dsh-tui/node_modules/rogue", "sessions/other"]) {
    writeFileSync(join(root, extra), "[]");
    refused();
    rmSync(join(root, extra));
  }
  const manifest = join(f.home, "@deepseek-ai/dsh/package.json");
  writeFileSync(manifest, JSON.stringify({ ...json(manifest), version: "unknown" }));
  refused();
});

nativeTest("dst refuses a replaced bundle or unsafe DSH credential path before dispatch", (t) => {
  const f = project(t);
  install(f);
  const bundle = profile(f.home);
  const file = join(bundle, "package.json");
  const good = json(file);
  const command = () => dstCommand({ ...options, workspace: { path: f.cwd }, attempt: randomUUID() }, "input");
  for (const change of [{ version: "other" }, { main: "other" }, { exports: {} }]) {
    writeFileSync(file, JSON.stringify({ ...good, ...change }));
    assert.throws(command);
  }
  writeFileSync(file, JSON.stringify(good));
  for (const name of ["bin/dsh-tui.js", "lib/bundle/index.js", "cordis.patch.yml"]) {
    const path = join(bundle, name);
    rmSync(path);
    symlinkSync(file, path);
    assert.throws(command);
    rmSync(path);
    writeFileSync(path, "[]");
  }
  const dsh = join(f.home, ".dsh");
  const credentials = join(dsh, ".credentials.yaml");
  const other = join(dsh, "other");
  writeFileSync(other, "synthetic", { mode: 0o600 });
  symlinkSync(other, credentials);
  assert.throws(command);
  rmSync(credentials);
  linkSync(other, credentials);
  assert.throws(command);
  rmSync(other);
  chmodSync(credentials, 0o644);
  assert.throws(command);
  chmodSync(credentials, 0o600);
  chmodSync(dsh, 0o755);
  assert.throws(command);
  chmodSync(dsh, 0o700);
  if (process.platform !== "darwin") return assert.throws(command);
  const args = command();
  const patch = args[args.indexOf("--patch") + 1];
  assert.deepEqual(json(patch).find((r) => r.id === "credentials"),
    { id: "credentials", disabled: false, config: { path: credentials, watch: false } });
  assert.ok(!args.includes(credentials) && !JSON.stringify([args, json(patch)]).includes("synthetic"));
  chmodSync(credentials, 0o644);
  assert.throws(() => execFileSync(args[0], args.slice(1), { stdio: "pipe" }));
  chmodSync(credentials, 0o600);
  rmSync(credentials);
  assert.throws(() => execFileSync(args[0], args.slice(1), { stdio: "pipe" }));
});

if (process.env.NATIVE_SANDBOX === "1") nativeTest("macOS protects the original DSH login across exec and child launch", (t) => {
  const f = project(t);
  install(f);
  const credentials = join(f.home, ".dsh/.credentials.yaml");
  writeFileSync(credentials, "synthetic", { mode: 0o600 });
  writeFileSync(join(f.home, "@deepseek-ai/dsh/lib/bin.js"), `#!/usr/bin/env node
    const fs = require("node:fs");
    const config = JSON.parse(fs.readFileSync(process.argv[3])).find(row => row.id === "credentials").config;
    if (process.env.DEEPSEEK_API_KEY || fs.readFileSync(config.path, "utf8") !== "synthetic") process.exit(2);
    for (const path of [config.path, config.path + ".tmp"]) {
      try { fs.writeFileSync(path, "changed"); process.exit(3); }
      catch (error) { if (error.code !== "EPERM") throw error; }
    }
    fs.writeFileSync(process.env.HOME + "/isolated", "ok");
    console.log(process.ppid);
  `);
  const task = { ...options, workspace: { path: f.cwd }, attempt: randomUUID() };
  const command = dstCommand(task, "input");
  const child = spawnSync(command[0], command.slice(1), {
    encoding: "utf8", env: { HOME: f.home, PATH: process.env.PATH, DEEPSEEK_API_KEY: "unused" },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(Number(child.stdout), child.pid);
  assert.equal(readFileSync(credentials, "utf8"), "synthetic");
  assert.equal(readFileSync(join(f.home, ".workmux-callback", "dst-" + task.attempt, "isolated"), "utf8"), "ok");
});

nativeTest("rejects repository .env before opening the tab", (t) => {
  const f = project(t);
  install(f);
  writeFileSync(".env", "DSH_TUI_PRESET=minimal");
  const git = (...args) => execFileSync("git", args, { stdio: "pipe" });
  git("add", ".env");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "config");
  const { task } = reserve("audit", options);
  assert.throws(() => launch(task, options));
  assert.equal(read("audit.worker").failure.code, "unsafe-mode");
  assert.equal(existsSync(join(f.home, "window")), false);
});

test("the preset only inherits the guard's read tool and limits it to this checkout", async (t) => {
  const { home, cwd } = project(t);
  let reader;
  const tools = {
    restrict: (mask) => assert.deepEqual(mask, { allow: ["read"] }),
    register: (tool) => { reader = tool; },
  };
  apply({ tools }, { scoped: true });
  assert.equal(reader, undefined);
  const controls = {
    DSH_HOME: home, DSH_TUI_PRESET: preset, DSH_TUI_BACKEND: "dsh",
    DSH_TUI_WORKSPACE_TARGET: cwd, DSH_TUI_SESSION_ROOT: join(home, "sessions"),
  };
  const previous = { ...process.env };
  try {
    Object.assign(process.env, controls);
    apply({ tools: { ...tools, guard: () => {} }, on: () => {}, provide: () => {} }, { scoped: false });
  } finally {
    for (const key of Object.keys(controls)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
  assert.equal(reader.name, "read");
  assert.equal(await reader.execute({ file_path: "README.md" }), "hello");
  writeFileSync(join(home, "other"), "other");
  symlinkSync(join(home, "other"), "link");
  for (const file_path of ["link", "../other", join(cwd, "README.md"), ".git/config", ".env"])
    await assert.rejects(reader.execute({ file_path }));
});

function live(t) {
  const f = project(t);
  install(f);
  const { task } = reserve("audit", options);
  launch(task, options);
  const prompt = json(join(f.home, "window")).at(-1);
  const id = randomUUID();
  const root = join(f.home, ".workmux-callback", "dst-" + task.attempt);
  const key = "--" + task.workspace.path.slice(1).replaceAll("/", "-").replaceAll(" ", "~0020") + "--";
  const projectDir = join(root, "sessions", key);
  const dir = join(projectDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "session.v4.jsonl");
  const events = records(task, id, prompt, true);
  const session = { id, header: events[0], snapshotEvents: () => events.slice(1, 14) };
  let guard, stream, definition;
  const controls = {
    DSH_HOME: root, DSH_TUI_PRESET: preset, DSH_TUI_BACKEND: "dsh",
    DSH_TUI_WORKSPACE_TARGET: task.workspace.path, DSH_TUI_SESSION_ROOT: join(root, "sessions"),
  };
  const previous = { ...process.env };
  process.chdir(task.workspace.path);
  try {
    Object.assign(process.env, controls);
    apply({
      sessions: { get: (key) => key === id ? session : undefined },
      tools: { guard: (fn) => { guard = fn; }, register: (tool) => { definition = tool; } },
      on: (name, fn) => { if (name === "llm/stream") stream = fn; },
      provide: (name) => assert.equal(name, "workmuxDst"),
    }, { ...task, scoped: false });
    const request = { provider, model: task.model, reasoningEffort: task.effort,
      sessionId: id, tools: [{ name: "read" }], messages: [events[10].data] };
    for (const change of [{ model: "other" }, { reasoningEffort: "off" }, { messages: [] }, { tools: [{ name: "bash" }] }])
      assert.throws(() => stream({ ...request, ...change }, () => true));
    assert.ok(guard({ name: "read", agent: { session } }));
    assert.equal(stream(request, () => true), true);
    assert.equal(guard({ name: "read", agent: { session }, definition }), undefined);
    assert.ok(guard({ name: "read", agent: { session }, definition: { name: "read" } }));
    assert.ok(guard({ name: "bash", agent: { session } }));
  } finally {
    for (const key of Object.keys(controls)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    process.chdir(f.cwd);
  }
  const proc = { cwd: task.workspace.path, name: "node", user_id: process.getuid() };
  const view = {
    pane: task.pane, window: task.window,
    processInfo: { child: { ...proc, pid: process.ppid }, foreground: { ...proc, pid: process.pid } },
    records: [{ app: "dsh-tui", owner: { pid: process.pid }, state: "working" }],
  };
  const update = () => writeFileSync(join(f.home, "view"), JSON.stringify(view));
  const write = (rows) => writeFileSync(file, lines(rows), { mode: 0o600 });
  const observe = () => {
    update();
    observeWorker(task, [], task.thread, task.session);
    return read("audit.progress");
  };
  return { task, view, file, events, observe, write, update, projectDir, root };
}

nativeTest("a complete log and a done signal without the pre-request identity cannot prove receipt", (t) => {
  const { root, view, events, write, observe } = live(t);
  rmSync(join(root, "request.json"));
  view.records[0].state = "done";
  write(events);
  const progress = observe();
  assert.equal(progress.state, "blocked");
  assert.equal(progress.failure.code, "receipt-missing");
  assert.equal(progress.accepted, undefined);
  assert.throws(() => reviewWorker("audit", {}));
});

nativeTest("Rex identity and a complete sole turn are both required through review and verification", (t) => {
  const { task, view, file, events, observe, write, update, projectDir } = live(t);
  assert.equal(observe().state, "blocked");
  write(events.slice(0, 14));
  const record = view.records[0];
  record.state = "done";
  assert.equal(observe().state, "blocked");
  record.state = "working";
  assert.equal(observe().state, "running");
  record.state = "done";
  write(events);
  assert.equal(observe().state, "pending-review");
  assert.equal(summary(reserve("audit", options).task).state, "pending-review");
  const verify = () => verifyWorker("audit", { checks: "独立阅读入口文档" });
  const review = () => reviewWorker("audit", {});
  assert.equal(review().report.result, report.result);
  assert.throws(() => reviewWorker("audit", { commit: task.workspace.sha }));
  const identity = view.processInfo;
  for (const [item, key, value] of [
    [record.owner, "pid", 1], [record, "app", "codex"], [record, "state", "working"],
    [identity.foreground, "cwd", process.cwd()], [identity.child, "pid", 1],
    [view, "window", "window:" + randomUUID()],
    [view, "rexLabel", "renamed"], [view, "rexPane", "block:" + randomUUID()],
    [view, "duplicateLabel", "window:" + randomUUID()],
  ]) {
    const original = item[key];
    item[key] = value;
    update();
    assert.throws(review);
    item[key] = original;
  }
  update();
  const dirty = join(task.workspace.path, "untracked");
  writeFileSync(dirty, "change");
  assert.throws(review);
  rmSync(dirty);
  const extra = join(projectDir, randomUUID());
  mkdirSync(extra);
  assert.throws(review);
  rmSync(extra, { recursive: true });
  write([...events, events[5]]);
  assert.equal(summary(task).state, "blocked");
  assert.throws(review);
  assert.throws(verify);
  write(events);
  const other = file + ".other";
  rmSync(file);
  writeFileSync(other, lines(events), { mode: 0o600 });
  symlinkSync(other, file);
  assert.throws(review);
  rmSync(file);
  rmSync(other);
  write(events);
  const result = verify();
  assert.equal(result.state, "completed");
  assert.equal(result.resource.reason, "interactive");
});

nativeTest("manual takeover denies review and verification and keeps the original pane", (t) => {
  const { task, view, events, observe, write } = live(t);
  view.records[0].state = "done";
  write(events);
  assert.equal(observe().state, "pending-review");
  keep(task, "takeover");
  assert.throws(() => reviewWorker("audit", {}));
  assert.throws(() => verifyWorker("audit", { checks: "核对 README.md" }));
  assert.equal(summary(task).resource.reason, "takeover");
  assert.equal(summary(task).state, "blocked");
});

// Verification reads the live evidence in summary() and again before deciding.
const verifyChecks = 2;
for (const action of ["review", "verify"]) {
  nativeTest("dst " + action + " refuses takeover during its last process check", (t) => {
    const { task, view, events, write, observe } = live(t);
    view.records[0].state = "done";
    write(events);
    assert.equal(observe().state, "pending-review");
    const ps = join(process.env.HOME, "bin/ps");
    const checks = action === "verify" ? verifyChecks : 1;
    writeFileSync(ps, readFileSync(ps, "utf8") + `
      const fs = require("node:fs");
      fs.appendFileSync("checks", "x");
      if (fs.statSync("checks").size === ${checks})
        fs.writeFileSync(".local/workmux-callback/audit.intent",
          JSON.stringify({ attempt: "${task.attempt}", state: "retained", reason: "takeover" }), { mode: 0o600 });
    `);
    assert.throws(() => action === "verify"
      ? verifyWorker("audit", { checks: "独立阅读说明" }) : reviewWorker("audit", {}));
    assert.equal(readFileSync("checks", "utf8"), "x".repeat(checks));
    assert.equal(read("audit.intent")?.reason, "takeover");
    assert.equal(read("audit.decision"), undefined);
  });
}

function interceptGit(script) {
  writeFileSync(join(process.env.HOME, "bin/git"), `#!/usr/bin/env node
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    require("node:child_process").execFileSync("/usr/bin/git", args, { stdio: "inherit" });
    ${script}
  `, { mode: 0o700 });
}

for (const change of ["untracked file", "replaced attempt"]) {
  nativeTest("dst verify rejects " + change + " during the final primary HEAD check", (t) => {
    const { task, view, events, write, observe } = live(t);
    view.records[0].state = "done";
    write(events);
    assert.equal(observe().state, "pending-review");
    const late = join(task.workspace.path, "late");
    const replacement = randomUUID();
    interceptGit(`
      if (args.join(" ") === "rev-parse HEAD") {
        fs.appendFileSync("primary-checks", "x");
        if (fs.statSync("primary-checks").size === ${verifyChecks}) {
          const file = ".local/workmux-callback/audit.worker";
          if ("${change}" === "untracked file") fs.writeFileSync(${JSON.stringify(late)}, "late");
          else fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), attempt: "${replacement}" }));
        }
      }
    `);
    assert.throws(() => verifyWorker("audit", { checks: "独立阅读说明" }), /passing Worker evidence/);
    assert.equal(readFileSync("primary-checks", "utf8"), "x".repeat(verifyChecks));
    if (change === "untracked file") assert.ok(existsSync(late));
    else assert.equal(read("audit.worker").attempt, replacement);
    assert.equal(read("audit.decision"), undefined);
  });
}

nativeTest("dst review checks the session after the final workspace status and never logs extra input", (t) => {
  const { view, file, events, write, observe } = live(t);
  view.records[0].state = "done";
  write(events);
  assert.equal(observe().state, "pending-review");
  const extra = { ...events[10], seq: events.length - 1, data: { text: "token=synthetic-input" } };
  interceptGit(`
    if (args.includes("status"))
      fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(lines([extra]))});
  `);
  assert.throws(() => reviewWorker("audit", {}), { message: /Missing or changed Worker/ });
  assert.equal(hash(readFileSync(file)), hash(lines([...events, extra])));
  assert.doesNotMatch(JSON.stringify(read("audit.progress")), /synthetic-input/);
});

nativeTest("dst verify rechecks the foreground PID after the final workspace status", (t) => {
  const { view, events, write, observe } = live(t);
  view.records[0].state = "done";
  write(events);
  assert.equal(observe().state, "pending-review");
  view.processInfo.foreground.pid = 1;
  interceptGit(`
    if (args.includes("status")) {
      fs.appendFileSync("status-checks", "x");
      if (fs.statSync("status-checks").size === ${verifyChecks})
        fs.writeFileSync(process.env.HOME + "/view", ${JSON.stringify(JSON.stringify(view))});
    }
  `);
  assert.throws(() => verifyWorker("audit", { checks: "独立阅读说明" }), /passing Worker evidence/);
  assert.equal(readFileSync("status-checks", "utf8"), "x".repeat(verifyChecks));
  assert.equal(json(join(process.env.HOME, "view")).processInfo.foreground.pid, 1);
  assert.equal(read("audit.decision"), undefined);
});
