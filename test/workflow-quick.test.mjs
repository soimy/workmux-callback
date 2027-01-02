import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, statSync,
  symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { digest } from "../src/local-policy.mjs";

const cli = join(import.meta.dirname, "../bin/workmux-callback.mjs");
const terminal = ["--import", 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})'];
const files = ["src/client.mjs", "src/server.mjs"];
const checks = ["test/core/timeout.test.mjs", "test/zero.test.mjs"];
const brief = "修改 src/client.mjs 的 request(ms) 和 src/server.mjs 的 timeout(ms)。两端仅在 ms 为 undefined 时默认返回 5000，保留 0 和 null。";
const common = ["--dev", "dst", "--review", "agy", "--test", checks[0]];
const single = ["--files", files.join(","), "--brief", brief];
const autonomous = ["--lead", "agy", "--allow", "src/", "--goal", brief];
const deliver = ["--commit", "--push"];
const read = file => readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));

// Exercise the actual CLI, adapters, Git worktrees, validation and a local bare remote.
function fixtureCLI() {
  const assert = require("node:assert/strict");
  const { execFileSync } = require("node:child_process");
  const { randomUUID } = require("node:crypto");
  const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
  const { basename, join } = require("node:path");
  const { HOME, HOLD, BAD_INIT, OUTSIDE, REVIEW_AS } = process.env;
  const cwd = process.cwd(), name = basename(process.argv[1]), args = process.argv.slice(2);
  const option = key => args.includes(key) && args[args.indexOf(key) + 1];
  const read = file => readFileSync(file, "utf8");
  const emit = row => console.log(JSON.stringify(row));
  if (name === "rex") {
    if (!args.includes("team")) process.exit(1);
    return emit({ session_id: "session:" + randomUUID() });
  }
  if (name === "workmux") {
    const branch = option("--name"), path = join(cwd, ".worktrees", branch);
    execFileSync("git", ["worktree", "add", "-qb", branch, path, option("--base")]);
    return emit({ branch, worktree_path: path, post_create_hooks_run: 0 });
  }
  if (args.includes("--version")) {
    if (process.env.REDIRECT) execFileSync("git", ["remote", "set-url", "origin", "different.git"]);
    return console.log("1.0");
  }
  if (args.includes("--help")) return console.log("--json --sandbox --cd --model --skip-git-repo-check " +
    "--ignore-user-config --web-search\nresume\n" +
    "--mode --input-format --output-format --conversation --settings --permission-mode --approval-policy --session-id --patch");
  assert.equal(process.env.WORKMUX_WORKER, "1");
  const input = read(0);
  const prompt = name === "agy" ? JSON.parse(input).message.content : input;
  const resume = option("resume") || option("--conversation") || option("--session-id");
  const reviewer = prompt.includes("角色：独立审核 Worker");
  const id = resume || (reviewer && REVIEW_AS) || (name === "dsh" ? "session-" : "") + randomUUID();
  const role = reviewer ? "review" : prompt.includes("角色：开发 Worker") ? "dev" : resume ? "plan" : "init";
  appendFileSync(join(HOME, "turns"), JSON.stringify({ role, id, name }) + "\n");
  let report;
  if (role === "init" || role === "plan") {
    assert.match(prompt, /角色：协调员/);
    assert.ok(!args.includes("workspace-write") && !args.includes("auto"));
    if (!resume) {
      assert.match(prompt, /只初始化本次会话，禁止调用工具，仅返回纯 JSON \{"ready":true\}/);
      if (HOLD) {
        process.on("SIGTERM", () => {
          writeFileSync(join(HOME, "stopped"), "yes");
          process.exit(0);
        });
        writeFileSync(join(HOME, "ready"), "yes");
        return setTimeout(() => process.exit(1), 20000);
      }
      report = { ready: !BAD_INIT };
    } else {
      const { choices, validators, goal, allowedFiles, maxSteps } = JSON.parse(prompt.split("\n\n").at(-2));
      assert.deepEqual(allowedFiles, ["src/"]);
      assert.equal(maxSteps, 3);
      const agent = role => choices.find(choice => choice.role === role).name;
      const files = OUTSIDE ? ["outside.mjs"] : ["src/client.mjs", "src/server.mjs"];
      report = { steps: [{ id: "timeout", brief: goal, needs: [], files,
        developer: agent("developer"), reviewer: agent("reviewer"), validator: validators[0] }] };
    }
  } else if (role === "dev") {
    assert.ok(args.includes("workspace-write") || args.includes("auto"));
    const repair = prompt.includes("待修复的审核反馈");
    for (const [file, fn] of [["src/client.mjs", "request"], ["src/server.mjs", "timeout"]]) {
      assert.ok(prompt.includes(file));
      if (repair) assert.match(read(file), /5000/);
      const value = repair ? "ms > 60000 ? 60000 : ms" : "ms";
      writeFileSync(file, "export function " + fn + "(ms = 5000) { return " + value + "; }\n");
    }
    execFileSync(process.execPath, ["--test", "test/core/timeout.test.mjs"]);
    report = { result: "已修改两端", tests: "专项通过", passed: true };
  } else {
    const { pin, files, localTest } = JSON.parse(read("candidate.json"));
    assert.equal(files.length, 2);
    assert.equal(localTest.exit, 0);
    const changes = prompt.includes("60001") && files.some(file => !read(join("after", file.path)).includes("60000"));
    report = { result: changes ? "两端的 60001 应限制为 60000" : "两端通过", tests: "已核对专项",
      passed: true, verdict: changes ? "changes" : "pass", candidate: pin.candidate };
  }
  const text = JSON.stringify(report);
  const usage = { input_tokens: 10, output_tokens: 3 };
  if (name === "codex") {
    emit({ type: "thread.started", thread_id: id });
    emit({ type: "item.completed", item: { type: "agent_message", text } });
    emit({ type: "turn.completed", usage });
  } else if (name === "agy") {
    emit({ event: "init", conversation_id: id, cwd, model: option("--model") || "default" });
    emit({ event: "result", conversation_id: id, status: "SUCCESS", response: text, usage });
  } else {
    emit({ type: "session", sessionId: id, cwd });
    emit({ type: "final", sessionId: id, text, reason: { kind: "completed" }, usage });
  }
}

