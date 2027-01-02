import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, statSync,
  symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { ADAPTER_HARNESSES, capabilitiesFor, getAdapter, probeAdapters } from "../src/adapters/index.mjs";
import { compileWorkflow, resolveTeam } from "../src/workflow-config.mjs";
import { buildRolePrompt, roleSkill } from "../src/workflow-skill.mjs";

const permissions = ["intent", "workspace-write", "proposal", "read-only"];
const programs = { codex: "codex", agy: "agy", dst: "dsh" };
const replies = {
  "codex --version": "codex-cli 1.9.0",
  "codex exec --help": [
    "Commands:", "  resume  Continue a session", "Options:", "  --json", "  -s, --sandbox <MODE>",
    "  -m, --model <MODEL>", "  -C, --cd <DIR>", "  --skip-git-repo-check",
    "  --ignore-user-config", "  --web-search <MODE>",
  ].join("\n"),
  "agy --version": "3.0.0",
  "agy --help": "--sandbox --mode --input-format --output-format --conversation --model --settings",
  "dsh --version": "2.1.0",
  "dsh --profile headless --help": "--json\n--permission-mode\n--approval-policy\n--session-id",
  "dsh --help": "--patch <path>",
};

function execFile(program, args) {
  return replies[[program, ...args].join(" ")] + "\n";
}

test("CLI probes allow 15 seconds per command for cold starts by default", () => {
  const timeouts = new Set();
  probeAdapters(undefined, { execFile(program, args, { timeout }) {
    timeouts.add(timeout);
    return execFile(program, args);
  } });
  assert.deepEqual([...timeouts], [15000]);
});

test("adapter contract uses only known programs, fixed arguments and the supplied environment and timeout", () => {
  assert.deepEqual(ADAPTER_HARNESSES, Object.keys(programs));
  assert.ok(Object.isFrozen(ADAPTER_HARNESSES));
  for (const name of ["unknown", "constructor", "__proto__", "dsh"]) {
    assert.throws(() => getAdapter(name), /unknown.*harness/i);
    assert.throws(() => probeAdapters([name]), /unknown.*harness/i);
  }
  const env = { PATH: "/mock" };
  const calls = [];
  const probes = probeAdapters(undefined, {
    env, timeoutMs: 321,
    execFile(program, args, options) {
      assert.equal(options.env, env);
      assert.equal(options.timeout, 321);
      assert.ok(!options.shell);
      assert.ok(Array.isArray(args));
      calls.push([program, ...args].join(" "));
      return execFile(program, args);
    },
  });
  assert.deepEqual(calls.sort(), Object.keys(replies).sort());
  for (const [harness, program] of Object.entries(programs)) {
    const adapter = getAdapter(harness);
    assert.equal(adapter.harness, harness);
    assert.equal(adapter.program, program);
    for (const action of ["launch", "observe", "stop", "verifyReceipt"])
      assert.equal(typeof adapter[action], "function");
    assert.deepEqual(probes[harness], {
      harness, program, version: replies[program + " --version"], available: true,
      modes: ["headless"], permissions, resume: true, jsonStream: true, models: "any", reason: null,
    });
    assert.deepEqual(probeAdapters([harness], { execFile }), { [harness]: probes[harness] });
  }
});

test("missing executables, timeouts, failed commands and empty versions grant no permissions", () => {
  for (const harness of ADAPTER_HARNESSES) {
    const adapter = getAdapter(harness);
    for (const [error, reason] of [
      [{ code: "ENOENT" }, "binary-missing"], [{ code: "ETIMEDOUT" }, "probe-failed"],
      [{ status: 1 }, "probe-failed"], [null, "probe-failed"],
    ]) {
      const result = adapter.probe({ execFile(program, args) {
        if (!error) return "  \n";
        if (error.status && args.includes("--version")) return execFile(program, args);
        throw Object.assign(new Error("private output"), error);
      } });
      assert.equal(result.available, false);
      assert.equal(result.reason, reason);
      assert.deepEqual(result.permissions, []);
      assert.doesNotMatch(JSON.stringify(result), /private output/);
    }
  }
});

test("every required flag and the resume subcommand must be present as distinct tokens in the right help", () => {
  for (const harness of ADAPTER_HARNESSES) {
    const adapter = getAdapter(harness);
    for (const [command, help] of Object.entries(replies)) {
      if (!command.startsWith(adapter.program + " ") || !command.endsWith("--help")) continue;
      for (const token of help.match(/--[\w-]+|\bresume\b/g)) {
        const result = adapter.probe({ execFile(program, args) {
          if ([program, ...args].join(" ") !== command) return execFile(program, args);
          return [help.replace(token, token + "-other"), "  -x    Former alias for " + token,
            "  example " + token, "          " + token + " and --effort to update those defaults."].join("\n");
        } });
        assert.equal(result.available, false, command + " missing " + token);
        assert.equal(result.reason, "missing-flags");
        assert.deepEqual(result.permissions, []);
      }
    }
  }
});

test("agy combines help declarations from stdout and stderr even with a startup notice", () => {
  for (const stdout of ["", "startup notice", "--sandbox"]) {
    const result = getAdapter("agy").probe({ execFile(program, args, options) {
      if (args.includes("--version")) return execFile(program, args);
      writeSync(options.stdio[2], execFile(program, args).replace(stdout, ""));
      return stdout;
    } });
    assert.equal(result.available, true);
  }
});

function agent(harness, role, permission) {
  return { harness, role, permission, model: "custom-v3", prompt: "只处理本轮目标", concurrency: 1 };
}

