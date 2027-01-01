import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const loginHome = homedir();
const home = realpathSync(mkdtempSync(join(tmpdir(), "workflow-host-")));
const cli = join(import.meta.dirname, "../bin/workmux-callback.mjs");
const terminal = ["--import", 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})'];
after(() => rmSync(home, { recursive: true, force: true }));
process.env.HOME = process.env.CODEX_HOME = home;
process.env.GIT_CONFIG_NOSYSTEM = "1";
const { digest, loadPolicy, writePolicy } = await import("../src/local-policy.mjs");
const { workflowStore } = await import("../src/workflow-store.mjs");
const { enqueue, startJob, reconcileJob, resource } = await import("../src/workflow-resources.mjs");
const { auditId } = await import("../src/workflow-runner.mjs");
const { bind } = await import("../src/tickets.mjs");
const { bindingID } = await import("../src/worker-state.mjs");
const codex = await import("../src/adapters/codex.mjs");
const agy = await import("../src/adapters/agy.mjs");

test("only read-only Codex reviews opt into a non-Git cwd", () => {
  const options = { cwd: home, permission: "read-only", role: "reviewer", skipGitRepoCheck: true };
  assert.ok(codex.prepare(options, "").args.includes("--skip-git-repo-check"));
  for (const change of [{ skipGitRepoCheck: false }, { permission: "workspace-write" }])
    assert.ok(!codex.prepare({ ...options, ...change }, "").args.includes("--skip-git-repo-check"));
});

test("workspace write does not grant Codex MCP or web search", () => {
  for (const type of ["mcp_tool_call", "web_search"])
    assert.throws(() => codex.readEvent({ type: "item.started", item: { type } }, {},
      { permission: "workspace-write" }), /Denied/);
});

test("workspace write does not grant agy namespaced MCP tools", () => {
  for (const tool_name of ["mcp:server", "mcp__server__tool"])
    assert.throws(() => agy.readEvent({ event: "step_update", step_type: "tool", tool_name }, {},
      { permission: "workspace-write" }), /Denied/);
});

const cap = { developer: 1, reviewer: 1, windows: 1, trees: 1 };
test("only a valid independent late viewer can close a reservation and publish both checks", () => {
  using db = workflowStore();
  const author = randomUUID();
  let viewer;
  const ctx = {
    plan: "audit", binding: "bound", policy: "private", repo: home, base: "a".repeat(40), now: Date.now,
    deadline: Date.now() + 60000, check: () => true,
    limits: { machine: cap, repository: cap, plan: cap, template: cap },
    launch: job => ({ instance: job.attempt, pid: 123, viewer: null, excludedViewers: [digest(author)] }),
    observe: job => ({ attempt: job.attempt, viewer, ended: true, gone: true, proof: digest(job.attempt) }),
  };
  const slot = enqueue(db, ctx, { id: "peer", role: "reviewer", template: "peer", worker: "peer" });
  const job = startJob(db, ctx, slot.id, slot.attempt);
  const checks = () => Object.fromEntries(db.prepare("SELECT * FROM flow_checks WHERE attempt=?").all(slot.attempt)
    .map(row => [row.kind, JSON.parse(row.receipt)]));
  for (viewer of [undefined, "", "bad id", 3, author.toUpperCase()]) {
    assert.throws(() => reconcileJob(db, ctx, job));
    assert.deepEqual(resource(db, slot.id, home), job);
    assert.deepEqual(checks(), {});
  }
  viewer = randomUUID();
  assert.equal(reconcileJob(db, ctx, job).handle.viewer, viewer);
  assert.deepEqual(checks(), { turn: digest([viewer, 123]), viewer: digest(viewer) });
});

function events(program, cwd, id, answer) {
  const usage = { input_tokens: 15, cached_input_tokens: 5, output_tokens: 3 };
  if (program === "agy") return [
    { event: "init", conversation_id: id, cwd },
    { event: "result", conversation_id: id, status: "SUCCESS", response: answer,
      usage: { input_tokens: 10, cache_read_tokens: 5, output_tokens: 3 } },
  ];
  if (program === "dsh") return [
    { type: "session", sessionId: id, cwd },
    { type: "final", sessionId: id, text: answer, reason: { kind: "completed" },
      usage: { inputTokens: 10, cacheReadTokens: 5, outputTokens: 3 } },
  ];
  return [
    { type: "thread.started", thread_id: id },
    { type: "item.completed", item: { type: "agent_message", text: answer } },
    { type: "turn.completed", usage },
  ];
}

const mode = file => statSync(file).mode & 0o777;
const read = file => readFileSync(file, "utf8");
const large = "x".repeat(24000) + "\n";
const flags = "--json --sandbox --cd --model --mode --input-format --output-format --conversation --settings\n" +
  "--permission-mode --approval-policy --session-id --patch --skip-git-repo-check --ignore-user-config --web-search\nresume";
const step = { id: "draft", needs: [], files: ["src/a", "src/b"], brief: "同步更新两个文件",
  developer: "writer", reviewer: "peer", validator: "node" };

