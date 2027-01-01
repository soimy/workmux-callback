import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync,
  symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const cli = join(import.meta.dirname, "../bin/workmux-callback.mjs");
const terminal = ["--import", 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})'];
const read = file => readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const files = ["src/client.mjs", "src/server.mjs"];
const checks = { tests: ["test/timeout.test.mjs"], artifacts: files, e2e: ["test/e2e.test.mjs"] };
const cap = { developer: 1, reviewer: 1, windows: 1, trees: 1 };
const brief = "同步修改 src/client.mjs 的 request(timeoutMs) 和 src/server.mjs 的 timeout({ timeoutMs })。" +
  "两端仅在 timeoutMs 为 undefined 时默认 5000 毫秒，保留 0、null 和原接口。";
const bounded = brief + "两端各自把大于 60000 的数值限制为 60000。";
const first = { id: "step1", needs: [], brief };
const serial = [first, { id: "step2", needs: ["step1"], brief: bounded + "两端还要把负数限制为 0。" }];
const direct = { ...first, brief: bounded };
const imports = 'import assert from "node:assert/strict";\n' +
  'import { request } from "../src/client.mjs";\nimport { timeout } from "../src/server.mjs";\n';
const core = ["codex/codex/codex", "agy/agy/agy", "dst/dst/dst", "agy/dst/agy", "dst/agy/dst",
  "codex/agy/dst", "dst/codex/agy"];
const backends = ["codex", "agy", "dst"];
const offline = new Map();

// Executed as separate local CLIs. Only argument parsing and wire events depend on the program.
function mockCLI() {
  const assert = require("node:assert/strict");
  const { execFileSync } = require("node:child_process");
  const { randomUUID } = require("node:crypto");
  const { readFileSync, writeFileSync } = require("node:fs");
  const { basename, join } = require("node:path");
  const program = basename(process.argv[1]);
  const args = process.argv.slice(2);
  const cwd = process.cwd();
  const read = file => readFileSync(file, "utf8");
  const option = name => args.includes(name) && args[args.indexOf(name) + 1];
  if (program === "workmux") {
    const name = option("--name"), path = join(cwd, ".worktrees", name);
    execFileSync("git", ["worktree", "add", "-qb", name, path, option("--base")]);
    console.log(JSON.stringify({ branch: name, worktree_path: path, post_create_hooks_run: 0 }));
    return;
  }
  if (args.includes("--version")) return console.log("1.0");
  if (args.includes("--help")) return console.log("--json --sandbox --cd --model --skip-git-repo-check " +
    "--ignore-user-config --web-search\nresume\n" +
    "--mode --input-format --output-format --conversation --settings --permission-mode --approval-policy --session-id --patch");
  if (program === "codex") {
    assert.ok(args.includes("--ignore-user-config"));
    assert.equal(option("--web-search"), "disabled");
  }
  const input = read(0);
  const prompt = program === "agy" ? JSON.parse(input).message.content : input;
  const resume = option("resume") || option("--conversation") || option("--session-id");
  const session = resume || (program === "dsh" ? "session-" : "") + randomUUID();
  const write = option("-s") === "workspace-write" || option("--permission-mode") === "workspace-write" ||
    option("--mode") === "auto";
  assert.equal(write, prompt.includes("角色：开发 Worker"));
  let report;
  if (resume) {
    assert.match(prompt, /角色：协调员/);
    const { goal, allowedFiles, maxSteps } = JSON.parse(prompt.split("\n\n").at(-2));
    const steps = JSON.parse(goal).map(step => ({ ...step, files: allowedFiles,
      developer: "writer", reviewer: "peer", validator: "node" }));
    assert.equal(steps.length, maxSteps);
    report = { steps };
  } else if (write) {
    const paths = ["src/client.mjs", "src/server.mjs"];
    for (const path of [...paths, "test/timeout.test.mjs"]) assert.ok(prompt.includes(path));
    const repair = prompt.includes("待修复的审核反馈");
    if (repair) {
      assert.ok(prompt.includes("60001"));
      for (const path of paths) assert.match(read(path), /5000/);
    }
    const limit = repair || prompt.includes("60000");
    const ms = (prompt.includes("负数") ? "timeoutMs < 0 ? 0 : " : "") +
      (limit ? "timeoutMs > 60000 ? 60000 : timeoutMs" : "timeoutMs");
    writeFileSync(paths[0], "export function request(timeoutMs = 5000) { return { timeoutMs: " + ms + " }; }\n");
    writeFileSync(paths[1], "export function timeout({ timeoutMs = 5000 }) { return " + ms + "; }\n");
    if (process.env.M4_HOLD === basename(cwd)) {
      process.on("SIGTERM", () => {
        writeFileSync(join(process.env.HOME, "stopped"), "SIGTERM");
        process.exit(0);
      });
      writeFileSync(join(process.env.HOME, "ready"), String(process.pid));
      setTimeout(() => process.exit(1), 30000);
      return;
    }
    execFileSync(process.execPath, ["--test", "test/timeout.test.mjs"]);
    report = { result: "已同步修改两端", tests: "专项测试通过", passed: true };
  } else {
    assert.match(prompt, /角色：独立审核 Worker/);
    assert.doesNotMatch(prompt, /严禁调用 shell|禁止修改、shell/);
    assert.match(prompt, /无内置文件读取工具时仅可用只读查看命令/);
    assert.match(prompt, /无论 pass 还是 changes，passed 都必须填 true/);
    const { pin, files, localTest } = JSON.parse(read("candidate.json"));
    assert.equal(localTest.passed, 1);
    assert.equal(files.length, 2);
    const pass = files.every(file => read(join("after", file.path)).includes("60000"));
    report = { result: pass ? "两端达标" : "两端对 60001 均原样返回，应各自限制为 60000",
      tests: "已核对专项测试", passed: true, verdict: pass ? "pass" : "changes", candidate: pin.candidate };
  }
  const text = JSON.stringify(report);
  const emit = row => console.log(JSON.stringify(row));
  if (program === "codex") {
    emit({ type: "thread.started", thread_id: session });
    emit({ type: "item.completed", item: { type: "agent_message", text } });
    emit({ type: "turn.completed", usage: { input_tokens: 15, cached_input_tokens: 5, output_tokens: 3 } });
  } else if (program === "agy") {
    emit({ event: "init", conversation_id: session, cwd });
    emit({ event: "result", conversation_id: session, status: "SUCCESS", response: text,
      usage: { input_tokens: 10, cache_read_tokens: 5, output_tokens: 3 } });
  } else {
    emit({ type: "session", sessionId: session, cwd });
    emit({ type: "final", sessionId: session, text, reason: { kind: "completed" },
      usage: { inputTokens: 10, cacheReadTokens: 5, outputTokens: 3 } });
  }
}