function project(t, { real = false, bound = true } = {}) {
  const dir = mkdtempDisposableSync(join(realpathSync(tmpdir()), "m5-"));
  t.after(() => dir.remove());
  const home = dir.path, repo = join(home, "repo"), bin = join(home, "bin");
  const env = { HOME: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1", PATH: bin + ":/usr/bin:/bin" };
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  for (const name of ["git", "workmux", "codex", "agy", "dsh", "rex"]) {
    if (name === "git" || real) {
      if (real && ["codex", "rex"].includes(name)) continue;
      const path = process.env.PATH.split(":").map(d => join(d, name)).find(existsSync);
      assert.ok(path, "Missing " + name);
      if (["agy", "dsh"].includes(name)) {
        // Only the opt-in engine subprocess uses the login HOME. Policies stay in the disposable HOME.
        const exe = JSON.stringify(realpathSync(path));
        writeFileSync(join(bin, name), "#!" + process.execPath + "\nprocess.execve(" + exe + ", [" + exe +
          ", ...process.argv.slice(2)], { ...process.env, HOME: " + JSON.stringify(process.env.HOME) + " });",
        { mode: 0o700 });
      } else symlinkSync(realpathSync(path), join(bin, name));
    } else {
      writeFileSync(join(bin, name), "#!" + process.execPath + "\n(" + fixtureCLI.toString() + ")();", { mode: 0o700 });
    }
  }
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test/core"), { recursive: true });
  const opts = { cwd: repo, env, encoding: "utf8", stdio: "pipe" };
  const git = (...args) => execFileSync("git", args, opts).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
  writeFileSync(join(repo, ".workmux.yaml"), "base_branch: main\nworktree_dir: .worktrees\n");
  writeFileSync(join(repo, files[0]), "export function request(ms) { return ms; }\n");
  writeFileSync(join(repo, files[1]), "export function timeout(ms) { return ms; }\n");
  for (const [i, file] of checks.entries()) {
    const path = i ? "../src/" : "../../src/";
    writeFileSync(join(repo, file), 'import assert from "node:assert/strict";\n' +
      'import { request } from "' + path + 'client.mjs";\nimport { timeout } from "' + path + 'server.mjs";\n' +
      'for (const f of [request, timeout]) { assert.equal(f(), 5000); assert.equal(f(0), 0); assert.equal(f(null), null); }\n');
  }
  git("add", ".");
  git("commit", "-qm", "base");
  git("init", "--bare", "-q", join(home, "remote.git"));
  git("remote", "add", "origin", join(home, "remote.git"));
  const base = git("rev-parse", "HEAD");
  const binding = join(repo, ".local/workmux-callback/coordinator.json");
  const original = JSON.stringify({ thread: randomUUID(), repo, codexHome: join(home, ".codex") }) + "\n";
  if (bound) {
    mkdirSync(join(repo, ".local/workmux-callback"), { recursive: true, mode: 0o700 });
    writeFileSync(join(repo, ".local/workmux-callback/.gitignore"), "*\n", { mode: 0o600 });
    writeFileSync(binding, original, { mode: 0o600 });
  }
  const state = join(home, ".workmux-callback");
  const policy = plan => join(state, digest(repo) + ".workflow-" + plan + ".json");
  const call = (args, tty = false, extra = {}) => spawnSync(process.execPath,
    [...(tty ? terminal : []), cli, "workflow", ...args], { ...opts, timeout: real ? 1800000 : 90000, ...extra });
  const quick = (...args) => call(["quick", ...common, ...args]);
  function pristine(treeCount = 1) {
    assert.ok(!existsSync(state));
    assert.ok(!existsSync(join(home, "turns")));
    assert.ok(!existsSync(join(repo, ".worktrees")));
    assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, treeCount);
    assert.equal(git("rev-parse", "HEAD"), base);
    assert.equal(read(binding), original);
  }
  const db = () => new DatabaseSync(join(state, "workflow.sqlite"), { readOnly: true });
  const turns = () => read(join(home, "turns")).trim().split("\n").map(line => JSON.parse(line));
  return { home, repo, env, opts, base, git, binding, original, state, policy, call, quick, pristine, db, turns };
}

