import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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
const { dstCommand, dstReceipt, dstRuntimeSupported, dstTurn } = await import("../src/dst-interactive.mjs");
const { observeWorker } = await import("../src/worker-watch.mjs");
const { evidence } = await import("../src/worker-receipt.mjs");
const { keep } = await import("../src/worker-cleanup.mjs");
const { bind, lock } = await import("../src/tickets.mjs");
const { read, save } = await import("../src/worker-state.mjs");
const { launch, reserve, reviewWorker, summary, verifyWorker, workerCommand } = await import("../src/workers.mjs");

const cli = resolve(import.meta.dirname, "../bin/workmux-callback.mjs");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const options = {
  session: "session:" + randomUUID(), brief: "核对 README.md；$(false) --resume x",
  agent: "dst", interactive: true, "read-only": true,
  model: "deepseek-v4-pro", effort: "high",
};

function project(t, development = false) {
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
  if (development) {
    writeFileSync("guide.md", "guide");
    mkdirSync("test");
    writeFileSync(testFile, `
      import assert from "node:assert/strict";
      import { readFileSync, writeFileSync } from "node:fs";
      import { test } from "node:test";
      test("both proposed changes are present", () => {
        assert.equal(readFileSync("README.md", "utf8"), "hello world");
        assert.equal(readFileSync("guide.md", "utf8"), "new guide");
        assert.equal(process.env.HOME, undefined);
        assert.throws(() => writeFileSync("forbidden", "1"));
      });
    `);
    git("add", "guide.md", testFile);
  }
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test");
  bind(process.env.CODEX_THREAD_ID);
  writeFileSync(lock, String(process.pid));
  save("worker-listener", { session: options.session, pid: process.pid, labels: 1, interactive: 1, edits: 1 });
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
const proposal = {
  result: "更新两份文档", passed: true,
  edits: [
    { path: "README.md", before: "hello", after: "hello world" },
    { path: "guide.md", before: "guide", after: "new guide" },
  ],
};
const editPaths = proposal.edits.map((edit) => edit.path);
const testFile = "test/docs.test.mjs";
const editRequest = { ...options, "read-only": false, edit: editPaths, "test-file": testFile };
const lines = (rows) => rows.map((r) => JSON.stringify(r) + "\n").join("");

function records(task, id, prompt, refresh = false, paths = ["README.md"], final = report) {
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
  const chunks = (block, index) => [
    { type: "chunk", time, chunk: { type: "block-start", index, blockType: block.type } },
    ...(block.type === "tool-call" ? [
      { type: "tool-call-chunks", index, time0: time, dt: [], id: block.id, name: block.name, args: [""] },
      { type: "tool-call-chunks", index, time0: time, dt: [], id: block.id, args: [block.arguments] },
    ] : [
      { type: "text-chunks", index, time0: time, dt: [0], texts: [block.text.slice(0, 4), block.text.slice(4)] },
    ]),
    { type: "chunk", time, chunk: { type: "block-end", index, block: { ...block } } },
  ];
  const answer = (content, kind) => add("assistant/message", {
    ...pos, message: { role: "assistant", source: { kind: "model", provider, model: task.model }, content },
    stream: [
      ...content.flatMap(chunks),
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
  for (const group of paths) {
    const files = Array.isArray(group) ? group : [group];
    const calls = files.map((path, i) => ({ type: "tool-call", name: "read", id: pos.step + "-" + i,
      arguments: JSON.stringify({ file_path: path }) }));
    answer(calls, "tool-calls");
    const seqs = calls.map((call) => add("tool/call", {
      ...pos, callId: call.id, name: call.name, arguments: call.arguments,
    }));
    for (const [i, call] of calls.entries()) {
      const text = proposal.edits.find((edit) => edit.path === files[i])?.before ?? "other";
      add("tool/result", { ...pos, message: { role: "tool", toolCallId: call.id, isError: false,
        source: { kind: "tool", callId: call.id }, content: [{ type: "text", text }] } },
      { ...append, sourceEventSeqs: [seqs[i]] });
    }
    add("step/end", { ...pos });
    pos.step++;
    add("step/start", { ...pos });
    if (refresh && pos.step === 2) add("request/header", {
      reason: "change", header: { ...structuredClone(header), adapterDefaults: { maxTokens: true } },
    });
  }
  answer([{ type: "text", text: JSON.stringify(final) }], "stop");
  add("step/end", { ...pos });
  add("turn/end", { turn: 1, reason: { kind: "completed" } });
  return events;
}

test("dst proposals require a successful read of every exact target in this turn", () => {
  const prompt = "propose edits";
  const task = { ...options, edits: editPaths, testFile, started: Date.now(),
    workspace: { path: "/tmp/fake" }, promptHash: hash(prompt) };
  const id = randomUUID();
  const events = (paths) => records(task, id, prompt, true, paths, proposal);
  const originals = new Map(proposal.edits.map(({ path, before }) => [path, before]));
  const parse = (rows) => dstTurn(task, id, lines(rows), originals);
  const rows = events(editPaths.toReversed());
  assert.deepEqual(JSON.parse(parse(rows)), proposal);
  const parallel = events([editPaths]);
  assert.deepEqual(JSON.parse(parse(parallel)), proposal);
  const [first, second] = parallel.filter((event) => event.type === "tool/result");
  second.sourceEventSeqs = first.sourceEventSeqs;
  assert.throws(() => parse(parallel), { failure: { stage: "tool", code: "tool-mismatch" } });
  assert.equal(parse(rows.slice(0, 14)), undefined);
  for (const paths of [[], ["README.md"], ["guide.md", "guide.md"], ["README.md", testFile],
    ["README.md", "Guide.md"]]) {
    assert.throws(() => parse(events(paths)), { failure: { stage: "tool", code: "tool-incomplete" } });
  }
  const failed = events(editPaths);
  failed.findLast((event) => event.type === "tool/result").data.message.isError = true;
  assert.throws(() => parse(failed), { failure: { stage: "tool", code: "tool-failed" } });
  const extra = { ...rows[10], seq: rows.length - 1 };
  assert.throws(() => parse([...rows, extra]), { failure: { stage: "receipt", code: "turn-changed" } });
});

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

function cliEnv() {
  const { PATH, HOME, CODEX_HOME, CODEX_THREAD_ID } = process.env;
  return { PATH, HOME, CODEX_HOME, CODEX_THREAD_ID };
}

test("the declared Node floor supports native dst and excludes earlier runtimes", () => {
  const { engines } = json(resolve(import.meta.dirname, "../package.json"));
  assert.equal(engines.node, ">=26.13.1");
  assert.equal(dstRuntimeSupported(engines.node.slice(2)), true);
  for (const version of ["24.22.3", "26.12.9", "26.13.0"]) {
    assert.equal(dstRuntimeSupported(version), false, version);
  }
});

test("CLI pins the default route and rejects an unknown TUI version before opening Rex", (t) => {
  const f = project(t);
  install(f);
  const file = join(f.home, "@deepseek-harness-tui/dsh-tui/package.json");
  writeFileSync(file, JSON.stringify({ ...json(file), version: "0.22.3" }));
  assert.throws(() => execFileSync(process.execPath, [
    cli, "worker", "dispatch", "audit", "--session", options.session, "--brief", options.brief,
    "--interactive", "--agent", "dst", "--read-only",
  ], { env: cliEnv(), stdio: "pipe" }), /blocked at window/);
  const task = read("audit.worker");
  assert.equal(task.interactive, true);
  assert.equal(task.model, "deepseek-flash");
  assert.equal(task.effort, "max");
  assert.equal(task.failure.code, "engine-launch");
  assert.equal(existsSync(join(f.home, "window")), false);
});

test("private launcher strips inherited controls and runs the synthetic TUI in a new background worktree", (t) => {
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

test("dst refuses a replaced bundle or unsafe DSH credential path before dispatch", (t) => {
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

if (process.env.NATIVE_SANDBOX === "1") test("macOS protects the original DSH login across exec and child launch", (t) => {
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

test("rejects repository .env before opening the tab", (t) => {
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

function live(t, request = options, paths) {
  const f = project(t, !!request.edit);
  install(f);
  const { task } = reserve("audit", request);
  launch(task, request);
  return turn(f, task, paths);
}

function turn(f, task, paths = task.edits) {
  const prompt = json(join(f.home, "window")).at(-1);
  const id = randomUUID();
  const root = join(f.home, ".workmux-callback", "dst-" + task.attempt);
  const key = "--" + task.workspace.path.slice(1).replaceAll("/", "-").replaceAll(" ", "~0020") + "--";
  const projectDir = join(root, "sessions", key);
  const dir = join(projectDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "session.v4.jsonl");
  const events = records(task, id, prompt, true, paths, task.edits ? proposal : report);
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
    return read(task.id + ".progress");
  };
  return { task, view, file, events, observe, write, update, projectDir, root };
}

test("dst CLI dispatch and watcher leave a verified proposal pending explicit application", async (t) => {
  const f = project(t, true);
  install(f);
  const listener = read("worker-listener");
  save("worker-listener", { ...listener, edits: undefined });
  assert.throws(() => reserve("audit", editRequest), /interactive support/);
  save("worker-listener", listener);
  const child = spawn(process.execPath, [
    cli, "worker", "dispatch", "audit", "--session", options.session, "--brief", options.brief,
    "--interactive", "--agent", "dst", ...editPaths.flatMap((file) => ["--edit", file]),
    "--test-file", testFile,
  ], { env: cliEnv() });
  let output = "", diagnostic = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (diagnostic += chunk));
  const exit = once(child, "close");
  for (let i = 0; i < 400 && child.exitCode === null && !read("audit.worker")?.pane; i++) await delay(50);
  const task = read("audit.worker");
  assert.ok(task?.pane, diagnostic);
  assert.equal(task.label, "audit · 开发 · dst");
  assert.equal(task.sandbox, "read-only");
  assert.deepEqual(task.edits, editPaths);
  assert.equal(task.testFile, testFile);
  const prompt = json(join(f.home, "window")).at(-1);
  assert.ok(prompt.includes(JSON.stringify(editPaths)) && prompt.includes(testFile));
  const { events, view, file, write, observe } = turn(f, task);
  view.records[0].state = "done";
  write(events);
  const stamp = Math.floor(Date.now() / 1000);
  utimesSync(file, stamp, stamp);
  const progress = observe();
  const [code] = await exit;
  assert.equal(progress.state, "pending-apply");
  assert.equal(code, 0, diagnostic);
  assert.equal(JSON.parse(output).state, "pending-apply");
  assert.throws(() => reviewWorker("audit", {}));
  assert.throws(() => verifyWorker("audit", { checks: "只读核对" }));
  for (const { path, before, after } of proposal.edits) {
    assert.equal(readFileSync(join(task.workspace.path, path), "utf8"), before);
    assert.ok(!output.includes(after) && !JSON.stringify(progress).includes(after));
  }
  for (const suffix of ["apply", "tested", "decision"]) assert.equal(read("audit." + suffix), undefined);
  const worker = (action) => execFileSync(process.execPath, [cli, "worker", action, "audit"],
    { env: cliEnv(), stdio: "pipe" });
  appendFileSync(file, lines([{ ...events[10], seq: events.length - 1 }]));
  assert.equal(JSON.parse(worker("status")).state, "blocked");
  assert.throws(() => worker("apply"));
  write(events);
  utimesSync(file, stamp, stamp);
  assert.equal(JSON.parse(worker("status")).state, "blocked");
  assert.throws(() => worker("apply"));
  for (const suffix of ["apply", "tested", "decision"]) assert.equal(read("audit." + suffix), undefined);
  for (const { path, before } of proposal.edits)
    assert.equal(readFileSync(join(task.workspace.path, path), "utf8"), before);
});

test("dst edit receipts allow a running log to grow but reject a byte-identical replacement", (t) => {
  const { task, events, file, view, write, observe } = live(t, editRequest);
  write(events.slice(0, 14));
  const running = observe();
  assert.equal(running.state, "running");
  appendFileSync(file, lines(events.slice(14)));
  view.records[0].state = "done";
  assert.equal(observe().state, "pending-apply");
  writeFileSync(file + ".new", lines(events), { mode: 0o600 });
  renameSync(file + ".new", file);
  assert.throws(() => dstReceipt(task, running), { failure: { stage: "receipt", code: "turn-changed" } });
  assert.equal(summary(task).state, "blocked");
});

test("dst CLI aborts before the first replacement when the listener disappears during apply", (t) => {
  const { task, view, events, write, observe } = live(t, editRequest);
  view.records[0].state = "done";
  write(events);
  assert.equal(observe().state, "pending-apply");
  const ps = join(process.env.HOME, "bin/ps");
  appendFileSync(ps, `
    const fs = require("node:fs");
    fs.appendFileSync("apply-checks", "x");
    if (fs.statSync("apply-checks").size === 5)
      fs.renameSync(".local/workmux-callback/worker-listener", "stopped-listener");
  `);
  const result = spawnSync(process.execPath, [cli, "worker", "apply", "audit"],
    { env: cliEnv(), encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).state, "blocked");
  assert.equal(readFileSync("apply-checks", "utf8"), "xxxxx");
  assert.equal(read("worker-listener"), undefined);
  assert.equal(read("audit.tested").failure.code, "inactive");
  for (const { path, before } of proposal.edits)
    assert.equal(readFileSync(join(task.workspace.path, path), "utf8"), before);
});

test("dst CLI applies the authorized proposal, runs the fixed test and verifies a temporary commit", (t) => {
  const { task, events, view, write, observe } = live(t, editRequest);
  view.records[0].state = "done";
  write(events);
  assert.equal(observe().state, "pending-apply");
  const path = task.workspace.path;
  const git = (...args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const flags = [];
  if (process.env.NATIVE_SANDBOX !== "1") {
    // On hosts without nested macOS sandboxing still run the real permission-limited Node test.
    const shim = join(process.env.HOME, "test-runner.cjs");
    writeFileSync(shim, `
      const cp = require("node:child_process");
      const spawn = cp.spawn;
      cp.spawn = (program, args, options) => {
        const node = args.indexOf(process.execPath);
        if (program !== "/usr/bin/sandbox-exec" || node < 0 || args[node + 1] !== "--permission" ||
            args.at(-1) !== "${testFile}") throw new Error("Unexpected test launch");
        return spawn(process.execPath, args.slice(node + 1), options);
      };
      require("node:module").syncBuiltinESMExports();
    `);
    flags.push("--require", shim);
  }
  const run = (action, ...args) => JSON.parse(execFileSync(process.execPath, [
    ...(action === "apply" ? flags : []), cli, "worker", action, "audit", ...args,
  ], { env: cliEnv(), stdio: "pipe" }));
  const applied = run("apply");
  assert.equal(applied.state, "tested");
  assert.equal(read("audit.tested").check.exit, 0);
  assert.equal(read("audit.tested").proof, read("audit.progress").proof);
  assert.throws(() => run("apply"));
  assert.equal(observe().state, "pending-review");
  assert.equal(read("audit.decision"), undefined);
  for (const edit of proposal.edits) assert.equal(readFileSync(join(path, edit.path), "utf8"), edit.after);
  assert.throws(() => run("verify", "--checks", "缺少提交"));
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "temporary delivery");
  const commit = git("rev-parse", "HEAD");
  assert.equal(run("review", "--commit", commit).state, "pending-review");
  const verify = () => run("verify", "--commit", commit, "--checks", "独立核对两份文档");
  // The last process check must not let changed delivery bytes escape the snapshot.
  const ps = join(process.env.HOME, "bin/ps");
  const original = readFileSync(ps, "utf8");
  const target = join(path, "guide.md");
  for (const [action, checks] of [["review", 2], ["verify", 3]]) {
    writeFileSync(ps, original + `
      const fs = require("node:fs");
      fs.appendFileSync("${action}-checks", "x");
      if (fs.statSync("${action}-checks").size === ${checks})
        fs.writeFileSync(${JSON.stringify(target)}, "late save");
    `);
    assert.throws(() => action === "review" ? run("review", "--commit", commit) : verify());
    assert.equal(readFileSync(action + "-checks", "utf8"), "x".repeat(checks));
    assert.equal(readFileSync(target, "utf8"), "late save");
    assert.equal(read("audit.decision"), undefined);
    writeFileSync(target, "new guide");
  }
  // A new commit on the primary branch must also invalidate the last process check.
  const other = git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", task.workspace.sha + "^{tree}", "-p", task.workspace.sha, "-m", "advanced");
  writeFileSync(ps, original + `
    const fs = require("node:fs");
    fs.appendFileSync("last-primary-check", "x");
    if (fs.statSync("last-primary-check").size === 3)
      require("node:child_process").execFileSync("git", ["update-ref", "refs/heads/main", "${other}"]);
  `);
  assert.throws(verify);
  assert.equal(git("rev-parse", "refs/heads/main"), other);
  assert.equal(read("audit.decision"), undefined);
  git("update-ref", "refs/heads/main", task.workspace.sha, other);
  writeFileSync(ps, original);
  const result = verify();
  assert.equal(result.state, "completed");
  assert.equal(result.commit, commit);
  assert.equal(result.resource.reason, "interactive");
  assert.equal(evidence(task, read("audit.progress"), read("audit.decision")), true);
});

test("dst watcher refuses a proposal that skipped an authorized target", (t) => {
  const { task, events, view, write, observe } = live(t, editRequest, ["README.md"]);
  write(events.slice(0, 14));
  assert.equal(observe().state, "running");
  view.records[0].state = "done";
  write(events);
  const progress = observe();
  assert.equal(progress.state, "blocked");
  assert.equal(progress.failure.code, "tool-incomplete");
  assert.equal(read("audit.apply"), undefined);
  assert.equal(readFileSync(join(task.workspace.path, "README.md"), "utf8"), "hello");
});

test("dst applied proposals keep the original turn, worktree and primary base pinned", (t) => {
  const { task, view, events, write, update } = live(t, editRequest);
  view.records[0].state = "done";
  update();
  const truncated = structuredClone(events);
  truncated.findLast((row) => row.type === "tool/result").data.message.content[0].text = "gu";
  write(truncated);
  assert.throws(() => dstReceipt(task, {}), { failure: { stage: "tool", code: "tool-mismatch" } });
  write(events);
  const receipt = dstReceipt(task, {});
  assert.throws(() => dstReceipt(task, {}, true));
  assert.throws(() => dstReceipt(task, { ...receipt, proof: "wrong" }, true));
  const check = (applied) => dstReceipt(task, receipt, applied);
  const git = (...args) => execFileSync("git", args, { stdio: "pipe" });
  const commit = (...args) => git(...args, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "-qam", "fixture");
  const root = task.workspace.path;
  for (const { path, after } of proposal.edits) {
    writeFileSync(join(root, path), after);
    assert.throws(() => check());
    assert.throws(() => check("true"));
    assert.equal(check(true).proof, receipt.proof);
  }
  commit("-C", root);
  assert.throws(() => check());
  assert.equal(check(true).proof, receipt.proof);
  view.records[0].state = "working";
  update();
  assert.throws(() => check(true));
  view.records[0].state = "done";
  update();
  const changed = { ...task, testFile: "test/other.test.mjs" };
  save("audit.worker", changed);
  assert.throws(() => dstReceipt(changed, receipt, true));
  save("audit.worker", task);
  view.rexLabel = "renamed";
  update();
  assert.throws(() => check(true));
  delete view.rexLabel;
  update();
  git("-C", root, "branch", "-m", "other");
  assert.throws(() => check(true));
  git("-C", root, "branch", "-m", task.workspace.name);
  assert.equal(check(true).proof, receipt.proof);
  write([...events, { ...events[10], seq: events.length - 1 }]);
  assert.throws(() => check(true));
  write(events);
  assert.throws(() => check(true));
  writeFileSync("README.md", "changed primary");
  commit();
  assert.throws(() => check(true), { failure: { stage: "worker", code: "workspace-changed" } });
});

test("a complete log and a done signal without the pre-request identity cannot prove receipt", (t) => {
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

test("Retirement inventory skips native verification and its Git filters", async t => {
  const { task, view, events, observe, write } = live(t);
  view.records[0].state = "done";
  write(events);
  assert.equal(observe().state, "pending-review");
  const { writePolicy } = await import("../src/local-policy.mjs");
  writePolicy(".workers", { id: randomUUID(), binding: task.binding, thread: task.thread,
    review: false, cleanup: true, delay: 600 });
  writeFileSync(".git/info/attributes", "README.md filter=check\n");
  execFileSync("git", ["config", "filter.check.clean", 'touch "$HOME/filter-triggered" && cat']);
  writeFileSync(join(task.workspace.path, "README.md"), "hello");
  const list = retire => workerCommand("resources", undefined, { session: task.session, retire });
  const preview = await list(true);
  assert.equal(existsSync(join(process.env.HOME, "filter-triggered")), false);
  assert.deepEqual(preview, []);
  assert.equal((await list(false))[0].id, task.id);
  assert.equal(existsSync(join(process.env.HOME, "filter-triggered")), false);
});

test("Rex identity and a complete sole turn are both required through review and verification", (t) => {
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
  const reviewed = observe();
  assert.equal(reviewed.state, "pending-review");
  assert.equal(reviewed.proof, hash(lines(events)));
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
  assert.throws(() => dstReceipt(task, read("audit.progress"), true));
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
  const confirmed = read("audit.decision");
  const saved = read("audit.progress");
  assert.equal(evidence(task, saved), false);
  assert.equal(evidence(task, saved, confirmed), true);
  assert.equal(evidence(task, saved, { ...confirmed, checks: "other" }), false);
  write([...events, events[5]]);
  assert.equal(evidence(task, saved, confirmed), false);
});

test("manual takeover denies review and verification and keeps the original pane", (t) => {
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
  test("dst " + action + " refuses takeover during its last process check", (t) => {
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
  test("dst verify rejects " + change + " during the final primary HEAD check", (t) => {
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

test("dst review checks the session after the final workspace status and never logs extra input", (t) => {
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

test("dst verify rechecks the foreground PID after the final workspace status", (t) => {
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

test("audited dst proposals cannot grant workspace write to a repair", async t => {
  const f = project(t, true);
  install(f);
  save("worker-listener", { ...read("worker-listener"), plans: 1, audits: 1 });
  const plan = { steps: "audit", minutes: "15", parallel: "1" };
  await workerCommand("plan", "guide", { ...plan, audit: "audit+review+fix+again" });
  assert.throws(() => reserve("audit", { ...editRequest, plan: "guide" }), /Repairs/);
  assert.equal(read("audit.worker"), undefined);
  await workerCommand("plan", "notes", { ...plan, steps: "update", audit: "update+check" });
  const request = { ...editRequest, plan: "notes" };
  const { task } = reserve("update", request);
  launch(task, request);
  const { events, view, write, observe } = turn(f, task);
  view.records[0].state = "done";
  write(events);
  assert.equal(observe().state, "pending-apply");
  const { batches, steps } = await workerCommand("pending", "notes", {});
  assert.equal(steps[1].ready, false);
  assert.equal(batches[0].action, "next");
  const [item] = await workerCommand("next", batches[0].id, {});
  assert.equal(item.state, "pending-apply");
  assert.equal(read("update.apply"), undefined);
});