function repository(repo, home) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  mkdirSync(join(repo, "test"), { recursive: true });
  mkdirSync(join(repo, "src"));
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
  writeFileSync(join(repo, ".workmux.yaml"), "base_branch: main\nworktree_dir: .worktrees\n");
  writeFileSync(join(repo, files[0]), "export function request(timeoutMs) { return { timeoutMs }; }\n");
  writeFileSync(join(repo, files[1]), "export function timeout({ timeoutMs }) { return timeoutMs; }\n");
  writeFileSync(join(repo, checks.tests[0]), imports +
    "assert.deepEqual(request(), { timeoutMs: 5000 });\nassert.equal(timeout({}), 5000);\n" +
    "for (const ms of [0, null, 125]) {\n  assert.deepEqual(request(ms), { timeoutMs: ms });\n" +
    "  assert.equal(timeout({ timeoutMs: ms }), ms);\n}\n");
  writeFileSync(join(repo, checks.e2e[0]), imports +
    "assert.equal(timeout(request()), 5000);\nfor (const ms of [0, null, 125]) assert.equal(timeout(request(ms)), ms);\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const remote = join(home, "remote.git");
  git("init", "--bare", "-q", remote);
  git("remote", "add", "origin", remote);
  return { git, base: git("rev-parse", "HEAD") };
}

function configure(combo, plan, steps, trees) {
  const [lead, writer, peer] = combo.split("/");
  const common = { model: "default", concurrency: 1 };
  return {
    agents: {
      lead: { ...common, harness: lead, role: "coordinator", permission: "intent",
        prompt: "goal 是每步的目标数组。按顺序保留其 id、needs、brief，不跨步骤添加需求。每步 files 为完整 allowedFiles，" +
          "developer 用 writer，reviewer 用 peer，validator 用 node。只输出含 steps 的 JSON，不调用工具。" },
      writer: { ...common, harness: writer, role: "developer", permission: "workspace-write",
        prompt: "请实际修改两个指定文件，客户端和服务端各自独立实现要求。首次只实现 brief，退回后在原树两端同步修复反例。" +
          "每次都运行 node --test test/timeout.test.mjs。tests 用简短文字写实际结果，不操作 Git。" },
      peer: { ...common, harness: peer, role: "reviewer", permission: "read-only",
        prompt: "读取当前审核目录内的 SUMMARY.md 和 candidate.json，核对任务、两端代码和 localTest。" +
          "优先使用内置只读文件读取工具，无内置文件读取工具时仅可用只读查看命令读取本目录文件。严禁修改文件、执行候选代码、运行测试、联网或调用 MCP。" +
          "两端必须分别满足默认值、保留 0 和 null，并把大于 60000 的数值限制为 60000。逐端推演 60001，任一不符返回 changes，" +
          "result 写明 60001 反例和两端预期。全部满足才 pass。无论 pass 还是 changes，passed 都必须填 true，哈希只写在 candidate 字段。" },
    },
    workflow: { name: plan, coordinator: "lead", allowedFiles: files, maxSteps: steps.length },
    validators: { node: checks }, resources: { ...cap, trees },
    policy: { minutes: 15, repairs: 1, supplements: 0, calls: 2 },
  };
}