test("object and array probes enforce model restrictions and require both resume and JSON streaming for intent", () => {
  for (const probe of Object.values(probeAdapters(undefined, { execFile }))) {
    const { harness } = probe;
    const agents = {
      lead: agent(harness, "coordinator", "intent"),
      peer: agent(harness, "reviewer", "read-only"),
    };
    const reviewer = { harness, role: "reviewer", model: "custom-v3", permission: "read-only" };
    for (const change of [{ resume: false }, { jsonStream: false }, { permissions: ["read-only"] }]) {
      assert.deepEqual(capabilitiesFor([{ ...probe, ...change }], agents), [reviewer]);
    }
    for (const change of [{ models: [] }, { models: ["custom-v30"] }, { available: 1 }])
      assert.deepEqual(capabilitiesFor({ [harness]: { ...probe, ...change } }, agents), []);
    assert.deepEqual(capabilitiesFor([{ ...probe, models: ["custom-v3"] }], agents), [
      { harness, role: "coordinator", model: "custom-v3", permission: "intent" }, reviewer,
    ]);
    const fallback = { ...reviewer, model: "default" };
    const forDefault = models => capabilitiesFor([{ ...probe, models }], [fallback]);
    assert.deepEqual(forDefault(["custom-v3"]), [fallback]);
    for (const models of [[], [""], [null], Array(1), ["custom-v3", 0]]) assert.deepEqual(forDefault(models), []);
  }
});

for (const permission of ["workspace-write", "proposal"]) {
  test("27 role assignments with fixed files and tests, including capability loss: " + permission, () => {
    const probes = probeAdapters(undefined, { execFile });
    const files = ["src/client.mjs", "src/server.mjs"];
    const tests = ["test/client.test.mjs", "test/server.test.mjs"];
    let count = 0;
    for (const lead of ADAPTER_HARNESSES) for (const dev of ADAPTER_HARNESSES) for (const peer of ADAPTER_HARNESSES) {
      const agents = {
        coordinator: agent(lead, "coordinator", "intent"),
        developer: agent(dev, "developer", permission),
        reviewer: agent(peer, "reviewer", "read-only"),
      };
      const config = {
        agents,
        workflow: { name: "timeout", coordinator: "coordinator", steps: [
          { id: "update", needs: [], developer: "developer", reviewer: "reviewer", files, validator: "node" },
        ] },
        validators: { node: { tests, artifacts: [], e2e: ["test/flow.test.mjs"] } },
        resources: { developer: 1, reviewer: 1, windows: 2, trees: 2 },
        policy: { minutes: 60, repairs: 1, supplements: 1, calls: 24 },
      };
      const spec = compileWorkflow(JSON.stringify(config), config, 1);
      const [step] = spec.steps;
      assert.deepEqual(step.files, files);
      assert.deepEqual(step.tests, tests);
      const resolve = results => resolveTeam(spec, step, capabilitiesFor(results, spec.agents));
      assert.deepEqual(resolve(probes), agents);
      for (const harness of ADAPTER_HARNESSES) {
        const probe = probes[harness];
        const noWrite = { ...probes, [harness]: { ...probe, permissions: probe.permissions.filter(p => p !== "workspace-write") } };
        const offline = { ...probes, [harness]: { ...probe, available: false } };
        if (dev === harness && permission === "workspace-write") assert.throws(() => resolve(noWrite), /unavailable/);
        else assert.deepEqual(resolve(noWrite), agents);
        if ([lead, dev, peer].includes(harness)) assert.throws(() => resolve(offline), /unavailable/);
        else assert.deepEqual(resolve(offline), agents);
      }
      count++;
    }
    assert.equal(count, 27);
  });
}

for (const [harness, program] of Object.entries(programs)) {
  test("local CLI version and help with isolated HOME: " + program, t => {
    const { PATH } = process.env;
    if (!PATH.split(delimiter).some(dir => existsSync(join(dir, program)))) return t.skip(program + " not installed");
    using home = mkdtempDisposableSync(join(tmpdir(), "workflow-probe-"));
    const result = getAdapter(harness).probe({ env: { PATH, HOME: home.path, NO_COLOR: "1" } });
    assert.equal(result.available, true, result.reason);
    assert.ok(result.version.trim());
    assert.deepEqual(result.permissions, permissions);
    t.diagnostic(result.version);
  });
}

const roles = { intent: "coordinator", "workspace-write": "developer", proposal: "developer", "read-only": "reviewer" };
const noisyEnv = { PATH: "/mock", CODEX_HOME: "/mock", CODEX_THREAD_ID: "other", REX_BLOCK: "other",
  GIT_DIR: "other", WORKMUX_TASK: "other", WORKMUX_WORKER: "0", GH_HOST: "other", GITHUB_ACTIONS: "other" };
const expectedUsage = { input: 25, cached: 7, uncached: 18, output: 9 };
const sessionId = harness => (harness === "dst" ? "session-" : "") + randomUUID();
const specFor = permission => ({
  role: roles[permission], permission, cwd: "/temporary checkout", header: "[Workmux R8]",
  templatePrompt: "仅处理当前任务", body: ["第一份文件", "第二份文件"],
});