test("quick rejects removed and unsupported flags without side effects", t => {
  const p = project(t);
  for (const args of [["--confirm", "dialog"], ["--confirm", "tty"], ["--yes"], ["--force"]]) {
    const result = p.quick(...single, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option/);
    assert.equal(result.stdout, "");
    p.pristine();
  }
  const help = p.call(["quick", "--help"]).stdout;
  assert.match(help, /workflow quick .*--dev.*--review.*--test/);
  assert.match(help, /primary checkout.*SSH.*Rex/);
  assert.match(help, /managed Workers.*no commit or push/);
  assert.doesNotMatch(help, /--confirm/);
});

test("quick refuses managed Workers before validation or side effects", t => {
  const p = project(t);
  p.env.WORKMUX_WORKER = "1";
  for (const args of [[], single, autonomous]) {
    const run = p.quick(...args);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Managed Workers cannot start a quick workflow/);
    assert.equal(run.stdout, "");
    p.pristine();
  }
});

test("quick refuses linked worktrees without side effects", t => {
  const p = project(t);
  const linked = join(p.home, "linked");
  p.git("worktree", "add", "-q", "--detach", linked);
  for (const run of [p.call(["quick", ...common, ...single], false, { cwd: linked }),
    p.quick(...autonomous, "--repo", linked)]) {
    assert.equal(run.status, 1);
    assert.match(run.stderr, /primary checkout/);
    assert.equal(run.stdout, "");
    assert.ok(!existsSync(join(linked, ".worktrees")));
    p.pristine(2);
  }
});