function local(args, env = process.env) {
  const result = spawnSync(process.execPath, [...terminal, cli, ...args], { env, encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, args.slice(0, 2).join(" ") + " failed");
  if (result.stdout.trim()) return JSON.parse(result.stdout);
}

async function project(home, combo = "agy/dst/agy", { real = false, steps = [direct], trees = 1 } = {}) {
  const loginHome = homedir();
  const path = process.env.PATH.split(delimiter);
  const repo = join(home, "repo"), bin = join(home, "bin");
  for (const key of Object.keys(process.env)) {
    if (/^(CODEX_|GIT_|REX_|WORKMUX_|XDG_|DSH_HOME$|NODE_TEST_CONTEXT$|M4_HOLD$)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: home, TMPDIR: home, PATH: bin + ":/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" });
  // Policy and binding modules capture HOME at import time.
  const { getAdapter } = await import("../src/adapters/index.mjs");
  const { runWorkflow } = await import("../src/workflow-host.mjs");
  const { workflowStore } = await import("../src/workflow-store.mjs");
  const { resource } = await import("../src/workflow-resources.mjs");
  const { digest, loadPolicy } = await import("../src/local-policy.mjs");
  const roles = combo.split("/");
  const [lead] = roles;
  mkdirSync(bin, { mode: 0o700 });
  for (const name of new Set(["node", "git", "workmux", ...roles.map(h => getAdapter(h).program), ...(real ? ["rex"] : [])])) {
    if (!real && !["node", "git"].includes(name)) {
      writeFileSync(join(bin, name), "#!" + process.execPath + "\n(" + mockCLI.toString() + ")();\n", { mode: 0o700 });
    } else {
      const executable = name === "node" ? process.execPath : path.map(dir => join(dir, name)).find(existsSync);
      assert.ok(executable, "Missing executable: " + name);
      symlinkSync(realpathSync(executable), join(bin, name));
    }
  }
  if (!roles.includes("codex")) assert.equal(spawnSync("codex", ["--version"]).error?.code, "ENOENT");
  else assert.ok(existsSync(join(bin, "codex")));
  const { git, base } = repository(repo, home);
  process.chdir(repo);
  let thread = (lead === "dst" ? "session-" : "") + randomUUID();
  let login, setupUsage;
  if (real) {
    const initialTests = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { encoding: "utf8" });
    assert.equal(initialTests.status, 1);
    assert.match(initialTests.stdout, /^# fail 2$/m);
    login = { env: { ...process.env, HOME: loginHome } };
    const init = await getAdapter(lead).launch({ role: "coordinator", permission: "intent", cwd: repo,
      timeoutMs: 120000, body: '只初始化本次会话。不调用任何工具，仅返回纯 JSON {"ready":true}。' }, login).done;
    assert.equal(init.state, "completed", init.error);
    thread = init.session;
    assert.ok(init.usage);
    setupUsage = { calls: 1, uncached: init.usage.uncached, output: init.usage.output };
  }
  local(["bind", "--agent", lead, "--thread", thread]);
  function authorize(plan, tasks) {
    const file = join(home, plan + ".json");
    writeFileSync(file, JSON.stringify(configure(combo, plan, tasks, trees)), { mode: 0o600 });
    assert.equal(local(["workflow", "authorize", plan, file]).authorized, true);
    return { plan, goal: JSON.stringify(tasks) };
  }
  const target = authorize("timeout", steps);
  const grant = loadPolicy(".workflow-" + target.plan);
  const evidence = join(home, ".workmux-callback", "workflow-evidence", digest([repo, target.plan, grant.binding, grant.id]));
  const round = attempt => json(join(evidence, attempt + ".json"));
  const tree = id => join(repo, ".worktrees", "wm-" + id);
  const show = () => local(["workflow", "show", target.plan], lead === "codex" ?
    { ...process.env, CODEX_THREAD_ID: thread } : process.env);
  const packets = new Map();
  const workers = { live: 0, peak: 0, launches: 0 };
  function observeLaunch(program, args, options) {
    assert.equal(options.shell, false);
    if (options.cwd === repo) {
      workers.coordinator = spawn(program, args, options);
      return workers.coordinator;
    }
    const file = join(options.cwd, "candidate.json");
    const packet = existsSync(file) && json(file);
    if (packet) packets.set(packet.pin.attempt, packet);
    const child = spawn(program, args, options);
    workers.launches++;
    workers.peak = Math.max(workers.peak, ++workers.live);
    child.once("close", () => workers.live--);
    child.once("spawn", () => {
      try {
        workers.observe?.(packet, options.cwd);
      } catch (error) {
        workers.error = error;
      }
    });
    return child;
  }
  async function run(extra) {
    const result = await runWorkflow({ ...target, repo, pollMs: 1, allowCommit: true, allowPush: true,
      probeOptions: login, launchOptions: { ...login, spawn: observeLaunch }, ...extra });
    if (workers.error) throw workers.error;
    return result;
  }
  return { ...target, home, base, git, run, tree, show, authorize, combo, steps, thread, setupUsage, workers,
    workflowStore, resource, getAdapter, grant, evidence, round, packets };
}

function delivery(p, result, id) {
  const sha = result.commits[id], branch = "wm-" + id;
  assert.equal(p.git("rev-parse", branch), sha);
  assert.equal(p.git("show", "-s", "--format=%P", sha), p.base);
  assert.deepEqual(p.git("diff", "--name-only", p.base, sha).split("\n"), files);
  assert.equal(p.git("ls-remote", "--refs", "origin", "refs/heads/" + branch), sha + "\trefs/heads/" + branch);
}

function assertCheck(db, attempt, kind, count) {
  const row = db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind=?").get(attempt, kind);
  const { exit, tests, passed, skipped } = JSON.parse(row.receipt);
  assert.deepEqual([exit, tests, passed, skipped], [0, count, count, 0]);
}

function verifyMatrix(p, result) {
  const { steps, usage } = result;
  const [lead, writer, peer] = p.combo.split("/");
  let diagnostic;
  if (result.status !== "completed") {
    const rounds = readdirSync(p.evidence).filter(file => file.endsWith(".json")).map(file => {
      const { task: { role, agent }, progress: { failure, report } } = json(join(p.evidence, file));
      return { role, agent, failure, verdict: report?.verdict, passed: report?.passed };
    });
    diagnostic = JSON.stringify({ reason: result.reason, rounds });
  }
  assert.equal(result.status, "completed", diagnostic);
  assert.equal(result.wakes, 0);
  assert.equal(usage.coordinator.calls, 1);
  assert.equal(usage.worker.calls, 2 * (p.steps.length + 1));
  assert.equal(usage.incomplete, 0);
  assert.equal(usage.missingTurns, 0);
  assert.equal(usage.unmatched.calls, 0);
  assert.equal(usage.progress, 0);
  for (const type of ["late", "expired", "unknown"]) assert.equal(usage.callbacks[type].calls, 0);
  assert.deepEqual(usage.validWakes, []);
  assert.equal(new Set(usage.workerTurns).size, usage.worker.calls);
  assert.equal(p.git("rev-parse", "HEAD"), p.base);
  assert.equal(p.git("ls-remote", "--refs", "origin").split("\n").length, p.steps.length);
  assert.equal(p.git("worktree", "list", "--porcelain").match(/^worktree /gm).length, p.steps.length + 1);
  using db = p.workflowStore(true);
  const flow = JSON.parse(db.prepare("SELECT data FROM flows WHERE plan=?").get(p.plan).data);
  assert.deepEqual(flow.spec.steps.map(({ id, needs }) => [id, needs]), p.steps.map(s => [s.id, s.needs]));
  for (const step of flow.spec.steps) {
    assert.deepEqual(step.files.toSorted(), files);
    for (const key of Object.keys(checks)) assert.deepEqual(step[key], checks[key]);
  }
  const coordinator = p.round(p.grant.id);
  assert.ok(coordinator.task.agent === lead && coordinator.task.sandbox === "intent");
  assert.ok(coordinator.progress.accepted.id === p.thread);
  const rows = db.prepare("SELECT attempt FROM rounds ORDER BY rowid").all();
  const rounds = rows.map(row => p.round(row.attempt));
  assert.equal(rounds.length, usage.worker.calls);
  assert.equal(readdirSync(p.evidence).length, rounds.length + 1);
  const all = [coordinator, ...rounds];
  const session = r => r.progress.accepted.id.toLowerCase();
  const authors = new Set(rounds.filter(r => r.task.role === "developer").map(session));
  const reviewers = rounds.filter(r => r.task.role === "reviewer").map(session);
  assert.equal(new Set([session(coordinator), ...authors, ...reviewers]).size, 1 + authors.size + reviewers.length);
  const totals = { coordinator: { calls: 0, uncached: 0, output: 0 }, worker: { calls: 0, uncached: 0, output: 0 } };
  for (const { task, progress, transcript, proof } of all) {
    assert.equal(task.receipt, "adapter-v1");
    const replay = p.getAdapter(task.agent).verifyReceipt({ role: task.role, permission: task.sandbox, model: task.model,
      cwd: task.reviewDir ?? task.workspace.path, promptHash: task.promptHash, skillDigest: task.skillDigest,
      pid: progress.accepted.pid, proof }, transcript);
    assert.ok(replay.session === progress.accepted.id);
    const bucket = task.role === "coordinator" ? totals.coordinator : totals.worker;
    bucket.calls++;
    bucket.uncached += replay.usage.input - replay.usage.cached;
    bucket.output += replay.usage.output;
  }
  assert.deepEqual(totals.coordinator, usage.coordinator);
  assert.deepEqual(totals.worker, usage.worker);
  assert.equal(steps.length, p.steps.length);
  let index = 0;
  for (const [i, { id, level, repairs }] of steps.entries()) {
    assert.deepEqual([id, level, repairs], [p.steps[i].id, 3, i === 0 ? 1 : 0]);
    delivery(p, result, id);
    const job = p.resource(db, id);
    assert.equal(job.state, "accepted");
    assert.equal(job.repairs, repairs);
    let previous;
    for (let n = 0; n <= repairs; n++) {
      const author = rounds[index++], review = rounds[index++];
      assert.equal(author.task.role, "developer");
      assert.equal(author.task.agent, writer);
      assert.equal(author.task.sandbox, "workspace-write");
      assert.equal(author.task.id, id);
      assert.equal(author.task.generation, job.generation);
      assert.equal(author.task.worker, job.worker);
      assert.deepEqual(author.task.workspace, job.workspace);
      assert.ok(author.transcript.cwd === p.tree(id) && author.task.workspace.name === "wm-" + id);
      assert.equal(review.task.role, "reviewer");
      assert.equal(review.task.agent, peer);
      assert.equal(review.task.sandbox, "read-only");
      assert.ok(review.task.reviewDir === review.transcript.cwd && !existsSync(review.task.reviewDir));
      const packet = p.packets.get(author.task.attempt);
      assert.deepEqual(review.task.pin, packet.pin);
      assert.equal(review.progress.report.candidate, packet.pin.candidate);
      assert.equal(review.progress.report.verdict, n < repairs ? "changes" : "pass");
      if (n < repairs) assert.ok(review.progress.report.result.includes("60001"));
      assertCheck(db, author.task.attempt, "test", 1);
      assert.deepEqual(packet.files.map(file => file.path), files);
      if (previous) {
        assert.notEqual(packet.pin.candidate, previous.pin.candidate);
        for (const [j, file] of packet.files.entries()) assert.notEqual(file.after, previous.files[j].after);
      }
      previous = packet;
    }
    assert.equal(rounds[index - 2].task.attempt, job.attempt);
    assertCheck(db, job.attempt, "full", 2);
    assertCheck(db, job.attempt, "e2e", 1);
    execFileSync(process.execPath, ["--input-type=module", "-e", imports +
      "for (const ms of [59999, 60000, 60001, 90000" + (i ? ", -1" : "") + "]) {\n" +
      "  const expected = Math.max(0, Math.min(ms, 60000));\n" +
      "  assert.equal(request(ms).timeoutMs, expected);\n  assert.equal(timeout({ timeoutMs: ms }), expected);\n}\n"],
    { cwd: join(p.tree(id), "test"), stdio: "pipe" });
  }
  return rounds;
}

for (const lead of backends) for (const writer of backends) for (const peer of backends) {
  const combo = [lead, writer, peer].join("/");
  offline.set(combo, async home => {
    const p = await project(home, combo, { steps: [first] });
    const result = await p.run();
    verifyMatrix(p, result);
    assert.deepEqual(result.usage.coordinator, { calls: 1, uncached: 10, output: 3 });
    assert.deepEqual(result.usage.worker, { calls: 4, uncached: 40, output: 12 });
  });
}
assert.equal(offline.size, 27);
assert.equal([...offline.keys()].filter(combo => !combo.includes("codex")).length, 8);

const r85 = "codex/dst/agy";
offline.set("R8.5 isolated two-step replay with live workflow show", async home => {
  const data = await matrixRun(await project(home, r85, { steps: serial, trees: 2 }));
  assert.deepEqual(data.total, { calls: 7, uncached: 70, output: 21 });
});

offline.set("one live Worker and tree, queued sibling and dependent join", async home => {
  const steps = [direct, { ...direct, id: "step2" }, { ...direct, id: "join", needs: ["step1", "step2"] }];
  const p = await project(home, undefined, { steps });
  const starts = [];
  p.workers.observe = (packet, cwd) => {
    if (packet) return;
    using db = p.workflowStore(true);
    const state = id => p.resource(db, id)?.state;
    if (cwd === p.tree("step1")) {
      assert.equal(state("step2"), "queued");
      assert.equal(state("join"), undefined);
    }
    if (cwd === p.tree("join")) assert.deepEqual([state("step1"), state("step2")], ["removed", "removed"]);
    starts.push(cwd);
  };
  const blocked = await p.run({ allowRetire: true, treeDelay: 60000 });
  assert.equal(blocked.reason, "capacity");
  assert.ok(existsSync(p.tree("step1")) && !existsSync(p.tree("step2")));
  assert.deepEqual(p.show().occupied, { developer: 0, reviewer: 0, windows: 0, trees: 1, queued: 1 });
  const done = await p.run({ allowRetire: true, treeDelay: 1 });
  assert.equal(done.status, "completed", done.reason);
  assert.deepEqual(done.steps.map(task => task.level), [3, 3, 3]);
  assert.deepEqual(starts, steps.map(step => p.tree(step.id)));
  assert.deepEqual([p.workers.peak, p.workers.live, p.workers.launches], [1, 0, 6]);
  for (const { id } of steps) delivery(p, done, id);
});

for (const change of ["untracked", "unstaged", "staged"]) offline.set("retirement preserves " + change + " edits", async home => {
  const p = await project(home);
  const done = await p.run();
  assert.equal(done.status, "completed", done.reason);
  const tree = p.tree("step1");
  const path = change === "untracked" ? "notes.txt" : files[0];
  const file = join(tree, path);
  const disk = change === "staged" ? read(file) : "manual\n";
  writeFileSync(file, "manual\n");
  if (change === "staged") {
    p.git("-C", tree, "add", "--", path);
    writeFileSync(file, disk);
  }
  const index = p.git("-C", tree, "ls-files", "--stage");
  const result = await p.run({ allowRetire: true });
  assert.deepEqual([result.status, result.reason], ["blocked", "readback"]);
  assert.ok(existsSync(join(tree, ".git")));
  assert.equal(read(file), disk);
  assert.equal(p.git("-C", tree, "ls-files", "--stage"), index);
  if (change === "staged") assert.equal(p.git("-C", tree, "show", ":" + path), "manual");
  using db = p.workflowStore(true);
  assert.equal(p.resource(db, "step1").state, "accepted");
  delivery(p, done, "step1");
});

function assertReleased(p) {
  using db = p.workflowStore(true);
  for (const row of db.prepare("SELECT data FROM allocations").all()) {
    const job = JSON.parse(row.data);
    assert.deepEqual([job.busy, job.window], [false, false]);
    assert.ok(job.ended);
  }
}

const cliRun = p => [cli, "workflow", "run", p.plan, "--goal", p.goal, "--commit", "--push"];

async function restart(p, reason) {
  const trace = join(p.home, "git.trace");
  process.env.GIT_TRACE = trace;
  const before = readdirSync(p.evidence);
  const result = await p.run();
  assert.deepEqual([result.status, result.reason], ["blocked", reason]);
  assert.deepEqual(readdirSync(p.evidence), before);
  assert.equal(p.workers.launches, 0);
  assert.match(read(trace), /built-in: git worktree/);
  assert.doesNotMatch(read(trace), /built-in: git (commit-tree|update-ref|push)\b/);
  return result;
}

offline.set("SIGTERM during step2 closes the Worker and preserves confirmed step1 on restart", async home => {
  const p = await project(home, undefined, { steps: [direct, serial[1]], trees: 2 });
  const child = spawn(process.execPath, [...terminal, ...cliRun(p)], {
    env: { ...process.env, M4_HOLD: "wm-step2" }, timeout: 120000,
  });
  const closed = once(child, "close");
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  const ready = join(home, "ready");
  while (!existsSync(ready) && child.exitCode === null && !child.signalCode) await delay(20);
  assert.ok(existsSync(ready), "Worker never signalled readiness");
  const contents = () => files.map(file => read(join(p.tree("step2"), file)));
  const saved = contents();
  assert.ok(child.kill("SIGTERM"));
  assert.deepEqual(await closed, [1, null]);
  const stopped = JSON.parse(stdout);
  assert.deepEqual([stopped.status, stopped.reason], ["blocked", "aborted"]);
  assert.equal(read(join(home, "stopped")), "SIGTERM");
  assertReleased(p);
  using db = p.workflowStore(true);
  const job = p.resource(db, "step2");
  assert.equal(job.handle.pid, Number(read(ready)));
  assert.ok(job.tree && job.state === "closed");
  assert.equal(stopped.steps[0].level, 3);
  const resumed = await restart(p, "readback");
  assert.deepEqual(resumed.commits, stopped.commits);
  assert.deepEqual(contents(), saved);
  delivery(p, resumed, "step1");
  assert.equal(p.git("rev-parse", "wm-step2"), p.base);
  assert.equal(p.git("ls-remote", "origin", "refs/heads/wm-step2"), "");
});

// Exit after a real write, before the host receives its callback. Keep the async snapshot API intact.
function loseReceipt(command) {
  const cp = process.getBuiltinModule("node:child_process");
  const { custom } = process.getBuiltinModule("node:util").promisify;
  const exec = cp.execFile;
  cp.execFile = (file, args, options, callback) => exec(file, args, options, (error, ...out) => {
    if (!error && file === "git" && args.includes(command)) process.exit(75);
    callback(error, ...out);
  });
  cp.execFile[custom] = exec[custom];
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}

for (const [action, command] of [["commit", "update-ref"], ["push", "push"]]) {
  offline.set("lost " + action + " acknowledgement remains uncertain without replay", async home => {
    const p = await project(home);
    const hook = "(" + loseReceipt.toString() + ")(" + JSON.stringify(command) + ")";
    const child = spawnSync(process.execPath, [...terminal, "--import", "data:text/javascript," + encodeURIComponent(hook),
      ...cliRun(p)], { timeout: 120000 });
    assert.equal(child.status, 75);
    using db = p.workflowStore(true);
    const pending = () => db.prepare("SELECT id, json_extract(intent,'$.action') action FROM effects WHERE confirmed IS NULL").all();
    const lost = pending();
    assert.deepEqual(lost.map(row => row.action), [action]);
    const sha = p.git("rev-parse", "wm-step1");
    assert.equal(p.git("show", "-s", "--format=%P", sha), p.base);
    const remote = action === "push" ? sha + "\trefs/heads/wm-step1" : "";
    assert.equal(p.git("ls-remote", "--refs", "origin"), remote);
    const result = await restart(p, "uncertain");
    assert.deepEqual(pending(), lost);
    assert.deepEqual(result.commits, action === "push" ? { step1: sha } : {});
    assert.equal(p.git("rev-parse", "wm-step1"), sha);
    assert.equal(p.git("ls-remote", "--refs", "origin"), remote);
  });
}

for (const change of ["edit", "move HEAD", "revoke"]) {
  offline.set("takeover during review blocks delivery and releases the window: " + change, async home => {
    const p = await project(home, undefined, { trees: 2 });
    const path = join(p.tree("step1"), files[0]);
    let head, saved;
    p.workers.observe = packet => {
      if (!packet || saved) return;
      if (change === "edit") writeFileSync(path, "manual\n");
      if (change === "move HEAD") p.git("commit", "--allow-empty", "-qm", "manual");
      if (change === "revoke") assert.equal(local(["workflow", "revoke", p.plan]).authorized, false);
      head = p.git("rev-parse", "HEAD");
      saved = read(path);
    };
    const result = await p.run();
    assert.ok(saved);
    assert.equal(result.status, "blocked");
    assert.deepEqual(result.commits, {});
    assert.equal(p.git("ls-remote", "origin"), "");
    assertReleased(p);
    const other = await p.run(p.authorize("other", [{ ...direct, id: "second" }]));
    assert.equal(other.status, "completed", other.reason);
    assert.equal(other.steps[0].level, 3);
    assert.equal(p.git("rev-parse", "wm-step1"), p.base);
    assert.equal(p.git("rev-parse", "HEAD"), head);
    assert.equal(p.git("ls-remote", "origin", "refs/heads/wm-step1"), "");
    assert.equal(read(path), saved);
  });
}

const baseline = {
  coordinator: { calls: 123, uncached: 335285, output: 31926 },
  worker: { calls: 24, uncached: 95326, output: 3697 },
};

function total({ coordinator, worker }) {
  return { calls: coordinator.calls + worker.calls, uncached: coordinator.uncached + worker.uncached,
    output: coordinator.output + worker.output };
}

async function matrixRun(p, rex) {
  const compare = p.steps.length === 2;
  const views = [], pages = [];
  p.workers.observe = () => {
    // The one-shot planner has exited before any Worker or status query can run.
    assert.equal(p.workers.coordinator.exitCode, 0);
    if (rex) {
      const { windows, active_window_id } = rex.state();
      assert.ok(active_window_id === rex.focus && windows.length === 2);
      const page = windows.find(w => w.window_id !== rex.focus);
      pages.push([page.window_id, page.focused_block_id]);
    }
    if (compare) views.push(p.show());
  };
  const start = Date.now();
  const result = await p.run({ session: rex?.session });
  const durationMs = Date.now() - start;
  const rounds = verifyMatrix(p, result);
  const { usage, wakes, commits } = result;
  const show = p.show();
  assert.equal(show.status, "completed");
  assert.deepEqual(show.usage, { coordinator: usage.coordinator, worker: usage.worker });
  if (rex) {
    const final = rex.state();
    assert.ok(final.active_window_id === rex.focus && final.windows.length === 1);
    assert.equal(new Set(pages.map(([window]) => window)).size, rounds.length);
    assert.ok(rounds.every(({ task }, i) => task.window === pages[i][0] && task.pane === pages[i][1]));
  }
  if (compare) {
    assert.equal(views.length, 6);
    for (const [i, view] of views.entries()) {
      assert.deepEqual([view.status, view.wakes, view.occupied.windows], ["active", 0, 1]);
      if (i < 4) assert.equal(view.tasks[1].status, "waiting");
      else assert.equal(view.tasks[0].status, "completed");
    }
    assert.ok(usage.coordinator.calls <= 24);
    return { combo: p.combo, durationMs, shows: views.length, wakes, commits,
      repairs: result.steps.map(s => s.repairs), coordinator: usage.coordinator, worker: usage.worker,
      total: total(usage), callbacks: usage.callbacks, incomplete: usage.incomplete, missingTurns: usage.missingTurns,
      setupUsage: p.setupUsage, r72: { ...baseline, total: total(baseline) },
      coordinatorCallReduction: 1 - usage.coordinator.calls / baseline.coordinator.calls };
  }
  return { combo: p.combo, durationMs, repairs: result.steps[0].repairs, wakes, commits, usage, setupUsage: p.setupUsage };
}

async function realRun(home, combo, compare) {
  const p = await project(home, combo, { real: true, steps: compare ? serial : [first], trees: compare ? 2 : 1 });
  const socket = join(home, "rex.sock");
  const address = "unix://" + socket;
  process.env.REX_SERVER = address;
  const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH, REX_SERVER: address };
  const rex = (...args) => execFileSync("rex", ["-S", address, "--autostart=false", ...args],
    { env, cwd: home, encoding: "utf8", stdio: "pipe", timeout: 8000 });
  const server = spawn("rex", ["-S", address, "server", "run", "--listen", address, "--restore=false",
    "--state-dir", join(home, "rex-state"), "--exit-empty", "--tailscale=false"], { env, cwd: home, stdio: "ignore" });
  const stopped = once(server, "exit");
  try {
    const until = Date.now() + 15000;
    while (!existsSync(socket) && server.exitCode === null && Date.now() < until) await delay(30);
    assert.ok(existsSync(socket), "Isolated Rex did not start");
    const { session_id: session } = JSON.parse(rex("new", "matrix", "--json", "--shell=none", "--", "/bin/sleep", "1200"));
    const state = () => JSON.parse(rex("session", "inspect", session, "--json"));
    const { active_window_id: focus, windows } = state();
    assert.ok(windows.length === 1 && windows[0].window_id === focus);
    return await matrixRun(p, { session, state, focus });
  } finally {
    try {
      if (existsSync(socket)) rex("server", "stop");
    } finally {
      if (server.exitCode === null && !server.signalCode) server.kill("SIGTERM");
      await stopped;
      assert.ok(!existsSync(socket));
    }
  }
}