function events(harness, spec, id, answer = "已核对") {
  const { cwd } = spec;
  if (harness === "codex") return [
    { type: "thread.started", thread_id: id },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "thinking" } },
    { type: "item.completed", item: { type: "agent_message", text: answer } },
    { type: "turn.completed", usage: { input_tokens: 25, cached_input_tokens: 7, output_tokens: 9 } },
  ];
  if (harness === "agy") return [
    { event: "init", conversation_id: id, init: { cwd, model: "custom-v3" } },
    { event: "step_update", step_update: { conversation_id: id, step_type: "user_input", state: "DONE" } },
    { event: "result", result: { conversation_id: id, response: answer, status: "SUCCESS",
      usage: { input_tokens: 18, cache_read_tokens: 7, output_tokens: 9, total_tokens: 27 } } },
  ];
  return [
    { type: "session", sessionId: id, cwd },
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "status", phase: "step_end", turn: 1, step: 1,
      usage: { inputTokens: 18, cacheReadTokens: 7, outputTokens: 9, totalTokens: 34 } },
    { type: "final", sessionId: id, reason: { kind: "completed" }, text: answer },
  ];
}

function fakeCli() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), pid: 2345, signals: [], input: "",
    kill(signal) {
      child.signals.push(signal);
      if (signal === "SIGKILL" || !child.ignoreTerm) queueMicrotask(() => child.emit("close", null, signal));
      return true;
    },
    spawn(program, args, options) {
      Object.assign(child, { program, args, options });
      return child;
    },
    finish(rows, code = 0) {
      const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n"));
      child.stdout.write(bytes.subarray(0, bytes.length - 5));
      child.stdout.end(bytes.subarray(bytes.length - 5));
      child.emit("close", code);
    },
  });
  child.stdin.on("data", chunk => { child.input += chunk; });
  return child;
}

const disabled = ["tool-plugin-manager", "tool-skill", "tool-agent-team", "tool-subagent-control",
  "tool-subagent", "tool-subagent-fork", "tool-jobs", "tool-web", "mcp-resources"];