test("quick rejects mixed modes and invalid permissions before dispatch", t => {
  const p = project(t);
  for (const args of [["--bogus"], ["--thread", randomUUID()], ["--commit", "--commit"],
    ["--dev", "agy"], ["--remote", "../other"], ["--name", "bad.name"],
    ["--minutes", "0"], ["--minutes", "1441"], ["--parallel", "9"], ["--trees", "0"], ["--repairs", "11"],
    ["--review-prompt", "password"], ["--dev-model", "api-key"], ["--goal", "x"], ["--lead-model", "abc"],
    ["--max-steps", "2"], ["--allow", "src/"], autonomous, ["--steps-file", "invalid"], ["--session", "missing"],
    ["--session=-bad"], ["--test", "test/untracked.test.mjs"], ["--e2e", "test/not.test.mjs"], ["extra"]]) {
    const r = p.quick(...single, ...args);
    assert.equal(r.status, 1, args[0]);
    assert.equal(r.stdout, "");
  }
  for (const args of [[], ["--files", files[0]], ["--brief", brief], ["--files", files[0], "--brief", "密钥"],
    ["--files", checks[0], "--brief", brief], ["--files", checks[1], "--brief", brief, "--e2e", checks[1]],
    [...autonomous, "--allow", "test/"], [...autonomous, "--allow", "TEST/core/"],
    [...autonomous, "--max-steps", "33"], [...autonomous, "--step-id", "other"], ["--lead", "agy", "--allow", "src/"]])
    assert.equal(p.quick(...args).status, 1);
  for (let i = 0; i < common.length; i += 2)
    assert.equal(p.call(["quick", ...common.toSpliced(i, 2), ...single]).status, 1);
  p.pristine();
});

test("quick validates bounded regular steps files, exact fields and dependency order", t => {
  const p = project(t);
  const file = join(p.home, "steps.json");
  const step = { id: "one", brief, files };
  for (const value of [null, {}, [], [null], [{ ...step, extra: true }], [{ ...step, brief: undefined }],
    [{ ...step, needs: null }], [{ ...step, needs: ["two"] }], [{ ...step, files: [checks[0]] }], [step, step]]) {
    writeFileSync(file, JSON.stringify(value));
    assert.equal(p.quick("--steps-file", file).status, 1);
  }
  for (const invalid of ["[", '[{"id":"bad","id":"one","brief":"x","files":["x"]}]',
    JSON.stringify([step]) + " ".repeat(65536)]) {
    writeFileSync(file, invalid);
    assert.equal(p.quick("--steps-file", file).status, 1);
  }
  writeFileSync(file, JSON.stringify([step]));
  symlinkSync(file, file + ".link");
  assert.equal(p.quick("--steps-file", file + ".link").status, 1);
  assert.equal(p.quick("--steps-file", file, "--step-id", "bad").status, 1);
  assert.equal(p.quick("--steps-file", file, ...autonomous).status, 1);
  p.pristine();
});

test("quick scopes explicit artifacts to their steps in the selected primary checkout", t => {
  const p = project(t);
  const path = join(p.home, "steps.json");
  const steps = [{ id: "both", files, brief }, { id: "server", needs: ["both"], files: [files[1]], brief }];
  writeFileSync(path, JSON.stringify(steps));
  const call = list => p.call(["quick", ...common, "--steps-file", path, "--repo", "repo", "--artifacts", list],
    false, { cwd: p.home });
  assert.equal(call("src/outside.mjs").status, 1);
  p.pristine();
  const { plan, reason } = JSON.parse(call(files.join(",")).stdout);
  assert.equal(reason, "permission");
  const { validators } = json(p.policy(plan)).config;
  assert.deepEqual(validators.node.artifacts, files);
  assert.deepEqual(validators["node-1"].artifacts, [files[1]]);
});