const filter = process.env.R8_REAL_MATRIX_FILTER?.split(",").map(combo => combo.trim());
const matrixEnabled = process.env.R8_REAL_MATRIX === "1";
const r85Enabled = process.env.R8_REAL_R85 === "1";
if (matrixEnabled && filter) assert.ok(filter.every(combo => core.includes(combo)), "Unknown R8_REAL_MATRIX_FILTER");
const selected = combo => matrixEnabled && core.includes(combo) && (!filter || filter.includes(combo));

// Each case needs its own cwd and HOME before importing the host. Bound parallelism across repositories.
async function isolated(name) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return promisify(execFile)(process.execPath, [import.meta.filename, "--m4-case", name], { env });
}

if (process.argv[2] === "--m4-case") {
  const cwd = process.cwd();
  using dir = mkdtempDisposableSync(join(realpathSync(tmpdir()), "m4-"));
  try {
    const name = process.argv[3];
    if (offline.has(name)) await offline.get(name)(dir.path);
    else {
      const compare = name === "r85";
      const combo = compare ? r85 : name.slice(5);
      assert.ok(compare ? r85Enabled : name.startsWith("real:") && selected(combo));
      console.log(JSON.stringify(await realRun(dir.path, combo, compare)));
    }
  } finally {
    process.chdir(cwd);
  }
} else {
  test("M4 failure diagnostics include only round metadata and verdicts", () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), "m4-"));
    const task = { role: "reviewer", agent: "codex" };
    const report = { verdict: "changes", passed: false };
    const progress = { failure: "report", report: { ...report, result: "private" } };
    writeFileSync(join(dir.path, "review.json"), JSON.stringify({ task: { ...task, thread: "private" }, progress, transcript: "private" }));
    const p = { combo: core[0], evidence: dir.path };
    const expected = JSON.stringify({ reason: "receipt", rounds: [{ ...task, failure: "report", ...report }] });
    assert.throws(() => verifyMatrix(p, { status: "blocked", reason: "receipt" }),
      error => error.message.split("\n")[0] === expected);
  });

  describe("M4 isolated host", { concurrency: 2 }, () => {
    for (const name of offline.keys()) test(name, () => isolated(name));
  });
  for (const combo of core) test("M4 real " + combo, { skip: !selected(combo) }, async t => {
    const { stdout } = await isolated("real:" + combo);
    t.diagnostic(JSON.stringify({ kind: "m4-real-matrix", ...JSON.parse(stdout) }));
  });
  test("M4 real R8.5 two-step usage vs R7.2", { skip: !r85Enabled }, async t => {
    const { stdout } = await isolated("r85");
    t.diagnostic(JSON.stringify({ kind: "m4-real-r85", ...JSON.parse(stdout) }));
  });
}