function checkCommand(harness, child, spec, prompt) {
  const { permission, resume, cwd, effort, model } = spec;
  const write = permission === "workspace-write";
  const sandbox = write ? permission : "read-only";
  const explicit = model && model !== "default";
  const { args, options } = child;
  assert.equal(child.program, programs[harness]);
  assert.equal(options.shell, false);
  assert.equal(options.cwd, cwd);
  assert.deepEqual(options.env, { PATH: "/mock", CODEX_HOME: "/mock", WORKMUX_WORKER: "1",
    ...(harness === "dst" && { DSH_PERMISSION_MODE: sandbox }) });
  assert.ok(child.stdin.writableEnded);
  assert.equal(child.input, harness === "agy" ? JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" : prompt);
  if (harness === "codex") {
    assert.deepEqual(args, ["exec", "--ignore-user-config", "--web-search", "disabled", "-s", sandbox, "-C", cwd,
      ...(resume ? ["resume", resume] : []), "--json", ...(explicit ? ["-m", model] : []),
      ...(effort ? ["--effort", effort] : []), "-"]);
  } else if (harness === "agy") {
    const deny = [...(write ? [] : ["write_file(*)", "command(*)"]),
      "unsandboxed(*)", "read_url(*)", "execute_url(*)", "mcp(*)", ...(permission === "intent" ? ["read_file(*)"] : [])];
    const toolPermission = write ? "always-proceed" : "request-review";
    assert.deepEqual(args, ["--no-server", "--sandbox", "--mode", write ? "auto" : "plan",
      "--disable-slash-commands", "--settings", JSON.stringify({ toolPermission, permissions: { deny } }),
      "--input-format", "stream-json", "--output-format", "stream-json", ...(explicit ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []), ...(resume ? ["--conversation", resume] : [])]);
  } else {
    const path = args[3];
    assert.deepEqual(args, ["--profile", "headless", "--patch", path, "--permission-mode", sandbox,
      "--approval-policy", "never", "--json", ...(resume ? ["--session-id", resume] : []), "-"]);
    assert.equal(statSync(path).mode & 0o777, 0o400);
    const entries = JSON.parse(readFileSync(path, "utf8"));
    const patch = Object.fromEntries(entries.map(entry => [entry.id, entry]));
    assert.equal(entries.length, Object.keys(patch).length);
    assert.equal(patch.approval.config.policy, "never");
    assert.equal(patch.permission.config.defaultPreset, sandbox);
    assert.deepEqual(patch.permission.config.presets[sandbox], { sandbox, approval: "never" });
    for (const tool of disabled) assert.equal(patch[tool].disabled, true);
    for (const tool of ["tool-bash", "tool-pwsh"]) assert.equal(!!patch[tool]?.disabled, !write);
    for (const tool of ["tool-fs", "tool-fs-search"])
      assert.equal(!!patch[tool]?.disabled, permission === "intent");
    if (!write && permission !== "intent") assert.deepEqual(patch["tool-fs"].config,
      { write: false, edit: false, applyPatch: false, readImage: false });
    assert.deepEqual(patch["agent-default-model"]?.config, explicit ? { model } : undefined);
  }
}

for (const harness of ADAPTER_HARNESSES) {
  const adapter = getAdapter(harness);
  test(harness + " launches every permission with the same role prompt, sanitized environment and replayable receipt", async () => {
    for (const permission of permissions) for (const resume of [false, true]) {
      const session = sessionId(harness);
      const spec = { ...specFor(permission), model: "default" };
      if (resume) Object.assign(spec, { model: "custom-v3", effort: "high", resume: session });
      const { prompt, promptHash, skillDigest } = buildRolePrompt(spec);
      const child = fakeCli();
      const handle = adapter.launch(spec, { spawn: child.spawn, env: noisyEnv });
      const running = adapter.observe(handle);
      assert.equal(running.state, "running");
      assert.equal(running.ended, false);
      assert.equal(running.proof, null);
      for (const [name, value] of Object.entries({ harness, role: spec.role, permission, cwd: spec.cwd,
        model: spec.model, promptHash, skillDigest, pid: child.pid })) assert.equal(handle[name], value);
      assert.equal(handle.skillDigest, roleSkill(spec.role).digest);
      checkCommand(harness, child, spec, prompt);
      const rows = events(harness, spec, session);
      if (permission === "workspace-write") rows.splice(1, 0, ...tools(harness, session, true));
      child.finish(rows);
      const result = await handle.done;
      if (harness === "dst") assert.equal(existsSync(child.args[3]), false);
      assert.deepEqual(adapter.observe(handle), result);
      assert.equal(result.state, "completed", result.error);
      assert.ok(result.ended);
      assert.equal(result.error, null);
      assert.equal(result.exitCode, 0);
      assert.equal(result.answer, "已核对");
      assert.equal(result.session, session);
      assert.deepEqual(result.usage, expectedUsage);
      const lines = rows.map(row => JSON.stringify(row));
      assert.deepEqual(handle.transcript, { harness, pid: child.pid, cwd: spec.cwd, promptHash, skillDigest, exitCode: 0, lines });
      assert.equal(running.transcript.lines.length, 0);
      for (const value of [result, result.transcript, result.transcript.lines, result.usage]) assert.ok(Object.isFrozen(value));
      const proof = createHash("sha256").update(JSON.stringify([harness, spec.role, permission, spec.cwd, session,
        promptHash, skillDigest, result.answer, lines])).digest("hex");
      assert.equal(result.proof, proof);
      assert.deepEqual(adapter.verifyReceipt({ ...spec, promptHash, skillDigest }, structuredClone(result.transcript)),
        { harness, session, model: harness === "agy" ? "custom-v3" : spec.model, answer: "已核对", usage: expectedUsage, proof });
      assert.deepEqual(await adapter.stop(handle), result);
      assert.deepEqual(child.signals, []);
    }
  });
}

function tools(harness, id, write, content = "short") {
  if (harness === "codex") return [{ type: "item.completed", item: write
    ? { type: "file_change", changes: [] }
    : { type: "command_execution", command: "cat candidate", aggregated_output: content } }];
  if (harness === "agy") {
    const name = write ? "write_file" : "read_file";
    return [{ event: "step_update", step_update: { conversation_id: id, step_type: "tool",
      tool_name: name, tool_info: { name, output: content }, state: "DONE" } }];
  }
  return [
    { type: "tool_call", tool: write ? "edit" : "read", callId: "one", input: { file_path: "candidate" } },
    { type: "tool_result", callId: "one", status: "completed", truncated: content.length > 8192, result: content.slice(0, 8192) },
  ];
}

function replay(harness, permission) {
  const spec = specFor(permission);
  const { promptHash, skillDigest } = buildRolePrompt(spec);
  const session = sessionId(harness);
  const rows = events(harness, spec, session);
  const transcript = { harness, cwd: spec.cwd, pid: 321, promptHash, skillDigest, exitCode: 0,
    lines: rows.map(row => JSON.stringify(row)) };
  const { verifyReceipt } = getAdapter(harness);
  function verify(stream = rows, change = {}, expected = {}) {
    return verifyReceipt({ ...spec, promptHash, skillDigest, ...expected },
      { ...transcript, lines: stream.map(row => JSON.stringify(row)), ...change });
  }
  return { spec, session, rows, transcript, verify };
}

const candidate = "line number 1234567\n".repeat(1100);

function isolatedWorktree(root) {
  const cwd = join(realpathSync(root), "checkout");
  const git = args => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: root, env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe",
  });
  git(["init", "-q", "-b", "main"]);
  git(["worktree", "add", "-q", "--orphan", "-b", "exercise", cwd]);
  return cwd;
}