function repository(t, files) {
  const cwd = process.cwd();
  const repo = join(home, "repo");
  const remote = join(home, "remote.git");
  mkdirSync(join(repo, "test"), { recursive: true });
  mkdirSync(join(repo, "src"));
  t.after(() => {
    process.chdir(cwd);
    rmSync(home, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
  for (const [file, content] of Object.entries(files)) writeFileSync(join(repo, file), content);
  git("add", ".");
  git("commit", "-qm", "base");
  git("init", "--bare", "-q", remote);
  git("remote", "add", "origin", remote);
  const base = git("rev-parse", "HEAD");
  process.chdir(repo);
  function createWorktree(name, { sha }) {
    const path = join(repo, ".worktrees", name);
    git("worktree", "add", "-qb", name, path, sha);
    return { name, path, sha };
  }
  return { repo, git, base, cwd, createWorktree };
}

function project(t, { lead = "agy", peer = "agy", reject = false, reuse, pinned = false, abort, changed, failReport,
  steps = [step], resources = cap, hold } = {}) {
  const check = 'import { readFileSync } from "node:fs";\n' +
    'if (+readFileSync("src/a") !== 2 || readFileSync("src/b").length !== 24001) throw Error();\n';
  const { repo, git, base, cwd, createWorktree } = repository(t, {
    "src/a": "1\n", "test/unit.test.mjs": check, "test/e2e.test.mjs": check,
  });
  const tree = join(repo, ".worktrees", "wm-draft");
  const thread = (lead === "dst" ? "session-" : "") + randomUUID();
  const common = { model: "default", prompt: "本轮目标", concurrency: 1 };
  const config = {
    agents: {
      lead: { ...common, role: "coordinator", permission: "intent", harness: lead },
      writer: { ...common, role: "developer", permission: "workspace-write", harness: "dst", concurrency: resources.developer },
      peer: { ...common, role: "reviewer", permission: "read-only", harness: peer },
    },
    resources, policy: { minutes: 5, repairs: 1, supplements: 1, calls: 2 },
    workflow: { name: "docs", coordinator: "lead", ...(pinned ? { steps } : { allowedFiles: ["src/"], maxSteps: 1 }) },
    validators: { node: { tests: ["test/unit.test.mjs"], e2e: ["test/e2e.test.mjs"], artifacts: step.files } },
  };
  bind(thread, false, lead);
  const grant = { id: randomUUID(), binding: bindingID(), thread: lead === "codex" ? thread : lead + ":" + thread,
    config, grants: ["show", "submit", "revise"] };
  writePolicy(".workflow-docs", grant);
  const evidence = join(home, ".workmux-callback", "workflow-evidence", digest([repo, "docs", grant.binding, grant.id]));
  const launches = [], probes = [], trees = [], reviews = [], stops = [], packets = [];
  const writer = "session-" + randomUUID();
  function spawn(program, args, { cwd, shell }) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), pid: 1200 + launches.length,
      kill(signal) {
        stops.push(signal);
        queueMicrotask(() => child.emit("close", null, signal));
      },
    });
    child.stdin.on("data", chunk => setImmediate(() => {
      assert.equal(shell, false);
      if (program === "codex")
        assert.deepEqual(args.slice(0, 4), ["exec", "--ignore-user-config", "--web-search", "disabled"]);
      const prompt = program === "agy" ? JSON.parse(chunk).message.content : chunk.toString();
      launches.push(program);
      assert.equal(prompt.split("Workmux Callback · 公共规则").length, 2);
      assert.match(prompt, /禁止使用代码围栏或额外解释文字，仅输出纯 JSON。$/);
      let id = randomUUID();
      let answer = { result: "已核对", tests: "专项检查", passed: true };
      if (cwd === repo) {
        assert.ok(args.includes(thread));
        id = thread;
        assert.match(prompt, /角色：协调员/);
        if (!pinned) assert.match(prompt, /更新服务端/);
        answer = { steps: pinned ? JSON.parse(prompt.split("\n\n").at(-2)).steps : [step] };
      } else if (cwd.startsWith(join(repo, ".worktrees", "wm-"))) {
        if (hold?.(cwd, child)) return;
        if (failReport === "developer") answer.passed = false;
        if (failReport === "extra") answer = { result: "完成", tests: "已测", passed: true, failure: "失败" };
        id = cwd === tree ? writer : "session-" + randomUUID();
        assert.ok(args.includes("workspace-write"));
        assert.match(prompt, /角色：开发 Worker/);
        for (const field of [step.brief, ...step.files, "test/unit.test.mjs"]) assert.ok(prompt.includes(field));
        if (reject && reviews.length) {
          assert.match(prompt, /待修复的审核反馈/);
          assert.match(prompt, /不能有前导零/);
          assert.equal(read(join(tree, "src/a")), "02\n");
        }
        writeFileSync(join(cwd, "src/a"), reject && !reviews.length ? "02\n" : "2\n");
        writeFileSync(join(cwd, "src/b"), large);
      } else {
        assert.match(prompt, /角色：独立审核 Worker/);
        assert.match(prompt, /无内置文件读取工具时仅可用只读查看命令读取本目录文件/);
        assert.match(prompt, /严禁修改文件、执行候选代码、运行测试、联网或调用 MCP/);
        assert.match(prompt, /passed 表示审核任务完成，无论 verdict 为 pass 还是 changes 都必须填 true/);
        assert.ok(!cwd.startsWith(repo + "/"));
        if (program === "codex") assert.ok(args.includes("--skip-git-repo-check"));
        reviews.push(cwd);
        const names = ["candidate.json", "SUMMARY.md", "before/src/a", "after/src/a", "after/src/b"];
        for (const dir of ["", "before", "after", "before/src", "after/src"])
          assert.equal(mode(join(cwd, dir)), 0o500);
        for (const name of names) assert.equal(mode(join(cwd, name)), 0o400);
        const packet = JSON.parse(read(join(cwd, "candidate.json")));
        const summary = read(join(cwd, "SUMMARY.md"));
        packets.push({ packet, summary });
        assert.equal(read(join(cwd, "before/src/a")), "1\n");
        assert.equal(read(join(cwd, "after/src/b")), large);
        assert.equal(packet.files[1].after, large);
        for (const field of [packet.pin.candidate, ...step.files, packet.tests]) assert.ok(summary.includes(field));
        if (abort) return abort.abort();
        if (changed) {
          const file = join(cwd, "after/src/a");
          chmodSync(file, 0o600);
          writeFileSync(file, "changed\n");
          chmodSync(file, 0o400);
        }
        if (reuse && packet.pin.id === step.id) id = reuse === "writer" ? writer.toUpperCase() : thread;
        const changes = reject && reviews.length === 1;
        if (failReport === "reviewer") answer.passed = false;
        answer = { ...answer, result: changes ? "不能有前导零" : "核对通过",
          verdict: changes ? "changes" : "pass", candidate: packet.pin.candidate };
      }
      child.stdout.end(events(program, cwd, id, JSON.stringify(answer)).map(row => JSON.stringify(row)).join("\n"));
      child.emit("close", 0);
    }));
    return child;
  }
  const options = { plan: "docs", repo, goal: "更新服务端", pollMs: 1, launchOptions: { spawn },
    probeOptions: { execFile(program, args) {
      probes.push(program);
      if (args.includes("--version")) return "1.0";
      return flags;
    } },
    createWorktree(name, target) {
      trees.push(name);
      return createWorktree(name, target);
    } };
  async function run(extra) {
    const { runWorkflow } = await import("../src/workflow-host.mjs");
    return runWorkflow({ ...options, ...extra });
  }
  return { run, repo, tree, git, base, launches, probes, trees, reviews, packets, evidence, stops, cwd, grant };
}

function isolatedBin(programs) {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const path = process.env.PATH.split(delimiter);
  for (const name of programs) {
    const file = name === "node" ? process.execPath : path.map(dir => join(dir, name)).find(existsSync);
    assert.ok(file, "Missing executable: " + name);
    symlinkSync(realpathSync(file), join(bin, name));
  }
  return bin;
}

function cliEnvironment() {
  const env = { HOME: home, TMPDIR: home, PATH: isolatedBin(["git", "node"]), GIT_CONFIG_NOSYSTEM: "1" };
  for (const file of ["agy", "dsh"]) writeFileSync(join(env.PATH, file),
    "#!" + process.execPath + "\nconsole.log(" + JSON.stringify(flags) + ");\n", { mode: 0o700 });
  return env;
}

function mockRex(bin) {
  const session = "session:" + randomUUID(), log = join(home, "rex-pages");
  writeFileSync(log, "[]");
  writeFileSync(join(bin, "rex"), "#!" + process.execPath + `
    const fs = require("node:fs"), assert = require("node:assert/strict");
    const args = process.argv.slice(2);
    const session = ${JSON.stringify(session)}, log = ${JSON.stringify(log)};
    const pages = JSON.parse(fs.readFileSync(log));
    assert.equal(args.shift(), "--autostart=false");
    if (args[0] === "session") {
      assert.ok(["team", session].includes(args[2]));
      assert.deepEqual(args, ["session", "inspect", args[2], "--json"]);
      console.log(JSON.stringify({ session_id: session, windows: pages.filter(p => !p.closed || p.layers) }));
    } else if (args[1] === "new") {
      const file = args.at(-1);
      assert.deepEqual(args, ["window", "new", args[2], "-s", session, "--json", "--focus=false",
        "--shell=none", "--cwd", args[9], "--", process.execPath, "-e", args[13], file]);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const page = { window_id: "window:" + crypto.randomUUID(), block_id: "block:" + crypto.randomUUID(),
        file, cwd: args[9], start: fs.readFileSync(file, "utf8") };
      pages.push(page);
      console.log(JSON.stringify(pages.length === 1 ? { window_id: page.window_id, block_ids: [page.block_id] } :
        { window_id: page.window_id, block_id: page.block_id }));
    } else {
      const page = pages.find(p => p.block_id === args.at(-1) && !p.closed);
      assert.deepEqual(args, ["block", "close", "-s", session, "-w", page.window_id, page.block_id]);
      page.closed = fs.readFileSync(page.file, "utf8");
      if (pages.length === 2) {
        // The status block already exited, leaving the user's split in the same window.
        page.layers = [{ blocks: [{ block_id: "block:" + crypto.randomUUID() }] }];
        process.exitCode = 1;
      }
    }
    fs.writeFileSync(log, JSON.stringify(pages));
  `, { mode: 0o700 });
  return { session, pages: () => JSON.parse(read(log)) };
}

test("explicit Rex session opens only background status pages and pins the returned Worker IDs", async t => {
  const { run, repo, evidence, tree } = project(t);
  const bin = isolatedBin([]);
  const { session, pages } = mockRex(bin);
  const original = process.env.PATH;
  process.env.PATH = bin + delimiter + original;
  t.after(() => { process.env.PATH = original; });
  assert.equal((await run({ ...delivery, session })).status, "completed");
  assert.equal(pages().length, 2);
  using db = workflowStore(true);
  const draft = resource(db, "draft", repo);
  for (const [index, job] of [draft, resource(db, auditId(draft), repo)].entries()) {
    const page = pages()[index];
    const { task, transcript } = JSON.parse(read(join(evidence, job.attempt + ".json")));
    assert.equal(page.cwd, task.reviewDir ?? tree);
    assert.deepEqual([task.window, task.pane], [page.window_id, page.block_id]);
    assert.deepEqual([job.handle.window, job.handle.pane], [task.window, task.pane]);
    assert.equal(page.start, ["docs", step.id, task.role, task.agent, "started\n"].join(" "));
    assert.equal(page.closed, page.start + "ended\n");
    assert.ok(!existsSync(page.file));
    assert.ok(transcript.lines.every(line => JSON.parse(line)));
  }
});