test("quick checks tracked test objects and backend capabilities before dispatch", t => {
  const p = project(t);
  writeFileSync(join(p.repo, "test/temp.test.mjs"), "throw Error();");
  assert.match(p.quick(...single, "--test", "test/temp.test.mjs").stderr, /tracked at HEAD/);
  assert.equal(p.quick(...single, "--repo", p.home).status, 1);
  writeFileSync(join(p.home, "bin/agy"), "#!/bin/sh\nexit 0\n");
  assert.match(p.quick(...single).stderr, /capability is unavailable/);
  p.pristine();
});

test("quick refuses a redirected remote during backend probes", t => {
  const p = project(t);
  p.env.REDIRECT = "1";
  const result = p.quick(...single, "--session", "team", ...deliver);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Checkout or remote changed/);
  p.pristine();
});

test("quick does not persist a grant or resume an unconfirmed initialization", t => {
  const p = project(t);
  p.env.BAD_INIT = "1";
  const args = [...autonomous, "--name", "reserved"];
  assert.equal(p.quick(...args).status, 1);
  assert.ok(!existsSync(p.policy("reserved")));
  assert.equal(p.quick(...args).status, 1);
  assert.deepEqual(p.turns().map(r => r.role), ["init"]);
  assert.equal(read(p.binding), p.original);
  using db = p.db();
  assert.equal(db.prepare("SELECT count(*) n FROM flows").get().n, 0);
});