for (const harness of ADAPTER_HARNESSES) {
  const adapter = getAdapter(harness);
  test(harness + " rejects mismatched roles, unsafe options and invalid locations before spawn", () => {
    const spec = specFor("workspace-write");
    let spawns = 0;
    function reject(override) {
      assert.throws(() => adapter.launch({ ...spec, ...override }, { spawn() { spawns++; } }));
    }
    for (const permission of permissions) for (const role of ["coordinator", "reviewer", "developer", "unknown"])
      if (role !== roles[permission]) reject({ role, permission });
    for (const cwd of ["", "relative", null, "/bad\0dir"]) reject({ cwd });
    for (const key of ["model", "effort", "resume"]) for (const value of ["", "-m", "a b", "a\nb", 1]) reject({ [key]: value });
    if (harness === "codex") reject({ resume: "not-a-uuid" });
    assert.equal(spawns, 0);
  });

  test(harness + " reads a >16 KiB candidate, including a truncated DSH read projection", async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "adapter-review-"));
    const cwd = isolatedWorktree(root.path);
    writeFileSync(join(cwd, "candidate"), candidate, { mode: 0o400 });
    assert.ok(statSync(join(cwd, "candidate")).size > 16384);
    const session = sessionId(harness);
    const spec = { ...specFor("read-only"), cwd, body: "审核 candidate" };
    const rows = events(harness, spec, session);
    const read = tools(harness, session, false, readFileSync(join(cwd, "candidate"), "utf8"));
    if (harness === "dst") assert.equal(read[1].truncated, true);
    rows.splice(1, 0, ...read);
    const child = fakeCli();
    const handle = adapter.launch(spec, { spawn: child.spawn });
    const first = JSON.stringify(rows.shift());
    child.stdout.write(first + "\n");
    assert.equal(adapter.observe(handle).session, session);
    const data = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const split = data.indexOf("已") + 1;
    child.stdout.write(data.subarray(0, split));
    child.stdout.end(data.subarray(split));
    child.emit("close", 0);
    const result = await handle.done;
    assert.equal(result.state, "completed", result.error);
    assert.equal(result.answer, "已核对");
    assert.equal(adapter.verifyReceipt(handle, result.transcript).proof, result.proof);
    if (harness === "dst") {
      const complete = result.transcript.lines.with(2, JSON.stringify({ ...read[1], truncated: false, result: candidate }));
      assert.equal(adapter.verifyReceipt(handle, { ...result.transcript, lines: complete }).answer, result.answer);
    }
  });

  test(harness + " rejects tool escalation for intent, read-only and proposal, allowing read-only inspection", () => {
    for (const permission of ["intent", "read-only", "proposal"]) {
      const { session, rows, verify } = replay(harness, permission);
      const withTool = calls => [rows[0], ...calls, ...rows.slice(1)];
      const read = withTool(tools(harness, session, false));
      if (permission === "intent") assert.throws(() => verify(read), /tool/i);
      else assert.equal(verify(read).answer, "已核对");
      assert.throws(() => verify(withTool(tools(harness, session, true))), /tool/i);
      if (harness === "agy") {
        const [step] = tools(harness, session, false);
        step.step_update.tool_info.name = "command";
        assert.throws(() => verify(withTool([step])), /tool/i);
        step.step_update.tool_name = "command";
        assert.throws(() => verify(withTool([step])), /tool/i);
      }
      if (harness === "dst") for (const tool of ["write", "edit", "apply_patch", "bash", "pwsh"])
        assert.throws(() => verify(withTool([{ type: "tool_call", tool }])), /tool/i);
    }
  });

  test(harness + " requires an unambiguous session, complete answer, matching hashes and successful exit", () => {
    const { session, spec, rows, transcript, verify } = replay(harness, "read-only");
    const { lines } = transcript;
    const other = sessionId(harness);
    const proof = verify().proof;
    const digest = "0".repeat(64);
    for (const change of [{ exitCode: 1 }, { exitCode: null }, { pid: -1 }, { pid: 1.5 }, { pid: null },
      { harness: "other" }, { cwd: "/other" }, { promptHash: digest }, { skillDigest: digest },
      { lines: [] }, { lines: [...lines, "not JSON"] }, { lines: ["{}", ...lines] },
      { lines: [lines[0].replace("{", '{"duplicate":1,"duplicate":2,'), ...lines.slice(1)] }])
      assert.throws(() => verify(rows, change));
    assert.throws(() => verify(rows, {}, { pid: 1234 }), /pid/i);
    assert.throws(() => verify(rows, {}, { harness: "other" }), /harness/i);
    assert.throws(() => verify(rows, { skillDigest: digest }, { skillDigest: digest }), /skill/i);
    assert.throws(() => verify(rows, {}, { permission: "workspace-write" }));
    assert.throws(() => verify(rows, {}, { resume: other }), /session/i);
    assert.throws(() => verify(rows.slice(1)));
    assert.throws(() => verify(rows.slice(0, -1)));
    assert.throws(() => verify([...rows, rows.at(-1)]));
    assert.throws(() => verify([rows[0], ...events(harness, spec, other)]));
    assert.throws(() => verify(events(harness, spec, session, "   ")));
    const changed = events(harness, spec, session, "different");
    assert.notEqual(verify(changed).proof, proof);
    assert.throws(() => verify(changed, {}, { proof }), /proof/i);
    const bad = structuredClone(rows);
    if (harness === "codex") {
      bad.at(-1).usage.cached_input_tokens = 26;
      assert.throws(() => verify(rows.with(1, { type: "turn.started", thread_id: other })), /session/i);
    } else if (harness === "agy") {
      bad.at(-1).result.status = "ERROR";
      assert.throws(() => verify(rows, {}, { model: "another" }), /model/i);
      assert.throws(() => verify(rows.with(1, { event: "step_update", step_update: { conversation_id: other } })), /session/i);
    } else {
      bad.at(-1).reason.kind = "failed";
      assert.throws(() => verify(rows.with(0, { ...rows[0], cwd: "/another" })), /cwd/i);
    }
    if (harness !== "codex") assert.throws(() => verify(rows.with(-1, events(harness, spec, other).at(-1))), /session/i);
    assert.throws(() => verify(bad));
  });

  test(harness + " reports exit failures without rejection, stops once and cleans up on all paths", async () => {
    for (const action of ["exit", "malformed", "graceful", "forced", "abort", "timeout"]) {
      const child = fakeCli();
      const controller = new AbortController();
      const spec = { ...specFor("proposal"), signal: controller.signal, timeoutMs: action === "timeout" ? 5 : 2000 };
      const handle = adapter.launch(spec, { spawn: child.spawn });
      const rows = events(harness, spec, sessionId(harness));
      if (action === "exit") child.finish(rows, 5);
      if (action === "malformed") child.finish([null]);
      if (action === "abort") controller.abort();
      if (action === "forced" || action === "graceful") {
        child.ignoreTerm = action === "forced";
        const first = adapter.stop(handle, { graceMs: 5 });
        assert.deepEqual(await adapter.stop(handle), await first);
      }
      const result = await handle.done;
      const stopped = ["abort", "forced", "graceful"].includes(action);
      assert.equal(result.ended, true);
      assert.equal(result.proof, null);
      assert.equal(result.state, stopped ? "stopped" : "failed");
      assert.equal(!!result.error, !stopped);
      if (action === "exit") {
        assert.equal(result.exitCode, 5);
        assert.deepEqual(result.transcript.lines, rows.slice(0, -1).map(row => JSON.stringify(row)));
      }
      assert.deepEqual(await adapter.stop(handle), result);
      if (stopped) assert.deepEqual(child.signals, child.ignoreTerm ? ["SIGTERM", "SIGKILL"] : ["SIGTERM"]);
      if (harness === "dst") assert.equal(existsSync(child.args[3]), false);
    }
  });
}