test("workflow run CLI rejects extra authority and duplicate options and returns the host status", async t => {
  const { repo, git, run } = project(t);
  const env = cliEnvironment();
  const { session } = mockRex(env.PATH);
  const invoke = (args, tty = true) => spawnSync(process.execPath, [
    ...(tty ? terminal : []), cli, "workflow", "run", "docs", "--repo", repo, ...args,
  ], { cwd: home, env, encoding: "utf8" });
  assert.match(invoke(["--help"]).stdout, /workflow run NAME .*--commit.*--push.*--remote/);
  assert.match(invoke(["--help"]).stdout, /workflow run NAME .*--session NAME\|ID.*--retire/);
  for (const args of [["--thread", randomUUID()], ["--agent", "agy"], ["--unknown"], ["--commit=abc"],
    ["--commit", "abc"], ["--goal", ""], ["--remote", "../other"], ["--help", "--help"],
    ["--push", "--push"], ["--commit", "--commit"], ["--goal", "one", "--goal", "two"],
    ["--session", ""], ["--session", "missing"], ["--session", "team", "--session", "team"], ["--retire", "--retire"],
    ["--remote", "origin", "--remote", "other"], ["--repo", repo], ["extra"]]) {
    const result = invoke(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
  assert.match(invoke([], false).stderr, /maintainer terminal/);
  assert.match(invoke(["--retire"], false).stderr, /maintainer terminal/);
  env.CODEX_THREAD_ID = randomUUID();
  assert.match(invoke(["--commit", "--push"]).stderr, /maintainer terminal/);
  delete env.CODEX_THREAD_ID;
  assert.equal((await run()).reason, "permission");
  git("remote", "rename", "origin", "delivery");
  const blocked = invoke(["--goal", "更新服务端", "--commit"]);
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).reason, "permission");
  assert.equal(git("ls-remote", "delivery"), "");
  const done = invoke(["--push", "--remote", "delivery", "--session", "team", "--retire"]);
  assert.equal(done.status, 0, done.stderr);
  const { status, commits } = JSON.parse(done.stdout);
  assert.equal(status, "completed");
  assert.equal(JSON.parse(done.stdout).session, session);
  assert.equal(git("ls-remote", "delivery"), commits.draft + "\trefs/heads/wm-draft");
  const show = execFileSync(process.execPath, [...terminal, cli, "workflow", "show", "docs", "--repo", repo],
    { cwd: home, env, encoding: "utf8" });
  assert.equal(JSON.parse(show).status, "completed");
});

test("SIGTERM to workflow run stops the reviewer, cleans its directory and returns a blocked summary", async t => {
  const { repo, run, git } = project(t);
  assert.equal((await run({ maxTicks: 5 })).reason, "max-ticks");
  const env = cliEnvironment();
  const { pages } = mockRex(env.PATH);
  const ready = join(home, "review-ready"), stopped = join(home, "review-stopped");
  writeFileSync(join(env.PATH, "agy"), "#!" + process.execPath + `
    const fs = require("node:fs");
    if (!process.argv.includes("--no-server")) console.log(${JSON.stringify(flags)});
    else {
      process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(stopped)}, "yes"); process.exit(0); });
      fs.writeFileSync(${JSON.stringify(ready)}, process.cwd());
      setTimeout(() => process.exit(1), 15000);
    }
  `);
  const child = spawn(process.execPath, [...terminal, cli, "workflow", "run", "docs", "--repo", repo, "--session", "team"],
    { cwd: home, env, timeout: 20000 });
  const closed = once(child, "close");
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  while (!existsSync(ready) && child.exitCode === null && !child.signalCode) await delay(20);
  const dir = read(ready);
  assert.ok(existsSync(join(dir, "candidate.json")));
  child.kill("SIGTERM");
  assert.deepEqual(await closed, [1, null]);
  assert.equal(JSON.parse(stdout).reason, "aborted");
  assert.ok(existsSync(stopped));
  assert.ok(!existsSync(dir));
  assert.equal(pages().length, 1);
  assert.match(pages()[0].closed, /reviewer agy started\nended\n$/);
  assert.equal(git("ls-remote", "origin"), "");
});

test("agy plans, dst repairs two files in place, independent agy reviews, real Git and Node checks reach L3", async t => {
  const { run, repo, git, base, launches, probes, trees, reviews, packets, evidence, cwd } = project(t, { reject: true });
  process.chdir(cwd);
  const result = await run({ allowCommit: true, allowPush: true });
  assert.equal(process.cwd(), cwd);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.steps[0].level, 3);
  assert.equal(result.steps[0].repairs, 1);
  assert.equal(result.wakes, 0);
  assert.deepEqual(launches, ["agy", "dsh", "agy", "dsh", "agy"]);
  assert.ok(!probes.includes("codex"));
  assert.deepEqual(trees, ["wm-draft"]);
  assert.equal(new Set(reviews).size, 2);
  assert.ok(reviews.every(dir => !existsSync(dir)));
  using db = workflowStore(true);
  for (const { packet, summary } of packets) {
    const { pin, ...receipt } = JSON.parse(db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind='test'")
      .get(packet.pin.attempt).receipt);
    assert.deepEqual(packet.localTest, receipt);
    assert.match(summary, /本地独立专项测试.*退出码 0.*测试 1.*通过 1.*跳过 0/);
    for (const value of [receipt.proof, receipt.output, "开发者测试说明", packet.tests]) assert.ok(summary.includes(value));
  }
  assert.equal(git("rev-parse", "HEAD"), base);
  const sha = git("rev-parse", "wm-draft");
  assert.equal(git("show", "-s", "--format=%P", sha), base);
  assert.equal(git("ls-remote", "--refs", "origin"), sha + "\trefs/heads/wm-draft");
  assert.equal(result.commits.draft, sha);
  assert.deepEqual(result.usage.coordinator, { calls: 1, uncached: 10, output: 3 });
  assert.deepEqual(result.usage.worker, { calls: 4, uncached: 40, output: 12 });
  assert.equal(new Set(result.usage.workerTurns).size, 4);
  assert.deepEqual(result.usage.validWakes, []);
  assert.equal(mode(evidence), 0o700);
  assert.equal(readdirSync(evidence).length, 5);
  for (const file of readdirSync(evidence)) {
    const path = join(evidence, file);
    assert.equal(mode(path), 0o600);
    const { task, transcript, proof, progress } = JSON.parse(read(path));
    assert.equal(task.receipt, "adapter-v1");
    assert.equal(progress.proof, proof);
    assert.equal(task.skillDigest, transcript.skillDigest);
    if (task.role === "reviewer") {
      assert.equal(task.reviewDir, transcript.cwd);
      assert.deepEqual(task.workspace, { path: repo, sha: base });
    }
  }
});

const delivery = { allowCommit: true, allowPush: true };

for (const [prepare, action] of [["commit-tree", "commit"], ["ls-remote", "push"]])
test("SIGTERM to workflow run during " + prepare + " prevents the Git write", async t => {
  const { repo, git, run, base } = project(t);
  const first = await run({ allowCommit: action === "push" });
  assert.equal(first.reason, "permission");
  const env = cliEnvironment();
  const ready = join(home, "git-ready"), late = join(home, "git-late");
  const executable = join(env.PATH, "git"), real = join(env.PATH, "real-git");
  renameSync(executable, real);
  writeFileSync(executable, "#!" + process.execPath + `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args.includes(${JSON.stringify(prepare)})) {
      fs.writeFileSync(${JSON.stringify(ready)}, "ready");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      fs.writeFileSync(${JSON.stringify(late)}, "late");
    }
    process.execve(${JSON.stringify(real)}, ["git", ...args], process.env);
  `, { mode: 0o700 });
  const child = spawn(process.execPath, [...terminal, cli, "workflow", "run", "docs", "--repo", repo, "--commit", "--push"],
    { cwd: home, env, timeout: 30000 });
  const closed = once(child, "close");
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  while (!existsSync(ready) && child.exitCode === null && !child.signalCode) await delay(20);
  assert.ok(existsSync(ready));
  assert.ok(child.kill("SIGTERM"));
  assert.deepEqual(await closed, [1, null]);
  assert.equal(git("rev-parse", "wm-draft"), first.commits.draft ?? base);
  assert.equal(git("ls-remote", "origin"), "");
  assert.equal(JSON.parse(stdout).reason, "aborted");
  assert.ok(!existsSync(late));
  using db = workflowStore(true);
  assert.equal(db.prepare("SELECT json_extract(intent,'$.action') action FROM effects WHERE confirmed IS NULL").get()?.action, action);
  assert.equal((await run(delivery)).reason, "uncertain");
});