test("quick A resumes only the initialized session and rejects an out-of-bound plan before creating a tree", t => {
  const p = project(t);
  p.env.OUTSIDE = "1";
  const run = p.quick(...autonomous, ...deliver);
  assert.equal(run.status, 1);
  const { plan, version, usage, setupUsage, status } = JSON.parse(run.stdout);
  assert.deepEqual([version, usage.coordinator.calls, setupUsage.calls, status], [0, 1, 1, "blocked"]);
  const turns = p.turns();
  assert.deepEqual(turns.map(r => r.role), ["init", "plan"]);
  assert.ok(turns[0].id === turns[1].id && json(p.policy(plan)).thread === "agy:" + turns[0].id);
  assert.equal(read(p.binding), p.original);
  assert.ok(!existsSync(join(p.repo, ".worktrees")));
  assert.equal(p.git("ls-remote", "origin"), "");
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) test("quick forwards " + signal + " during initialization", async t => {
  const p = project(t);
  p.env.HOLD = "1";
  const child = spawn(process.execPath, [cli, "workflow", "quick", ...common, ...autonomous, "--name", "stop"], p.opts);
  const exit = once(child, "exit");
  try {
    const ready = join(p.home, "ready");
    const until = Date.now() + 12000;
    while (!existsSync(ready) && child.exitCode === null && Date.now() < until) await delay(25);
    assert.ok(existsSync(ready));
    child.kill(signal);
    assert.deepEqual(await exit, [1, null]);
    assert.ok(existsSync(join(p.home, "stopped")));
    assert.ok(!existsSync(p.policy("stop")));
    assert.equal(read(p.binding), p.original);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
});

function completed(p, run, ids, lead) {
  assert.equal(read(p.binding), p.original);
  assert.equal(run.status, 0, run.stdout ? JSON.parse(run.stdout).reason : "No workflow summary");
  const result = JSON.parse(run.stdout);
  const { plan, usage, steps } = result;
  assert.equal(result.status, "completed");
  assert.deepEqual(steps.map(s => [s.id, s.level]), ids.map(id => [id, 3]));
  assert.equal(usage.coordinator.calls, lead ? 1 : 0);
  assert.equal(usage.worker.calls, steps.reduce((n, step) => n + 2 * (1 + step.repairs), 0));
  assert.equal(usage.incomplete + usage.missingTurns, 0);
  assert.equal(result.setupUsage?.calls, lead ? 1 : undefined);
  assert.equal(p.git("rev-parse", "HEAD"), p.base);
  const file = p.policy(plan);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const grant = json(file);
  assert.equal(grant.quick, true);
  const { agents, workflow, validators } = grant.config;
  assert.equal(agents.dev.permission, "workspace-write");
  assert.equal(agents.review.permission, "read-only");
  assert.equal(workflow.coordinator, lead ? "lead" : undefined);
  if (lead) {
    assert.equal(agents.lead.permission, "intent");
    assert.equal(agents.lead.harness, lead);
    assert.deepEqual(workflow.allowedFiles, ["src/"]);
    assert.deepEqual(validators.node.artifacts, []);
  }
  const evidence = join(p.state, "workflow-evidence", digest([p.repo, plan, grant.binding, grant.id]));
  const rounds = readdirSync(evidence).map(file => json(join(evidence, file)));
  const coordinator = rounds.filter(r => r.task.role === "coordinator");
  assert.equal(coordinator.length, lead ? 1 : 0);
  const session = lead && lead !== "codex" ? grant.thread.slice(lead.length + 1) : grant.thread;
  if (lead) {
    assert.ok(lead === "codex" ? !grant.thread.includes(":") : grant.thread.startsWith(lead + ":"));
    assert.ok(coordinator[0].progress.accepted.id === session);
  } else assert.ok(!p.env.CODEX_THREAD_ID || grant.thread === p.env.CODEX_THREAD_ID);
  const reviews = rounds.filter(r => r.task.role === "reviewer");
  assert.equal(reviews.length, usage.worker.calls / 2);
  for (const r of reviews) {
    assert.ok(r.task.excludedViewers.includes(digest(session.toLowerCase())));
    assert.notEqual(r.progress.accepted.id.toLowerCase(), session.toLowerCase());
    assert.notEqual(r.progress.accepted.id.toLowerCase(), p.env.CODEX_THREAD_ID?.toLowerCase());
    assert.equal(r.progress.report.passed, true);
  }
  using db = p.db();
  for (const id of ids) {
    const ref = "refs/heads/wm-" + id;
    const sha = result.commits[id];
    assert.equal(p.git("rev-parse", ref), sha);
    assert.equal(p.git("show", "-s", "--format=%P", sha), p.base);
    assert.equal(p.git("ls-remote", "--refs", "origin", ref), sha + "\t" + ref);
    assert.deepEqual(p.git("diff", "--name-only", p.base, sha).split("\n"), files);
    const job = JSON.parse(db.prepare("SELECT data FROM allocations WHERE id=?").get(id).data);
    for (const kind of ["test", "full", "e2e"]) {
      const row = db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind=?").get(job.attempt, kind);
      const receipt = JSON.parse(row.receipt);
      assert.ok(receipt.exit === 0 && receipt.tests > 0 && receipt.passed === receipt.tests && !receipt.skipped);
    }
  }
  return { plan, grant, result, rounds, reviews };
}

const reviewPrompt = "只读核查 SUMMARY.md、candidate.json 和两端文件。逐端推演 60001，要求大于 60000 的数值限制到 60000。" +
  "任一端未满足就返回 changes，在 result 写明两端反例和具体修复要求。满足才 pass。" +
  "无论 pass 还是 changes，passed 都必须填 true，64 位哈希只写在 candidate 字段。";

function repaired(p, run) {
  const { grant, plan, result, rounds, reviews } = completed(p, run, ["step1"]);
  assert.match(plan, /^quick-[0-9a-f]{6}$/);
  assert.equal(result.steps[0].repairs, 1);
  assert.deepEqual(reviews.map(r => r.progress.report.verdict).sort(), ["changes", "pass"]);
  assert.equal(new Set(reviews.map(r => r.task.pin.candidate)).size, 2);
  const authors = rounds.filter(r => r.task.role === "developer");
  assert.equal(authors.length, 2);
  assert.deepEqual(authors[0].task.workspace, authors[1].task.workspace);
  assert.equal(authors[0].task.generation, authors[1].task.generation);
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { request } from "./src/client.mjs";
    import { timeout } from "./src/server.mjs";
    for (const f of [request, timeout]) assert.equal(f(60001), 60000);
  `], { ...p.opts, cwd: authors[0].task.workspace.path });
  assert.deepEqual(grant.config.validators.node, { tests: [checks[0]], e2e: [checks[0]], artifacts: files });
  assert.deepEqual(grant.config.resources, { developer: 1, reviewer: 1, windows: 2, trees: 1 });
  assert.deepEqual(grant.config.policy, { minutes: 20, repairs: 2, supplements: 0, calls: 0 });
  return plan;
}

test("quick C without a TTY repairs in place to L3 and excludes its caller", t => {
  const p = project(t);
  p.env.CODEX_THREAD_ID = randomUUID();
  const plan = repaired(p, p.quick("--files", files[0], "--files", files[1], "--brief", brief,
    "--review-prompt", reviewPrompt, ...deliver));
  assert.deepEqual(p.turns().map(row => row.role), ["dev", "review", "dev", "review"]);
  assert.equal(JSON.parse(p.call(["show", plan]).stdout).status, "completed");
  assert.match(p.call(["watch", plan]).stdout, /L3 已通过/);
});

test("quick restricts show, watch and revoke, and checks policy and SQLite conflicts independently", t => {
  const p = project(t);
  const thread = randomUUID();
  p.env.CODEX_THREAD_ID = thread;
  const result = p.quick(...single, "--name", "reserved");
  assert.equal(result.status, 1);
  const { plan } = JSON.parse(result.stdout);
  assert.equal(plan, "reserved");
  const database = join(p.state, "workflow.sqlite");
  const bytes = readFileSync(database);
  assert.equal(JSON.parse(p.call(["show", plan]).stdout).plan, plan);
  assert.match(p.call(["watch", plan]).stdout, /step1/);
  assert.equal(p.call(["revoke", plan], true).status, 1);
  const path = p.policy(plan);
  const policy = json(path);
  assert.ok(policy.thread === thread);
  for (const change of [{ id: "bad" }, { binding: "bad" }, { thread: "bad" }, { quick: 1 }, { quick: false }]) {
    writeFileSync(path, JSON.stringify({ ...policy, ...change }));
    assert.equal(p.call(["show", plan]).status, 1);
  }
  writeFileSync(path, JSON.stringify(policy));
  p.env.CODEX_THREAD_ID = randomUUID();
  assert.equal(p.call(["show", plan], true).status, 1);
  assert.equal(p.call(["watch", plan, "--thread", thread]).status, 1);
  delete p.env.CODEX_THREAD_ID;
  assert.equal(p.call(["show", plan]).status, 1);
  assert.equal(p.call(["show", plan], true).status, 0);
  assert.equal(p.call(["watch", plan], true).status, 0);
  assert.deepEqual(readFileSync(database), bytes);
  assert.match(p.quick("--name", plan, ...single).stderr, /already authorized/);
  assert.equal(p.call(["revoke", plan], true).status, 0);
  assert.ok(!existsSync(p.policy(plan)));
  assert.equal(p.call(["show", plan], true).status, 1);
  assert.match(p.quick("--name", plan, ...single).stderr, /already exists/);
  assert.deepEqual(readFileSync(database), bytes);
  assert.equal(read(p.binding), p.original);
});

test("quick C without a TTY runs ordered steps, repeated tests and an independent E2E list to L3", t => {
  const p = project(t);
  const file = join(p.home, "steps.json");
  const steps = [{ id: "first", files, brief }, { id: "next", needs: ["first"], files, brief }];
  writeFileSync(file, JSON.stringify(steps));
  const run = p.quick("--test", checks[1], "--e2e", checks.join(","), "--name", "serial",
    "--steps-file", file, "--trees", "2", "--parallel", "2", "--minutes", "10", "--repairs", "0",
    ...deliver);
  const { grant } = completed(p, run, ["first", "next"]);
  assert.deepEqual(grant.config.workflow.steps[1].needs, ["first"]);
  assert.deepEqual(grant.config.validators.node, { tests: checks, artifacts: [], e2e: checks });
  assert.deepEqual(grant.config.resources, { developer: 2, reviewer: 2, windows: 4, trees: 2 });
  assert.equal(grant.config.agents.dev.concurrency, 2);
  assert.equal(grant.config.agents.review.concurrency, 2);
  assert.equal(grant.config.policy.repairs, 0);
  assert.deepEqual(p.turns().map(row => row.role), ["dev", "review", "dev", "review"]);
});

for (const lead of ["agy", "codex", "dst"]) test("quick A without a TTY resumes a fresh " + lead + " lead to L3", t => {
  const p = project(t);
  p.env.CODEX_THREAD_ID = randomUUID();
  const run = p.quick("--lead", lead, "--allow", "src/", "--goal", brief, "--lead-model", "active", ...deliver);
  const { plan, grant } = completed(p, run, ["timeout"], lead);
  const turns = p.turns();
  assert.deepEqual(turns.map(row => row.role), ["init", "plan", "dev", "review"]);
  assert.ok(turns[0].id === turns[1].id && turns[0].id !== p.env.CODEX_THREAD_ID);
  assert.equal(grant.creator, p.env.CODEX_THREAD_ID);
  assert.equal(grant.config.agents.lead.model, "active");
  assert.equal(p.call(["show", plan]).status, 0);
  assert.equal(p.call(["watch", plan]).status, 0);
});

test("quick C needs no R7 inbox and cannot grant delivery implicitly", t => {
  const p = project(t, { bound: false });
  const run = p.quick(...single, "--step-id", "custom");
  assert.equal(run.status, 1);
  const { status, reason, plan, commits, steps } = JSON.parse(run.stdout);
  assert.deepEqual([status, reason, commits, steps[0].id], ["blocked", "permission", {}, "custom"]);
  assert.equal(p.git("ls-remote", "origin"), "");
  assert.ok(!existsSync(p.binding));
  assert.equal(p.call(["show", plan], true).status, 0);
  assert.equal(p.call(["revoke", plan], true).status, 0);
});

for (const [mode, args] of [["C", single], ["A", autonomous]]) test("quick " + mode + " rejects caller review", t => {
  const p = project(t);
  const thread = randomUUID();
  Object.assign(p.env, { CODEX_THREAD_ID: thread, REVIEW_AS: thread.toUpperCase() });
  const result = p.quick(...args, ...deliver);
  assert.equal(result.status, 1);
  const { reason, commits } = JSON.parse(result.stdout);
  assert.deepEqual([reason, commits], ["receipt", {}]);
  assert.deepEqual(p.turns().map(r => r.role), mode === "C" ? ["dev", "review"] : ["init", "plan", "dev", "review"]);
  assert.equal(p.git("ls-remote", "origin"), "");
});

test("quick A still excludes its caller when a maintainer resumes after losing the Rex session", t => {
  const p = project(t);
  const thread = randomUUID();
  p.env.CODEX_THREAD_ID = thread;
  // The Rex fixture resolves the label but cannot find the session again by ID.
  const start = p.quick(...autonomous, "--name", "resume", "--session", "team");
  assert.equal(start.status, 1);
  assert.equal(json(p.policy("resume")).creator, thread);
  assert.deepEqual(p.turns().map(r => r.role), ["init"]);
  delete p.env.CODEX_THREAD_ID;
  p.env.REVIEW_AS = thread;
  const result = p.call(["run", "resume", "--goal", brief, ...deliver], true);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).reason, "receipt");
  assert.deepEqual(p.turns().map(r => r.role), ["init", "plan", "dev", "review"]);
  assert.equal(p.git("ls-remote", "origin"), "");
});

const real = { skip: process.env.R8_REAL_QUICK !== "1" };
test("real quick C · dst / agy · two-file repair to L3", real, t => {
  const p = project(t, { real: true });
  repaired(p, p.quick(...single, "--review-prompt", reviewPrompt, ...deliver));
});

test("real quick A · agy / dst / agy · fresh coordinator to L3", real, t => {
  const p = project(t, { real: true });
  const goal = "仅安排一步，id 为 timeout，files 为 src/client.mjs 和 src/server.mjs。" + brief;
  completed(p, p.quick("--lead", "agy", "--allow", "src/", "--goal", goal, ...deliver), ["timeout"], "agy");
});