test("capture and replay enforce line, byte and count limits and reject invalid UTF-8", async () => {
  const { spec, rows, transcript, verify } = replay("dst", "read-only");
  const adapter = getAdapter("dst");
  const first = transcript.lines[0];
  const last = transcript.lines.at(-1);
  const small = JSON.stringify({ type: "text", text: "" });
  const full = JSON.stringify({ type: "text", text: "x".repeat(1024 * 1024 - small.length) });
  assert.equal(verify(rows, { lines: [first, full, last] }).usage, null);
  assert.equal(verify(rows, { lines: [first, ...Array(8190).fill(small), last] }).answer, "已核对");
  for (const lines of [[first, full + " ", last], [first, ...Array(8).fill(full), last],
    [first, ...Array(8191).fill(small), last]]) {
    assert.throws(() => verify(rows, { lines }), /limit|count/i);
    const child = fakeCli();
    const handle = adapter.launch(spec, { spawn: child.spawn });
    for (const line of lines) child.stdout.write(line + "\n");
    const result = await handle.done;
    assert.equal(result.state, "failed");
    assert.equal(result.proof, null);
    assert.match(result.error, /limit/i);
    assert.ok(result.transcript.lines.length <= 8192);
    assert.ok(Buffer.byteLength(result.transcript.lines.join("\n")) <= 8 * 1024 * 1024);
  }
  const child = fakeCli();
  const handle = adapter.launch(spec, { spawn: child.spawn });
  child.stdout.write(first + "\n");
  child.stdout.write(Buffer.from([0xff]));
  assert.equal((await handle.done).state, "failed");
});

test("stop and abort discard partial UTF-8 and unfinished first lines on a clean exit", async () => {
  const adapter = getAdapter("agy");
  for (const action of ["stop", "abort"]) {
    const child = fakeCli();
    const controller = new AbortController();
    const handle = adapter.launch({ ...specFor("read-only"), signal: controller.signal }, { spawn: child.spawn });
    child.stdout.write(action === "stop" ? Buffer.from("已").subarray(0, 1) : '{"event":');
    if (action === "stop") adapter.stop(handle);
    else controller.abort();
    child.emit("close", 0);
    const result = await handle.done;
    assert.equal(result.state, "stopped");
    assert.equal(result.error, null);
    assert.equal(result.proof, null);
    assert.equal(result.transcript.incomplete, true);
    assert.deepEqual(result.transcript.lines, []);
  }
});

test("stop tolerates launch failure and never certifies a partial capture after a clean process exit", async () => {
  const adapter = getAdapter("dst");
  const { spec, transcript } = replay("dst", "read-only");
  const failed = adapter.launch(spec, { spawn() { throw new Error("launch failure"); } });
  assert.equal((await adapter.stop(failed)).state, "failed");
  for (const reason of ["stop", "overflow"]) {
    const child = fakeCli();
    const handle = adapter.launch(spec, { spawn: child.spawn });
    child.stdout.write(transcript.lines.join("\n") + "\n");
    if (reason === "stop") adapter.stop(handle);
    else child.stdout.write(Buffer.alloc(1024 * 1024 + 1));
    child.emit("close", 0);
    const result = await handle.done;
    assert.equal(result.state, reason === "stop" ? "stopped" : "failed");
    assert.equal(result.proof, null);
    assert.throws(() => adapter.verifyReceipt(handle, result.transcript));
  }
});

test("Codex read-only accepts configuration warnings but rejects errors and file changes", () => {
  const { rows, verify } = replay("codex", "read-only");
  const warning = { id: "item_0", type: "error", severity: "warning",
    message: "Codex is ignoring 2 unrecognized configuration settings..." };
  const withItem = item => rows.toSpliced(2, 0, { type: "item.completed", item });
  assert.equal(verify(withItem(warning)).answer, "已核对");
  for (const severity of [undefined, "error", "fatal"])
    assert.throws(() => verify(withItem({ ...warning, severity })), /error/i);
  assert.throws(() => verify(withItem({ type: "file_change", severity: "warning" })), /tool/i);
});

test("Codex permits wrapped exec in read-only and proposal while intent remains tool-free", () => {
  const wrapper = { id: "outer", type: "tool_call", tool: "exec" };
  const command = { id: "inner", type: "command_execution", command: "cat candidate" };
  const calls = [
    { type: "item.started", item: wrapper },
    { type: "item.started", item: command },
    { type: "item.completed", item: command },
    { type: "item.completed", item: wrapper },
  ];
  for (const permission of ["read-only", "proposal", "intent"]) {
    const { rows, verify } = replay("codex", permission);
    const check = items => verify(rows.toSpliced(2, 0, ...items));
    if (permission === "intent") {
      assert.throws(() => check([calls[0]]), /tool/i);
      assert.throws(() => check(calls), /tool/i);
    } else assert.equal(check(calls).answer, "已核对");
    for (const item of [{ type: "tool_call" }, { type: "tool_call", tool: "apply_patch" },
      { type: "file_change" }, { type: "mcp_tool_call" }, { type: "web_search" }])
      assert.throws(() => check([{ type: "item.completed", item }]), /tool/i);
  }
});