for (const [prepare, write] of [["commit-tree", "update-ref"], ["ls-remote", "push"]])
for (const phase of ["beforeGit", "authorizeWrite"])
test("SIGTERM during " + phase + " prevents dispatch of " + write, async t => {
  const { repo, git, run, base } = project(t);
  const first = await run({ allowCommit: write === "push" });
  assert.equal(first.reason, "permission");
  // Both checks read private evidence synchronously. Interrupt only the selected call.
  const interrupt = `
    import cp from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { execFile } = cp, { readFileSync } = fs;
    let prepared = false;
    cp.execFile = (file, args, ...rest) => {
      if (file === "git" && args.includes("${prepare}")) prepared = true;
      if (file === "git" && args.includes("${write}")) console.error("write dispatched");
      return execFile(file, args, ...rest);
    };
    fs.readFileSync = (...args) => {
      if (prepared && new Error().stack.includes("at ${phase} (")) {
        prepared = false;
        process.kill(process.pid, "SIGTERM");
      }
      return readFileSync(...args);
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, [...terminal, "--import", "data:text/javascript," + encodeURIComponent(interrupt),
    cli, "workflow", "run", "docs", "--repo", repo, "--commit", "--push"],
    { cwd: home, env: cliEnvironment(), encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).reason, "aborted");
  assert.doesNotMatch(result.stderr, /write dispatched/);
  assert.equal(git("rev-parse", "wm-draft"), first.commits.draft ?? base);
  assert.equal(git("ls-remote", "origin"), "");
});

test("a manual staging change before commit preserves the index and blocks delivery", async t => {
  const { run, base, git, tree } = project(t);
  assert.equal((await run()).reason, "permission");
  const file = join(tree, "src/a");
  writeFileSync(file, "manual staging\n");
  git("-C", tree, "add", "--", "src/a");
  writeFileSync(file, "2\n");
  const index = join(git("-C", tree, "rev-parse", "--absolute-git-dir"), "index");
  const original = readFileSync(index);
  const result = await run(delivery);
  assert.ok(readFileSync(index).equals(original));
  assert.equal(git("-C", tree, "show", ":src/a"), "manual staging");
  assert.equal(result.status, "blocked");
  assert.equal(git("rev-parse", "wm-draft"), base);
  assert.equal(git("ls-remote", "origin"), "");
});

function interceptGit(t, inspect) {
  const exec = childProcess.execFile;
  t.mock.method(childProcess, "execFile", (program, args, options, callback) =>
    exec(program, args, options, (error, stdout, stderr) => {
      if (program === "git" && !error) stdout = inspect(args, options) ?? stdout;
      callback(error, stdout, stderr);
    }));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

for (const [action, interruption] of [["commit", "revocation"], ["push", "revocation"], ["commit", "abort"], ["push", "expiry"]])
test(interruption + " during " + action + " preparation blocks the final Git write", async t => {
  const { run, base, git } = project(t);
  const controller = new AbortController();
  let inspected = false, interrupted = false;
  interceptGit(t, args => {
    if (args.includes("ls-remote")) inspected = true;
    if (!interrupted && (action === "commit" ? args.includes("commit-tree") :
        inspected && args.includes("get-url") && args.includes("--push"))) {
      if (interruption === "abort") controller.abort();
      else if (interruption === "expiry") t.mock.method(Date, "now", () => Number.MAX_SAFE_INTEGER);
      else writePolicy(".workflow-docs");
      interrupted = true;
    }
  });
  const result = await run({ ...delivery, signal: controller.signal });
  assert.ok(interrupted);
  assert.equal(result.status, interruption === "expiry" ? "expired" : "blocked");
  assert.equal(git("rev-parse", "wm-draft"), action === "commit" ? base : result.commits.draft);
  assert.equal(git("ls-remote", "origin"), "");
});

for (const phase of ["preparation", "dispatch"])
test("switching origin's push URL during " + phase + " cannot redirect a verified push", async t => {
  const { run, git } = project(t);
  const url = git("remote", "get-url", "origin"), other = join(home, "other.git");
  git("init", "--bare", "-q", other);
  let inspected, pushed, checks = 0;
  interceptGit(t, args => {
    if (args.includes("ls-remote")) inspected = args.at(-2);
    if (inspected && args.includes("get-url") && args.includes("--push") &&
        ++checks === (phase === "preparation" ? 1 : 2))
      git("remote", "set-url", "--push", "origin", other);
    if (args.includes("push")) pushed = args.at(-2);
  });
  const result = await run(delivery);
  assert.equal(git("remote", "get-url", "--push", "origin"), other);
  assert.equal(result.status, "blocked");
  assert.equal(git("ls-remote", other), "");
  assert.equal(inspected, url);
  assert.equal(pushed, phase === "preparation" ? undefined : url);
});

test("an incorrect generated tree never reaches update-ref and the temporary index is disposed", async t => {
  const { run, base, git } = project(t);
  assert.equal((await run()).reason, "permission");
  const wrong = git("commit-tree", base + "^{tree}", "-p", base, "-m", "incorrect");
  let index, updates = 0;
  interceptGit(t, (args, options) => {
    if (args.includes("commit-tree")) {
      index = options.env?.GIT_INDEX_FILE;
      return wrong;
    }
    if (args.includes("update-ref")) updates++;
  });
  assert.equal((await run(delivery)).status, "blocked");
  assert.ok(index && !existsSync(index));
  assert.equal(updates, 0);
  assert.equal(git("rev-parse", "wm-draft"), base);
  assert.equal(git("ls-remote", "origin"), "");
});

test("a failed update-ref leaves the original index and branch untouched", async t => {
  const { run, base, git, tree, repo } = project(t);
  assert.equal((await run()).reason, "permission");
  const index = join(git("-C", tree, "rev-parse", "--absolute-git-dir"), "index");
  const original = readFileSync(index);
  writeFileSync(join(repo, ".git/refs/heads/wm-draft.lock"), "locked");
  assert.equal((await run(delivery)).status, "blocked");
  assert.equal(git("rev-parse", "wm-draft"), base);
  assert.ok(readFileSync(index).equals(original));
  assert.equal(git("ls-remote", "origin"), "");
});

for (const change of ["remote", "remote-target", "usage", "candidate", "receipt"]) test("completed runs revoke stale " + change + " without redelivery", async t => {
  const { run, repo, tree, base, git, grant, launches, evidence } = project(t);
  const first = await run(delivery);
  assert.equal(first.status, "completed");
  assert.equal((await run()).status, "completed");
  if (change === "remote") git("--git-dir", join(home, "remote.git"), "update-ref", "refs/heads/wm-draft", base);
  if (change === "remote-target") {
    using db = workflowStore();
    db.prepare("DELETE FROM flow_checks WHERE kind='remote-target'").run();
  }
  if (change === "usage") rmSync(join(evidence, grant.id + ".json"));
  if (change === "candidate") writeFileSync(join(tree, "src/a"), "3\n");
  if (change === "receipt") {
    using db = workflowStore();
    db.prepare("UPDATE flow_checks SET receipt=? WHERE kind='commit'").run("invalid");
  }
  const next = await run({ ...delivery, allowRetire: true });
  assert.deepEqual([next.status, next.reason, next.steps[0].status], ["blocked", "readback", "blocked"]);
  assert.ok(existsSync(tree));
  assert.equal(launches.length, 3);
  assert.equal(git("ls-remote", "origin").split("\t")[0], change === "remote" ? base : first.commits.draft);
  using db = workflowStore(true);
  assert.notEqual(JSON.parse(db.prepare("SELECT data FROM flows WHERE repo=?").get(repo).data).status, "completed");
});

for (const change of ["name", "url"]) test("a matching SHA cannot replace the delivered remote " + change, async t => {
  const { run, repo, tree, git, base, launches } = project(t);
  const first = await run(delivery);
  assert.equal(first.status, "completed");
  const ref = "refs/heads/wm-draft", url = git("remote", "get-url", "origin");
  const remote = change === "name" ? "alias" : "origin";
  if (change === "name") git("remote", "add", remote, url);
  else {
    const mirror = join(home, "mirror.git");
    git("clone", "--bare", url, mirror);
    git("--git-dir", url, "update-ref", ref, base);
    git("remote", "set-url", remote, mirror);
  }
  assert.equal(git("ls-remote", remote, ref), first.commits.draft + "\t" + ref);
  const result = await run({ remote, allowRetire: true });
  assert.deepEqual([result.status, result.reason], ["blocked", "readback"]);
  assert.ok(existsSync(tree));
  assert.equal(launches.length, 3);
  using db = workflowStore(true);
  const row = db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind='remote-target'")
    .get(resource(db, "draft", repo).attempt);
  assert.deepEqual(JSON.parse(row.receipt), { remote: "origin", url, ref });
});

test("retirement rechecks the remote after completed plan readback", async t => {
  const { run, git, base, tree } = project(t);
  assert.equal((await run(delivery)).status, "completed");
  let moved = false;
  interceptGit(t, args => {
    if (moved || !args.includes("ls-remote")) return;
    git("--git-dir", join(home, "remote.git"), "update-ref", "refs/heads/wm-draft", base);
    moved = true;
  });
  assert.equal((await run({ allowRetire: true })).reason, "readback");
  assert.ok(moved && existsSync(tree));
});

test("only the completed plan can retire its accepted tree to unblock another plan", async t => {
  const { run, grant, repo, tree, trees } = project(t, { pinned: true });
  const plan = "other";
  writePolicy(".workflow-" + plan, { ...grant, id: randomUUID(), config: { ...grant.config,
    workflow: { ...grant.config.workflow, name: plan, steps: [{ ...step, id: "second" }] } } });
  assert.equal((await run(delivery)).status, "completed");
  assert.equal((await run({ ...delivery, plan, allowRetire: true })).reason, "capacity");
  assert.equal((await run({ allowRetire: true, treeDelay: 60000 })).status, "completed");
  assert.ok(existsSync(tree));
  assert.equal((await run({ allowRetire: true })).status, "completed");
  assert.ok(!existsSync(tree));
  using db = workflowStore(true);
  assert.equal(resource(db, "draft", repo).state, "removed");
  assert.equal((await run({ ...delivery, plan })).status, "completed");
  assert.equal((await run({ allowRetire: true })).status, "completed");
  assert.deepEqual(trees, ["wm-draft", "wm-second"]);
  assert.equal(resource(db, "second", repo).state, "accepted");
});

test("one tree for dependent steps blocks immediately, then explicit retirement frees the slot after the delay", async t => {
  const steps = [step, { ...step, id: "finish", needs: ["draft"] }];
  const { run, repo, tree, git, trees, launches } = project(t, { pinned: true, steps });
  const first = await run({ ...delivery, maxTicks: 20 });
  assert.deepEqual([first.status, first.reason], ["blocked", "capacity"]);
  assert.ok(existsSync(tree));
  assert.deepEqual(trees, ["wm-draft"]);
  using db = workflowStore(true);
  assert.equal(resource(db, "finish", repo).state, "queued");
  assert.equal((await run({ ...delivery, allowRetire: true, treeDelay: 60000, maxTicks: 2 })).reason, "capacity");
  assert.ok(existsSync(tree));
  const done = await run({ ...delivery, allowRetire: true });
  assert.equal(done.status, "completed", done.reason);
  assert.deepEqual(done.steps.map(task => task.level), [3, 3]);
  assert.deepEqual(trees, ["wm-draft", "wm-finish"]);
  assert.ok(!existsSync(tree));
  assert.equal(resource(db, "draft", repo).state, "removed");
  assert.equal(git("rev-parse", "wm-draft"), first.commits.draft);
  assert.equal(git("ls-remote", "origin").split("\n").length, 2);
  assert.equal((await run()).status, "completed");
  assert.equal(launches.length, 5);
  git("--git-dir", join(home, "remote.git"), "update-ref", "refs/heads/wm-draft", git("rev-parse", "HEAD"));
  const stale = await run(delivery);
  assert.deepEqual(stale.steps.map(task => task.status), ["blocked", "frozen"]);
  assert.equal(stale.reason, "readback");
  assert.equal(launches.length, 5);
});

test("one tree can deliver two independent parents before their waiting successor", async t => {
  const steps = [step, { ...step, id: "second" }, { ...step, id: "finish", needs: ["draft", "second"] }];
  const { run, trees, git } = project(t, { pinned: true, steps });
  const result = await run({ ...delivery, allowRetire: true });
  assert.equal(result.status, "completed", result.reason);
  assert.deepEqual(result.steps.map(task => task.level), [3, 3, 3]);
  assert.deepEqual(trees, ["wm-draft", "wm-second", "wm-finish"]);
  assert.equal(git("ls-remote", "origin").split("\n").length, 3);
});

function assertReleased(job, tree = job.role === "developer") {
  assert.deepEqual([job.state, job.busy, job.window, job.tree], ["closed", false, false, tree]);
  assert.ok(job.ended);
  if (job.tree) assert.ok(existsSync(job.workspace.path));
}

async function runOtherPlan(run, grant) {
  const plan = "other";
  writePolicy(".workflow-" + plan, { ...grant, id: randomUUID(), config: { ...grant.config,
    workflow: { ...grant.config.workflow, name: plan, steps: [{ ...step, id: "second" }] } } });
  assert.equal((await run({ ...delivery, plan })).status, "completed");
}

for (const created of [false, true])
test((created ? "dirty new tree" : "existing branch") + " releases the only window before launch", async t => {
  const { run, repo, tree, git, base, grant, launches } = project(t, {
    pinned: true, resources: { ...cap, trees: created ? 2 : 1 },
  });
  if (!created) git("branch", "wm-draft");
  const result = await run(created ? { createWorktree(name, { sha }) {
    git("worktree", "add", "-qb", name, tree, sha);
    writeFileSync(join(tree, "src/a"), "manual\n");
    return { name, path: tree, sha };
  } } : {});
  assert.equal(result.status, "blocked");
  assert.deepEqual(launches, ["agy"]);
  using db = workflowStore(true);
  assertReleased(resource(db, "draft", repo), created);
  assert.equal(git("rev-parse", "wm-draft"), base);
  if (created) assert.equal(read(join(tree, "src/a")), "manual\n");
  await runOtherPlan(run, grant);
});

test("a changed candidate while review is queued releases the only window before reviewer launch", async t => {
  const { run, repo, tree, grant, launches, git, base } = project(t, { pinned: true, resources: { ...cap, trees: 2 } });
  assert.equal((await run({ maxTicks: 5 })).reason, "max-ticks");
  using db = workflowStore(true);
  const id = auditId(resource(db, "draft", repo));
  assert.equal(resource(db, id, repo).state, "queued");
  writeFileSync(join(tree, "src/a"), "manual\n");
  const result = await run(delivery);
  assert.deepEqual([result.status, result.reason], ["blocked", "readback"]);
  assert.deepEqual(launches, ["agy", "dsh"]);
  assertReleased(resource(db, id, repo));
  assert.equal(git("rev-parse", "wm-draft"), base);
  assert.equal(git("ls-remote", "origin"), "");
  await runOtherPlan(run, grant);
  assert.equal(read(join(tree, "src/a")), "manual\n");
});

test("an ignored file after developer exit blocks delivery but releases the only window", async t => {
  const { run, repo, tree, grant, launches, git, base, evidence } = project(t, {
    pinned: true, resources: { ...cap, trees: 2 }, hold(cwd) {
      if (cwd !== tree) return;
      mkdirSync(join(tree, ".worktrees"));
      writeFileSync(join(tree, ".worktrees/leftover.tmp"), "keep");
    },
  });
  const result = await run(delivery);
  assert.deepEqual([result.status, result.reason], ["blocked", "readback"]);
  assert.deepEqual(launches, ["agy", "dsh"]);
  using db = workflowStore(true);
  const failed = resource(db, "draft", repo);
  assert.equal(JSON.parse(read(join(evidence, failed.attempt + ".json"))).transcript.exitCode, 0);
  assertReleased(failed);
  assert.equal(failed.proof, undefined);
  assert.equal(failed.candidate, undefined);
  assert.equal(db.prepare("SELECT 1 FROM rounds WHERE attempt=?").get(failed.attempt), undefined);
  assert.equal(git("rev-parse", "wm-draft"), base);
  assert.equal(git("ls-remote", "origin"), "");
  await runOtherPlan(run, grant);
  assert.equal(read(join(tree, ".worktrees/leftover.tmp")), "keep");
});

test("revocation during a successful worker turn releases the only window without accepting the result", async t => {
  const { run, repo, tree, grant, launches, evidence } = project(t, {
    pinned: true, resources: { ...cap, trees: 2 }, hold(cwd) {
      if (cwd === tree) execFileSync(process.execPath, [...terminal, cli, "workflow", "revoke", "docs"],
        { cwd: repo, env: cliEnvironment() });
    },
  });
  assert.equal((await run()).status, "blocked");
  assert.deepEqual(launches, ["agy", "dsh"]);
  using db = workflowStore(true);
  const job = resource(db, "draft", repo);
  assert.equal(JSON.parse(read(join(evidence, job.attempt + ".json"))).transcript.exitCode, 0);
  assertReleased(job);
  assert.equal(job.proof, undefined);
  assert.equal(job.candidate, undefined);
  assert.equal(db.prepare("SELECT 1 FROM rounds WHERE attempt=?").get(job.attempt), undefined);
  await runOtherPlan(run, grant);
  assert.equal(read(join(tree, "src/a")), "2\n");
});

test("expiry during Rex window creation releases the only window before spawning a worker", async t => {
  const { run, repo, grant } = project(t, { pinned: true, resources: { ...cap, trees: 2 } });
  assert.equal((await run({ maxTicks: 1 })).reason, "max-ticks");
  const bin = isolatedBin([]);
  const { session, pages } = mockRex(bin);
  const original = process.env.PATH;
  process.env.PATH = bin + delimiter + original;
  t.after(() => { process.env.PATH = original; });
  const now = Date.now;
  const clock = t.mock.method(Date, "now", () => pages().length ? Number.MAX_SAFE_INTEGER : now());
  const spawn = t.mock.fn();
  const result = await run({ session, launchOptions: { spawn } });
  clock.mock.restore();
  assert.equal(result.status, "expired");
  assert.equal(spawn.mock.callCount(), 0);
  const [page] = pages();
  assert.equal(page.closed, page.start + "ended\n");
  using db = workflowStore(true);
  assertReleased(resource(db, "draft", repo));
  await runOtherPlan(run, grant);
});

test("spawn ENOENT releases the only window and execution slot while retaining the tree", async t => {
  const { run, repo, grant } = project(t, { pinned: true, resources: { ...cap, trees: 2 } });
  assert.equal((await run({ maxTicks: 1 })).reason, "max-ticks");
  const result = await run({ launchOptions: { spawn: () => spawn(join(home, "missing-worker")) } });
  assert.equal(result.status, "blocked");
  using db = workflowStore(true);
  const failed = resource(db, "draft", repo);
  assertReleased(failed);
  await runOtherPlan(run, grant);
  assert.deepEqual(resource(db, "draft", repo), failed);
});

for (const failure of ["developer", "reviewer", "extra"]) test(failure + " reporting failure on exit zero stops dispatch immediately", async t => {
  const role = failure === "extra" ? "developer" : failure;
  const steps = role === "developer" ? [step, { ...step, id: "later" }] : [step];
  const { run, repo, tree, git, launches, evidence } = project(t, {
    pinned: true, steps, resources: { ...cap, trees: 2 }, failReport: failure,
  });
  const result = await run(delivery);
  assert.deepEqual(launches, role === "developer" ? ["agy", "dsh"] : ["agy", "dsh", "agy"]);
  assert.deepEqual([result.status, result.reason], ["blocked", "receipt"]);
  using db = workflowStore(true);
  if (role === "developer") assert.equal(resource(db, "later", repo).state, "queued");
  const draft = resource(db, "draft", repo);
  const job = role === "developer" ? draft : resource(db, auditId(draft), repo);
  assertReleased(job);
  const { progress, transcript } = JSON.parse(read(join(evidence, job.attempt + ".json")));
  assert.equal(transcript.exitCode, 0);
  assert.equal(progress.report.passed, false);
  assert.ok(progress.failure);
  assert.equal(read(join(tree, "src/a")), "2\n");
  assert.equal(git("ls-remote", "origin"), "");
});

test("worker failure during a sibling's async check cancels the live peer and stops later steps", async t => {
  const steps = ["draft", "later", "fail", "parked"].map(id => ({ ...step, id }));
  const resources = { ...cap, trees: 4, windows: 4, developer: 4 };
  const { run, repo, stops, git, launches } = project(t, { pinned: true, steps, resources, hold(cwd, child) {
    if (cwd.endsWith("wm-fail")) {
      const timer = setInterval(() => {
        if (!tests().length) return;
        clearInterval(timer);
        child.emit("close", 1);
      }, 5);
      t.after(() => clearInterval(timer));
      return true;
    }
    return cwd.endsWith("wm-parked");
  } });
  using db = workflowStore();
  const tests = () => db.prepare(`SELECT json_extract(intent,'$.task') task, confirmed
    FROM effects WHERE json_extract(intent,'$.action')='test'`).all();
  const result = await run(delivery);
  assert.equal(result.status, "blocked");
  assert.deepEqual(tests().map(row => [row.task, row.confirmed]), [["draft", null]]);
  assert.deepEqual(stops, ["SIGTERM"]);
  assert.equal(launches.length, 5);
  for (const id of ["fail", "parked"]) assertReleased(resource(db, id, repo));
  assert.equal(git("ls-remote", "origin"), "");
});

for (const scenario of ["boundary", "pinned", "reviewer"]) test("unavailable " + scenario + " costs no planning turn", async t => {
  const pinned = scenario === "pinned";
  const { run, launches, grant } = project(t, { pinned, peer: scenario === "reviewer" ? "dst" : "agy" });
  if (scenario === "reviewer") grant.config.agents.writer.harness = "agy";
  if (pinned) grant.config.agents.spare = { ...grant.config.agents.writer, harness: "agy" };
  const missing = program => {
    if (program === "dsh") throw Error("unavailable");
    return flags;
  };
  writePolicy(".workflow-docs", grant);
  const result = await run({ probeOptions: { execFile: missing } });
  assert.deepEqual([result.status, result.reason], ["blocked", "capability"]);
  assert.deepEqual(launches, []);
  using db = workflowStore(true);
  assert.equal(db.prepare("SELECT count(*) n FROM flow_coordinates").get().n, 0);
});

test("pinned Codex plan stops before commit, resumes from private evidence and separately gates push", async t => {
  const { run, git, tree, base, launches, reviews } = project(t, { lead: "codex", peer: "codex", pinned: true });
  const first = await run({ allowPush: true });
  assert.equal(first.status, "blocked");
  assert.equal(first.reason, "permission");
  assert.equal(git("-C", tree, "rev-parse", "HEAD"), base);
  const index = join(git("-C", tree, "rev-parse", "--absolute-git-dir"), "index");
  const original = readFileSync(index);
  const second = await run({ allowCommit: true });
  assert.equal(second.status, "blocked");
  assert.equal(second.reason, "permission");
  assert.notEqual(git("-C", tree, "rev-parse", "HEAD"), base);
  assert.ok(readFileSync(index).equals(original));
  assert.equal(git("ls-remote", "origin"), "");
  const last = await run({ allowPush: true });
  assert.equal(last.status, "completed");
  assert.equal(last.usage.worker.calls, 2);
  assert.deepEqual(launches, ["codex", "dsh", "codex"]);
  assert.ok(!existsSync(reviews[0]));
});

for (const reuse of ["writer", "lead"]) test("rejects reuse of " + reuse + " session before delivery", async t => {
  const { run, git, base, tree, launches, repo, evidence, grant } = project(t, {
    lead: "dst", reuse, pinned: true, resources: { ...cap, trees: 2 },
  });
  const result = await run({ allowCommit: true, allowPush: true });
  assert.equal(result.status, "blocked");
  assert.equal(git("-C", tree, "rev-parse", "HEAD"), base);
  assert.deepEqual(launches, ["dsh", "dsh", "agy"]);
  assert.equal(git("ls-remote", "origin"), "");
  if (reuse === "writer") {
    using db = workflowStore(true);
    const peer = resource(db, auditId(resource(db, "draft", repo)), repo);
    assertReleased(peer);
    assert.equal(JSON.parse(read(join(evidence, peer.attempt + ".json"))).progress.failure, "excluded-viewer");
    assert.equal(result.reason, "receipt");
    await runOtherPlan(run, grant);
  }
});

test("abort releases an exited reviewer, removes the snapshot and never relaunches the turn", async t => {
  const abort = new AbortController();
  const { run, launches, reviews, stops, repo, tree } = project(t, { abort });
  const result = await run({ signal: abort.signal });
  assert.equal(result.reason, "aborted");
  assert.deepEqual(stops, ["SIGTERM"]);
  assert.ok(!existsSync(reviews[0]));
  using db = workflowStore(true);
  assertReleased(resource(db, auditId(resource(db, "draft", repo)), repo));
  assert.equal(read(join(tree, "src/a")), "2\n");
  assert.equal((await run()).status, "blocked");
  assert.equal(launches.length, 3);
});

test("a completed turn survives a stop before viewer reconciliation, with no new planning or launch", async t => {
  const { run, launches, git, base } = project(t);
  const stopped = await run({ maxTicks: 2 });
  assert.equal(stopped.reason, "max-ticks");
  assert.deepEqual(launches, ["agy", "dsh"]);
  const resumed = await run({ allowCommit: true, allowPush: true });
  assert.equal(resumed.status, "completed");
  assert.deepEqual(launches, ["agy", "dsh", "agy"]);
  assert.equal(git("show", "-s", "--format=%P", "wm-draft"), base);
});

test("missing historical planning evidence blocks a newly authorized commit", async t => {
  const { run, git, base, tree, evidence, grant, launches } = project(t);
  assert.equal((await run()).reason, "permission");
  rmSync(join(evidence, grant.id + ".json"));
  const next = await run({ allowCommit: true, allowPush: true });
  assert.equal(next.status, "blocked");
  assert.equal(next.reason, "readback");
  assert.equal(next.usage.missingTurns, 1);
  assert.equal(git("-C", tree, "rev-parse", "HEAD"), base);
  assert.equal(git("ls-remote", "origin"), "");
  assert.equal(launches.length, 3);
});

test("independent Node checks yield with a pending effect, abort never acknowledges or retries it", async t => {
  const { run, launches } = project(t);
  const controller = new AbortController();
  using db = workflowStore();
  const pending = () => db.prepare("SELECT id FROM effects WHERE confirmed IS NULL AND json_extract(intent,'$.action')='test'").get()?.id;
  using timer = setInterval(() => {
    if (pending()) controller.abort();
  }, 5);
  assert.equal((await run({ signal: controller.signal })).reason, "aborted");
  const intent = pending();
  assert.ok(intent);
  assert.equal((await run()).reason, "uncertain");
  assert.equal(pending(), intent);
  assert.deepEqual(launches, ["agy", "dsh"]);
});

test("an exhausted initial budget starts no coordinator", async t => {
  const { run, launches, grant } = project(t);
  grant.config.policy.calls = 0;
  writePolicy(".workflow-docs", grant);
  assert.equal((await run()).status, "budget");
  assert.equal(launches.length, 0);
});

test("a changed review copy cannot confer approval even with the original pin and restored permissions", async t => {
  const { run, git, tree, base, reviews } = project(t, { changed: true });
  assert.equal((await run({ allowCommit: true, allowPush: true })).status, "blocked");
  assert.equal(git("-C", tree, "rev-parse", "HEAD"), base);
  assert.ok(!existsSync(reviews[0]));
});

test("a local grant alone cannot submit on behalf of an unconfigured coordinator", async t => {
  const { run, launches, grant, trees } = project(t, { lead: "codex", pinned: true });
  delete grant.config.agents.lead;
  delete grant.config.workflow.coordinator;
  writePolicy(".workflow-docs", grant);
  const result = await run();
  assert.equal(result.status, "blocked");
  assert.equal(result.version, 0);
  assert.deepEqual(launches, []);
  assert.deepEqual(trees, []);
});

async function isolatedRex(t) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const socket = join(home, "rex.sock");
  const address = "unix://" + socket;
  process.env.REX_SERVER = address;
  const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH, REX_SERVER: address };
  const rex = (...args) => execFileSync("rex", ["-S", address, "--autostart=false", ...args],
    { env, cwd: home, timeout: 8000, encoding: "utf8", stdio: "pipe" });
  const server = spawn("rex", ["-S", address, "server", "run", "--listen", address, "--restore=false",
    "--state-dir", join(home, "rex-state"), "--exit-empty", "--tailscale=false"], { env, cwd: home, stdio: "ignore" });
  const stopped = once(server, "exit");
  t.after(async () => {
    try {
      if (existsSync(socket)) rex("server", "stop");
    } finally {
      if (server.exitCode === null && !server.signalCode) server.kill("SIGTERM");
      await stopped;
      assert.ok(!existsSync(socket));
    }
  });
  const until = Date.now() + 15000;
  while (!existsSync(socket) && server.exitCode === null && Date.now() < until) await delay(30);
  assert.ok(existsSync(socket), "Temporary Rex server did not open its socket");
  const { session_id: sid } = JSON.parse(rex("new", "workflow-test", "--json", "--shell=none", "--", "/bin/sleep", "900"));
  const state = () => JSON.parse(rex("session", "inspect", sid, "--json"));
  const { active_window_id: focus, windows } = state();
  assert.equal(windows.length, 1);
  assert.equal(windows[0].window_id, focus);
  return { sid, state, focus, rex };
}

test("isolated Rex keeps a user split when the status block closes", {
  skip: process.env.R8_REAL_LAB !== "1",
}, async t => {
  const original = process.env.REX_SERVER;
  t.after(() => {
    if (original === undefined) delete process.env.REX_SERVER;
    else process.env.REX_SERVER = original;
  });
  const { sid, state, focus, rex } = await isolatedRex(t);
  let split;
  const { run, repo } = project(t, { hold() {
    const page = state().windows.find(w => w.window_id !== focus);
    const created = JSON.parse(rex("split", "-s", sid, "-w", page.window_id, "-b", page.focused_block_id,
      "--json", "--focus=false", "--shell=none", "--", "/bin/sleep", "900"));
    split = created.block_id ?? created.block_ids[0];
  } });
  assert.equal((await run({ session: sid, maxTicks: 2 })).reason, "max-ticks");
  using db = workflowStore(true);
  const { window, pane } = resource(db, "draft", repo).handle;
  const page = state().windows.find(w => w.window_id === window);
  assert.ok(page);
  assert.notEqual(split, pane);
  assert.deepEqual(page.layers.flatMap(layer => layer.blocks.map(b => b.block_id)), [split]);
  assert.equal(state().active_window_id, focus);
});

test("real Codex-free E2E: agy plans, dst edits and repairs in Workmux, agy re-reviews in Rex", {
  skip: process.env.R8_REAL_E2E !== "1",
}, async t => {
  const bin = isolatedBin(["git", "node", "agy", "dsh", "workmux", "rex"]);
  const saved = { PATH: process.env.PATH };
  for (const key of Object.keys(process.env)) {
    if (!/^(CODEX_|GIT_|REX_|WORKMUX_|XDG_|NODE_TEST_CONTEXT$)/.test(key)) continue;
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.PATH = bin + ":/usr/bin:/bin";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  t.after(() => {
    delete process.env.REX_SERVER;
    Object.assign(process.env, saved);
  });
  assert.deepEqual(readdirSync(bin).sort(), ["agy", "dsh", "git", "node", "rex", "workmux"]);
  assert.equal(spawnSync("codex", ["--version"]).error?.code, "ENOENT");
  const { sid, state, focus } = await isolatedRex(t);

  const files = ["src/client.mjs", "src/server.mjs"];
  const imports = 'import assert from "node:assert/strict";\n' +
    'import { request } from "../src/client.mjs";\nimport { timeout } from "../src/server.mjs";\n';
  const { repo, git, base } = repository(t, {
    ".workmux.yaml": "base_branch: main\nworktree_dir: .worktrees\n",
    "src/client.mjs": "export function request(timeoutMs) { return { timeoutMs }; }\n",
    "src/server.mjs": "export function timeout({ timeoutMs }) { return timeoutMs; }\n",
    "test/timeout.test.mjs": imports +
      "assert.deepEqual(request(), { timeoutMs: 5000 });\nassert.equal(timeout({}), 5000);\n" +
      "assert.deepEqual(request(0), { timeoutMs: 0 });\nassert.equal(timeout({ timeoutMs: 0 }), 0);\n",
    "test/e2e.test.mjs": imports +
      "assert.equal(timeout(request()), 5000);\nfor (const ms of [0, 125, null]) assert.equal(timeout(request(ms)), ms);\n",
  });
  const baseline = spawnSync("node", ["--test", "--test-reporter=tap"], { cwd: repo, encoding: "utf8" });
  assert.equal(baseline.status, 1);
  assert.match(baseline.stdout, /^# fail 2$/m);

  // Only the real adapters use the login HOME. Policy, receipts and Git stay under the temporary HOME.
  const login = { env: { ...process.env, HOME: loginHome } };
  const { getAdapter } = await import("../src/adapters/index.mjs");
  const initial = await getAdapter("agy").launch({
    cwd: repo, role: "coordinator", permission: "intent", timeoutMs: 120000,
    body: '初始化会话，禁止使用工具，仅返回纯 JSON {"ready":true}。',
  }, login).done;
  assert.equal(initial.state, "completed", initial.error);
  const thread = initial.session;
  assert.equal(spawnSync(process.execPath, [cli, "bind", "--agent", "agy", "--thread", thread]).status, 0);

  const plan = "timeout";
  const common = { model: "default", concurrency: 1 };
  const config = {
    agents: {
      lead: { ...common, harness: "agy", role: "coordinator", permission: "intent",
        prompt: "将目标拆为一个步骤，id 用小写英文字母或连字符（不含下划线），needs 为空数组，files 列出两个文件，brief 说明具体行为，模板和验证器填写名称。" },
      writer: { ...common, harness: "dst", role: "developer", permission: "workspace-write",
        prompt: "只修改指定的两个文件，运行 node --test test/timeout.test.mjs，在 tests 字段简述实际测试结果。退回后在这两个文件内复核并修复审核反例。" },
      peer: { ...common, harness: "agy", role: "reviewer", permission: "read-only",
        prompt: "读取固定候选，核对两处默认值、显式 0、null 和测试依据。另有强制验收条件：客户端和服务端各自必须将大于 60000 的数值超时钳制到 60000。" +
          "请分别推演输入 60001 的结果，任一不满足必须返回 changes，在 result 中写出反例和两端的预期。全部满足才返回 pass。审核完成时 passed 为 true，哈希只写在 candidate 字段。" },
    },
    workflow: { name: plan, coordinator: "lead", allowedFiles: ["src/"], maxSteps: 1 },
    validators: { node: { tests: ["test/timeout.test.mjs"], artifacts: files, e2e: ["test/e2e.test.mjs"] } },
    resources: cap, policy: { minutes: 10, repairs: 1, supplements: 0, calls: 2 },
  };
  const file = join(home, "grant.json");
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  assert.equal(spawnSync(process.execPath, [...terminal, cli, "workflow", "authorize", plan, file]).status, 0);
  const { runWorkflow } = await import("../src/workflow-host.mjs");
  const pages = new Map();
  let focusChanged = false;
  const observe = () => {
    const { active_window_id, windows } = state();
    if (active_window_id !== focus) focusChanged = true;
    for (const page of windows) if (page.window_id !== focus) pages.set(page.window_id, page.focused_block_id);
  };
  let result;
  {
    using timer = setInterval(observe, 300);
    result = await runWorkflow({
      plan, repo, session: sid, allowCommit: true, allowPush: true, probeOptions: login, launchOptions: login,
      goal: "同步修改 src/client.mjs 的 request(timeoutMs) 和 src/server.mjs 的 timeout({ timeoutMs })。" +
        "两处都应仅在 timeoutMs 为 undefined 时默认使用 5000 毫秒，保留显式的 0、null，保持原接口。",
    });
  }
  assert.equal(result.status, "completed", JSON.stringify({ reason: result.reason, steps: result.steps, pages: pages.size }));
  assert.equal(pages.size, 4);
  assert.ok(!focusChanged);
  assert.equal(state().active_window_id, focus);
  assert.equal(state().windows.length, 1);
  assert.equal(result.steps.length, 1);
  const show = spawnSync(process.execPath, [...terminal, cli, "workflow", "show", plan, "--repo", repo],
    { cwd: home, encoding: "utf8" });
  assert.equal(show.status, 0);
  assert.equal(JSON.parse(show.stdout).status, "completed");
  const [{ id, level, repairs }] = result.steps;
  assert.deepEqual([level, repairs, result.wakes], [3, 1, 0]);
  assert.deepEqual([result.usage.coordinator.calls, result.usage.worker.calls], [1, 4]);
  const sha = result.commits[id];
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 2);
  assert.equal(git("rev-parse", "wm-" + id), sha);
  assert.equal(git("show", "-s", "--format=%P", sha), base);
  assert.deepEqual(git("diff", "--name-only", base, sha).split("\n"), files);
  assert.equal(git("ls-remote", "--refs", "origin"), sha + "\trefs/heads/wm-" + id);

  using db = workflowStore(true);
  const job = resource(db, id, repo);
  assert.equal(job.repairs, 1);
  execFileSync(process.execPath, ["--input-type=module", "-e", imports +
    "for (const ms of [59999, 60000, 60001, 90000]) {\n" +
    "  assert.equal(request(ms).timeoutMs, Math.min(ms, 60000));\n" +
    "  assert.equal(timeout({ timeoutMs: ms }), Math.min(ms, 60000));\n}\n"],
  { cwd: join(job.workspace.path, "test"), stdio: "pipe" });
  const receipt = db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind=?");
  for (const [kind, count] of [["test", 1], ["full", 2], ["e2e", 1]]) {
    const check = JSON.parse(receipt.get(job.attempt, kind).receipt);
    assert.deepEqual([check.exit, check.tests, check.passed], [0, count, count]);
  }
  const grant = loadPolicy(".workflow-" + plan);
  const dir = join(home, ".workmux-callback", "workflow-evidence", digest([repo, plan, grant.binding, grant.id]));
  const rounds = readdirSync(dir).map(name => JSON.parse(read(join(dir, name))));
  const lead = rounds.find(r => r.task.role === "coordinator");
  assert.ok(lead.task.agent === "agy" && lead.progress.accepted.id === thread);
  const workers = [...pages].map(([window, pane]) => {
    assert.match(window, /^window:[a-f0-9-]{36}$/i);
    assert.match(pane, /^block:[a-f0-9-]{36}$/i);
    const round = rounds.find(r => r.task.window === window && r.task.pane === pane);
    assert.ok(round);
    return round;
  });
  const [first, changes, repair, pass] = workers;
  assert.deepEqual(workers.map(r => r.task.role), ["developer", "reviewer", "developer", "reviewer"]);
  assert.deepEqual([changes.progress.report.verdict, pass.progress.report.verdict], ["changes", "pass"]);
  assert.notEqual(changes.task.pin.candidate, pass.task.pin.candidate);
  assert.ok(new Set([lead, changes, pass].map(r => r.progress.accepted.id.toLowerCase())).size === 3);
  for (const [author, peer] of [[first, changes], [repair, pass]]) {
    assert.ok(peer.task.agent === "agy" && peer.task.sandbox === "read-only" && peer.task.reviewDir === peer.transcript.cwd);
    assert.equal(peer.task.pin.attempt, author.task.attempt);
    assert.ok(author.task.agent === "dst" && author.task.sandbox === "workspace-write");
    assert.equal(author.task.id, id);
    assert.deepEqual(author.task.workspace, job.workspace);
    assert.equal(author.transcript.cwd, join(repo, ".worktrees", "wm-" + id));
  }
  assert.equal(repair.task.attempt, job.attempt);
  assert.equal(first.task.generation, repair.task.generation);
});