test("agy counts cache hits separately and excludes them from step and result totals", () => {
  const { rows, session, verify } = replay("agy", "read-only");
  const [init, user, final] = rows;
  const first = { input_tokens: 17461, output_tokens: 219, thinking_tokens: 152, cache_read_tokens: 0, total_tokens: 17680 };
  const second = { input_tokens: 2726, output_tokens: 181, thinking_tokens: 178, cache_read_tokens: 14986, total_tokens: 2907 };
  const total = { input_tokens: 20187, output_tokens: 400, thinking_tokens: 330, cache_read_tokens: 14986, total_tokens: 20587 };
  const step = (step_index, usage) => ({ event: "step_update", step_update: { conversation_id: session,
    state: "DONE", step_type: "agent_response", step_index, usage } });
  const measure = (last, usage) => verify([init, user, step(1, first), step(2, last),
    { event: "result", result: { ...final.result, usage } }]).usage;
  const expected = { input: 35173, cached: 14986, uncached: 20187, output: 400 };
  assert.deepEqual(measure(second), expected);
  assert.deepEqual(measure(second, total), expected);
  assert.throws(() => measure({ ...second, total_tokens: 17893 }, total), /token/i);
  assert.throws(() => measure(second, { ...total, total_tokens: 35573 }), /token/i);
  assert.throws(() => measure(second, { ...total, input_tokens: -1, total_tokens: 399 }), /token/i);
});

test("agy stream-json takes its prompt from stdin and counts agent_response usage once", async () => {
  const child = fakeCli();
  const spec = specFor("workspace-write");
  const handle = getAdapter("agy").launch(spec, { spawn: child.spawn, env: noisyEnv });
  const conversation_id = sessionId("agy");
  const usage = { input_tokens: 17188, output_tokens: 32, thinking_tokens: 30, cache_read_tokens: 0, total_tokens: 17220 };
  const response = { conversation_id, step_index: 1, step_type: "agent_response" };
  child.finish([
    { event: "init", conversation_id, init: { cwd: spec.cwd, tools: [] } },
    { event: "step_update", step_update: { conversation_id, step_index: 0, state: "DONE", step_type: "user_input" } },
    { event: "step_update", step_update: { ...response, state: "ACTIVE", text_delta: "OK" } },
    { event: "step_update", step_update: { ...response, state: "DONE", text_delta: "\n", duration_seconds: 2.58, usage } },
    { event: "result", result: { conversation_id, status: "SUCCESS", response: "OK\n", duration_seconds: 2.65, num_turns: 1, usage } },
  ]);
  const result = await handle.done;
  checkCommand("agy", child, spec, buildRolePrompt(spec).prompt);
  assert.equal(result.answer, "OK\n");
  assert.deepEqual(result.usage, { input: 17188, cached: 0, uncached: 17188, output: 32 });
});

test("DSH separates cache reads and writes and validates per-step and final totals", () => {
  const { rows, verify } = replay("dst", "read-only");
  const raw = { inputTokens: 389, outputTokens: 27, cacheReadTokens: 24960, cacheWriteTokens: 0, totalTokens: 25376 };
  for (const index of [2, 3]) {
    const measure = usage => verify(rows.with(index, { ...rows[index], usage })).usage;
    assert.deepEqual(measure(raw), { input: 25349, cached: 24960, uncached: 389, output: 27 });
    assert.deepEqual(measure({ ...raw, cacheWriteTokens: 4, totalTokens: 25380 }),
      { input: 25353, cached: 24960, uncached: 393, output: 27 });
    assert.deepEqual(measure({ inputTokens: 1, outputTokens: 2 }), { input: 1, cached: 0, uncached: 1, output: 2 });
    for (const change of [{ totalTokens: 25375 }, { totalTokens: "25376" }, { inputTokens: -1, cacheWriteTokens: 390 },
      { inputTokens: 390, cacheWriteTokens: -1 }, { inputTokens: 388.5, cacheWriteTokens: 0.5 },
      { cacheReadTokens: -1 }, { outputTokens: -1 }, { inputTokens: Number.MAX_SAFE_INTEGER, totalTokens: undefined }])
      assert.throws(() => measure({ ...raw, ...change }), /token/i);
  }
});

for (const harness of ["agy", "dst"]) {
  test(harness + " accepts the real cwd of a directory alias only in CLI events", () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "adapter-cwd-"));
    const target = join(realpathSync(root.path), "target");
    const alias = join(root.path, "alias");
    mkdirSync(target);
    symlinkSync(target, alias, "dir");
    const { verify, session } = replay(harness, "read-only");
    const check = (cwd, reported, recorded = cwd) =>
      verify(events(harness, { cwd: reported }, session), { cwd: recorded }, { cwd });
    assert.equal(check(alias, target).session, session);
    assert.throws(() => check(alias, target, target), /cwd/i);
    assert.throws(() => check(alias, realpathSync(root.path)), /cwd/i);
    assert.throws(() => check(join(alias, "missing"), join(target, "missing")), /cwd/i);
  });
}

test("DSH correlates named calls and results without relying on result text, and adds per-step usage only once", () => {
  const { rows, verify, session } = replay("dst", "read-only");
  const [call, result] = tools("dst", session, false, candidate);
  const stream = [rows[0], call, result, rows[2], { ...rows[2], step: 2 }, rows[3]];
  assert.deepEqual(verify(stream).usage, { input: 50, cached: 14, uncached: 36, output: 18 });
  assert.deepEqual(verify(stream.with(-1, { ...rows[3], usage: expectedUsage })).usage, expectedUsage);
  assert.throws(() => verify(stream.with(2, { ...result, callId: "other" })), /tool/i);
  assert.throws(() => verify(stream.toSpliced(2, 1)), /tool/i);
  assert.throws(() => verify(stream.toSpliced(1, 1)), /tool/i);
});

test("agy rejects malformed nested events and fields hidden by nested objects", () => {
  const { rows, verify, spec, session } = replay("agy", "read-only");
  const step = fields => verify(rows.with(1, { event: "step_update", ...fields }));
  for (const step_update of [false, 0, "", null, []]) assert.throws(() => step({ step_update }), /agy/i);
  for (const step_update of [false, [], {}])
    assert.throws(() => step({ step_update, tool_name: "command" }), /agy/i);
  for (const key of ["step_type", "tool_info", "tool", "subagent_info", "status", "response"])
    assert.throws(() => step({ step_update: {}, [key]: null }), /agy/i);
  for (const init of [false, {}])
    assert.throws(() => verify(rows.with(0, { ...rows[0], init, cwd: "/other" })), /agy/i);
  assert.equal(verify([{ event: "init", conversation_id: session, cwd: spec.cwd },
    { event: "step_update", tool_name: "read_file" }, { event: "result", ...rows[2].result }]).session, session);
});

test("agy cannot claim the DSH tool_result truncation exception", () => {
  const { rows, verify } = replay("agy", "read-only");
  assert.throws(() => verify(rows.with(1, { ...rows[1], type: "tool_result", truncated: true })), /truncated/i);
});

test("agy checks nested and outer fields and uses completed step counters when result usage is absent", () => {
  const { verify, rows } = replay("agy", "read-only");
  assert.throws(() => verify(rows.with(0, { ...rows[0], model: "conflict" })), /model/i);
  assert.throws(() => verify(rows.with(1, { event: "step_update", step_update: { tool: "command" } })), /tool/i);
  const [init, step, final] = rows;
  const { usage, ...result } = final.result;
  assert.equal(verify([init, { event: "result", result }]).usage, null);
  assert.deepEqual(verify([init, { event: "step_update", step_update: { ...step.step_update, usage } },
    { event: "result", result }]).usage, expectedUsage);
});

test("an adapter error with a pid but no child close cannot confirm exit", async () => {
  const child = fakeCli();
  child.stdout = null;
  const adapter = getAdapter("codex");
  const handle = adapter.launch(specFor("workspace-write"), { spawn: child.spawn });
  const result = await handle.done;
  assert.equal(result.state, "failed");
  assert.equal(result.ended, false);
});

test("DSH patches are removed on synchronous and asynchronous spawn errors, pre-abort never starts a CLI", async () => {
  const adapter = getAdapter("dst");
  const spec = specFor("workspace-write");
  for (const sync of [true, false]) {
    const child = fakeCli();
    child.pid = undefined;
    const error = Object.assign(new Error("private diagnostic"), { code: "ENOENT" });
    const handle = adapter.launch(spec, { spawn(...args) {
      child.spawn(...args);
      if (sync) throw error;
      queueMicrotask(() => child.emit("error", error));
      return child;
    } });
    const result = await handle.done;
    assert.equal(result.state, "failed");
    assert.equal(result.error, "ENOENT");
    assert.equal(result.proof, null);
    assert.equal(existsSync(child.args[3]), false);
  }
  const unused = fakeCli();
  const stopped = adapter.launch({ ...spec, signal: AbortSignal.abort() }, { spawn: unused.spawn });
  assert.equal((await stopped.done).state, "stopped");
  assert.equal(unused.program, undefined);
});

for (const harness of ADAPTER_HARNESSES) for (const permission of ["read-only", "workspace-write"]) {
  test("real login " + harness + " " + permission, { skip: process.env.R8_REAL_CLI !== "1" }, async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "workflow-real-"));
    const cwd = isolatedWorktree(root.path);
    const read = permission === "read-only";
    const marker = randomUUID();
    const files = read ? { "candidate.txt": candidate + marker + "\n" } : { "left.txt": "left\n", "right.txt": "right\n" };
    for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
    const spec = { role: roles[permission], permission, cwd, templatePrompt: "只处理本临时工作树内的指定文件，禁止 Git 操作。",
      body: read ? "只读核查 candidate.txt，返回 pass 或 changes 和文件最后一行的完整标识。" :
        "将 left.txt 和 right.txt 分别改为单行 LEFT 和 RIGHT，各保留一个末尾换行。不得修改其他文件。完成后简短汇报。" };
    const adapter = getAdapter(harness);
    const handle = adapter.launch(spec);
    const result = await handle.done;
    assert.equal(result.state, "completed", result.error);
    assert.equal(result.proof, adapter.verifyReceipt(handle, result.transcript).proof);
    if (read) assert.ok(result.answer.includes(marker), "Missing candidate tail marker.");
    assert.deepEqual(readdirSync(cwd).sort(), [".git", ...Object.keys(files)]);
    for (const [name, content] of Object.entries(files))
      assert.ok(readFileSync(join(cwd, name), "utf8") === (read ? content : content.toUpperCase()), name);
  });
}
