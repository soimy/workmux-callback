import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { installEngine } from "./fixtures/workflow-engine.mjs";

const home = realpathSync(mkdtempSync(join(tmpdir(), "workflow-lead-")));
process.env.HOME = home;
process.env.CODEX_HOME = home;
assert.equal(homedir(), home);
const { workflowCommand } = await import("../src/workflow-cli.mjs");
const { workflowState, processEvent } = await import("../src/workflow-events.mjs");
const { workflowStore } = await import("../src/workflow-store.mjs");
const { digest, loadPolicy, writePolicy } = await import("../src/local-policy.mjs");
const { bindingID } = await import("../src/worker-state.mjs");
const cli = join(import.meta.dirname, "../bin/workmux-callback.mjs");

function project(t, agent) {
  const cwd = process.cwd();
  const path = process.env.PATH;
  const thread = (agent === "dst" ? "session-" : "") + randomUUID();
  const root = join(home, "repo");
  mkdirSync(root, { recursive: true });
  t.after(() => {
    process.chdir(cwd);
    process.env.PATH = path;
    delete process.env.FAULT;
    rmSync(home, { recursive: true, force: true });
  });
  process.chdir(root);
  process.env.PATH = home + ":" + path;
  installEngine(home, agent);
  const run = (...args) => execFileSync(process.execPath, args,
    { encoding: "utf8", stdio: "pipe", env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home } });
  execFileSync("git", ["init", "-qb", "main"]);
  run(cli, "bind", "--agent", agent, "--thread", thread);
  const common = { model: "default", prompt: "本轮目标", concurrency: 1 };
  const agents = {
    lead: { ...common, harness: agent, role: "coordinator", permission: "intent", prompt: "安排开发和审核" },
    writer: { ...common, harness: "dst", role: "developer", permission: "proposal" },
    peer: { ...common, harness: "agy", role: "reviewer", permission: "read-only" },
  };
  const config = { agents, resources: { windows: 1, trees: 1, developer: 1, reviewer: 1 },
    policy: { minutes: 5, repairs: 1, supplements: 1, calls: 2 },
    workflow: { name: "docs", coordinator: "lead", steps: [
      { id: "draft", needs: [], files: ["private.md"], developer: "writer", reviewer: "peer", validator: "node" },
    ] },
    validators: { node: { tests: ["test/x.test.mjs"], e2e: ["test/y.test.mjs"], artifacts: [] } } };
  const file = join(home, "private.json");
  function authorize() {
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    run("--import", 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})',
      cli, "workflow", "authorize", "docs", file);
  }
  const launches = () => {
    const log = join(home, "launches");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  };
  const host = () => ({
    plan: "docs", policy: loadPolicy(".workflow-docs").id, binding: bindingID(), now: Date.now, isolated: true,
    check: () => true,
    capabilities: () => Object.values(agents).map(a => ({ ...a, receipt: "packet-v1" })),
    usage: () => ({ worker: { calls: 0 }, coordinator: { calls: launches().length },
      workerTurns: [], validWakes: [], incomplete: 0, missingTurns: 0, unmatched: { calls: 0 }, progress: 0,
      callbacks: { late: { calls: 0 }, expired: { calls: 0 }, unknown: { calls: 0 } } }),
  });
  return { host, thread, file, config, authorize, launches };
}

function replan(db, ctx, launches, expires = Date.now() + 60000) {
  const state = () => workflowState(db, ctx);
  let wake;
  ctx.callsUsed = () => 1;
  ctx.execute = intent => { wake = intent.id; return { id: wake, confirmed: true }; };
  processEvent(db, ctx, { id: randomUUID(), source: "validator", task: "draft", sequence: 1,
    expires, revision: state().tasks.draft.revision }, () => ({
    level: 1, action: "replan", outcome: "escalate", candidate: "a".repeat(64), proof: "b".repeat(64),
    attempt: randomUUID(), generation: 1,
  }));
  assert.ok(wake);
  const usage = ctx.usage;
  ctx.usage = () => ({ ...usage(), validWakes: launches().length === 2 ? [digest(wake)] : [] });
  return wake;
}

for (const agent of ["agy", "dst"]) test(agent + " coordinates submit and a reserved revision on the bound session alone", async t => {
  const { host, config, authorize, file, launches, thread } = project(t, agent);
  const lead = config.agents.lead;
  lead.harness = "codex";
  assert.throws(authorize);
  lead.harness = agent;
  authorize();
  const { coordinateWorkflow } = await import("../src/workflow-coordinator.mjs");
  const ctx = host();
  assert.throws(() => workflowCommand(["submit", "docs", file]));
  await assert.rejects(coordinateWorkflow({ ...ctx, check: () => false }));
  await assert.rejects(coordinateWorkflow({ ...ctx, capabilities: () => [] }));
  assert.deepEqual(launches(), []);
  const first = coordinateWorkflow(ctx);
  await assert.rejects(coordinateWorkflow(ctx));
  assert.deepEqual(await first, { plan: "docs", version: 1 });
  await assert.rejects(coordinateWorkflow(ctx));
  assert.equal(launches().length, 1);
  const db = workflowStore();
  t.after(() => db.close());
  const state = () => workflowState(db, ctx);
  assert.equal(state().callsFloor, 1);
  const wake = replan(db, ctx, launches);
  await assert.rejects(coordinateWorkflow(ctx, "0".repeat(64)));
  assert.deepEqual(await coordinateWorkflow(ctx, wake), { plan: "docs", version: 2 });
  await assert.rejects(coordinateWorkflow(ctx, wake));
  assert.equal(state().callsFloor, 2);
  assert.equal(state().tasks.draft.status, "ready");
  assert.equal(launches().length, 2);
  for (const { args, id, text } of launches()) {
    assert.equal(id, thread);
    assert.ok(args.includes(agent === "agy" ? "--conversation" : "--session-id"));
    assert.match(text, /安排开发和审核/);
    assert.match(text, /Workmux Callback · 公共规则/);
    assert.match(text, /角色：协调员/);
    assert.doesNotMatch(text, /角色：开发 Worker|角色：独立审核 Worker/);
    assert.doesNotMatch(text, /private.md|本轮目标|test.mjs/);
  }
});

for (const fault of ["second", "tool", "extra", "session", "duplicate", "upgrade", "exit", "withdraw", "usage"])
test("an unconfirmed coordinator cannot submit or repeat after " + fault, async t => {
  const { host, authorize, launches } = project(t, "dst");
  authorize();
  const { coordinateWorkflow } = await import("../src/workflow-coordinator.mjs");
  const ctx = host();
  process.env.FAULT = fault;
  if (fault === "withdraw") ctx.check = () => {
    if (launches().length) writePolicy(".workflow-docs");
    return true;
  };
  if (fault === "usage") {
    const usage = ctx.usage;
    ctx.usage = () => ({ ...usage(), incomplete: launches().length });
  }
  await assert.rejects(coordinateWorkflow(ctx));
  await assert.rejects(coordinateWorkflow(ctx));
  assert.equal(launches().length, 1);
  const db = workflowStore();
  try {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM flows").get().n, 0);
  } finally { db.close(); }
});

for (const reuse of [false, true])
test(reuse ? "a first-round author cannot review a repair under another PID" :
  "a Codex-free plan reaches L3 through the real driver with a simulated proposal and a packet review", async t => {
  const { host, authorize, thread, launches, config } = project(t, "agy");
  const { coordinateWorkflow } = await import("../src/workflow-coordinator.mjs");
  const { driveWorkflow } = await import("../src/workflow-runner.mjs");
  const { save } = await import("../src/worker-state.mjs");
  const { snapshot } = await import("../src/development.mjs");
  const { runnerReport } = await import("../src/worker-receipt.mjs");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  mkdirSync("test");
  writeFileSync("private.md", "1\n");
  for (const name of ["x", "y"]) writeFileSync("test/" + name + ".test.mjs",
    'import { readFileSync } from "node:fs"; if (Number(readFileSync("private.md","utf8")) !== 2) throw Error();\n');
  git("add", "test", "private.md");
  git("commit", "-qm", "initial");
  git("init", "--bare", "-q", join(home, "remote.git"));
  git("remote", "add", "origin", join(home, "remote.git"));
  if (reuse) config.agents.writer.harness = "agy";
  authorize();
  const ctx = host();
  await coordinateWorkflow(ctx);
  const db = workflowStore();
  t.after(() => db.close());
  const state = () => workflowState(db, ctx);
  const records = new Map();
  const cap = config.resources;
  const usage = ctx.usage;
  Object.assign(ctx, { deadline: state().spec.deadline, repairs: 1, calls: 2, base: git("rev-parse", "HEAD"),
    limits: { machine: cap, repository: cap, plan: cap, template: cap },
    create(name, slot) {
      const path = join(process.cwd(), ".worktrees", name);
      git("worktree", "add", "-qb", name, path, slot.sha);
      return { name, path, sha: slot.sha };
    },
    launch(slot, packet, template) {
      const task = { ...slot, thread: "agy:" + thread, chain: [slot.id], workflow: 1, pane: randomUUID(), window: randomUUID() };
      let raw;
      if (slot.role === "developer") {
        assert.equal(template.harness, config.agents.writer.harness);
        Object.assign(task, { sandbox: "workspace-write", agent: template.harness, model: "default", edit: "private.md",
          testFile: "test/x.test.mjs", promptHash: digest(template.prompt), templateHash: digest(template) });
        writeFileSync(join(slot.workspace.path, task.edit), slot.repairs ? "2\n" : "02\n");
        const accepted = { id: (reuse ? "" : "session-") + randomUUID(), pid: 42 };
        const runner = { ...accepted, agent: task.agent, pane: task.pane, window: task.window, attempt: slot.attempt,
          promptHash: task.promptHash, report: { result: "edited", tests: "unit", passed: true },
          check: { exit: 0, hash: snapshot(task) } };
        save(task.id + ".runner", runner);
        const proof = digest(runner);
        raw = { task, proof, progress: { accepted, attempt: slot.attempt, state: "pending-review", proof,
          report: runnerReport(task, runner) } };
      } else {
        assert.equal(template.harness, "agy");
        Object.assign(task, { sandbox: "read-only", workspace: { path: process.cwd(), sha: slot.base } });
        if (reuse && records.size === 3) {
          // Even if a launcher loses the first exclusion, the final check must reread the ledger.
          assert.equal(slot.excludedViewers.length, 3);
          assert.ok(slot.excludedViewers.includes(digest(thread.toLowerCase())));
          task.excludedViewers = [digest([...records.values()].at(-1).progress.accepted.id)];
        }
        const url = new URL("../src/workflow-review.mjs", import.meta.url);
        const program = `import { runPacketReview } from "${url}";
          import { readFileSync } from "node:fs";
          const args = JSON.parse(readFileSync(0, "utf8"));
          console.log(JSON.stringify(await runPacketReview(...args, { isolated: true, check: () => true })))`;
        raw = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", program], {
          input: JSON.stringify([task, template, packet]), encoding: "utf8", stdio: "pipe",
          env: { PATH: process.env.PATH, HOME: home, VERDICT: records.size === 1 ? "changes" : "pass",
            SESSION: reuse && records.size === 3 ? [...records.values()][0].progress.accepted.id.toUpperCase() : randomUUID() },
        }));
      }
      records.set(slot.attempt, raw);
      const { id, pid } = raw.progress.accepted;
      return { instance: slot.attempt, id: task.id, pane: task.pane, window: task.window,
        promptHash: raw.task.promptHash, viewer: id, pid };
    },
    round: slot => records.get(slot.attempt),
    observe: slot => ({ attempt: slot.attempt, ended: true, released: true, gone: true, proof: records.get(slot.attempt).proof }),
    commit(slot) {
      git("-C", slot.workspace.path, "commit", "-qam", "verified");
      return git("-C", slot.workspace.path, "rev-parse", "HEAD");
    },
    push: (slot, sha) => git("-c", "push.followTags=false", "push", "origin", sha + ":refs/heads/" + slot.workspace.name),
    remote: slot => git("ls-remote", "origin", "refs/heads/" + slot.workspace.name).split("\t")[0] || null,
    usage: () => ({ ...usage(), coordinator: { calls: 1 }, worker: { calls: records.size },
      workerTurns: [...records.values()].map(({ progress: { accepted: a } }) => digest([a.id, a.pid])) }),
  });
  for (let i = 1; i <= 24 && state().status !== "completed"; i++) {
    const event = { task: "draft", revision: state().tasks.draft.revision, id: randomUUID(), source: "resource",
      sequence: i, expires: ctx.deadline };
    driveWorkflow(db, ctx, event);
    driveWorkflow(db, ctx, event);
  }
  if (reuse) {
    assert.equal(records.size, 4);
    assert.equal(state().tasks.draft.status, "blocked");
    assert.equal(git("-C", join(process.cwd(), ".worktrees", "wm-draft"), "rev-parse", "HEAD"), ctx.base);
    assert.equal(git("ls-remote", "origin"), "");
    return;
  }
  assert.equal(state().status, "completed", JSON.stringify(state().tasks));
  assert.equal(state().tasks.draft.level, 3);
  assert.equal(state().tasks.draft.repairs, 1);
  assert.equal(records.size, 4);
  assert.equal(launches().length, 3);
  assert.equal(state().wakes, 0);
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 2);
  writePolicy(".workflow-docs");
  assert.throws(() => driveWorkflow(db, ctx, { task: "draft", id: randomUUID(), source: "resource",
    sequence: 25, revision: state().tasks.draft.revision, expires: ctx.deadline }));
});

for (const fault of ["expired", "expired after launch", "pending", "sibling progress", "spent", "stale usage",
  "policy revoked during usage", "host revoked during usage", "host revoked at commit"])
test("coordinator reservation checks " + fault, async t => {
  const { host, authorize, launches, config } = project(t, "dst");
  const { coordinateWorkflow } = await import("../src/workflow-coordinator.mjs");
  config.workflow.steps.push({ ...config.workflow.steps[0], id: "other", files: ["other.md"] });
  authorize();
  const ctx = host();
  const db = workflowStore();
  t.after(() => db.close());
  const state = () => workflowState(db, ctx);
  const reservations = () => db.prepare("SELECT count(*) n FROM flow_coordinates WHERE owner IS NOT NULL").get().n;
  if (fault.includes("revoked")) {
    const launched = fault === "host revoked at commit";
    let allowed = true;
    ctx.check = () => allowed;
    let checks = 0;
    const usage = ctx.usage;
    ctx.usage = () => {
      if (++checks === (launched ? 4 : 2)) {
        if (fault.startsWith("policy")) writePolicy(".workflow-docs");
        else allowed = false;
      }
      return usage();
    };
    await assert.rejects(coordinateWorkflow(ctx));
    assert.equal(launches().length, Number(launched));
    assert.equal(reservations(), Number(launched));
    assert.equal(db.prepare("SELECT count(*) n FROM flows").get().n, 0);
    return;
  }
  if (fault === "spent" || fault === "stale usage") {
    const live = ctx.capabilities;
    const usage = ctx.usage;
    let count = 0;
    ctx.capabilities = () => {
      if (++count === (fault === "spent" ? 2 : 3))
        ctx.usage = () => ({ ...usage(), coordinator: { calls: 3 } });
      return live();
    };
    await assert.rejects(coordinateWorkflow(ctx));
    assert.equal(launches().length, fault === "spent" ? 0 : 1);
    assert.equal(reservations(), fault === "spent" ? 0 : 1);
    return;
  }
  await coordinateWorkflow(ctx);
  const expires = Date.now() + 10000;
  const wake = replan(db, ctx, launches, expires);
  const event = () => ({ id: randomUUID(), source: "resource", task: "other", sequence: 1,
    expires: state().spec.deadline, revision: state().tasks.other.revision });
  if (fault === "pending") {
    ctx.execute = () => { throw Error("lost"); };
    assert.throws(() => processEvent(db, ctx, event(), () => ({
      level: 0, action: "develop", outcome: "pass", candidate: null, proof: "c".repeat(64),
      attempt: randomUUID(), generation: 1,
    })), /lost/);
  }
  if (fault === "expired") t.mock.method(Date, "now", () => expires);
  let once = true;
  ctx.check = () => {
    if (once && launches().length === 2) {
      once = false;
      if (fault === "expired after launch") t.mock.method(Date, "now", () => expires);
      if (fault === "sibling progress") processEvent(db, ctx, event(), () => undefined);
    }
    return true;
  };
  if (fault === "sibling progress") {
    await coordinateWorkflow(ctx, wake);
    assert.equal(state().spec.version, 2);
    assert.equal(state().tasks.other.sequences.resource, 1);
    assert.equal(reservations(), 0);
  } else {
    await assert.rejects(coordinateWorkflow(ctx, wake));
    assert.equal(state().spec.version, 1);
    assert.equal(launches().length, fault === "expired after launch" ? 2 : 1);
    assert.equal(reservations(), fault === "expired after launch" ? 1 : 0);
  }
});

test("boundary grant coordinator decomposes a goal with brief, rejects out-of-scope files and revises with validator preserved", async t => {
  const { host, config, authorize, launches } = project(t, "agy");
  const { coordinateWorkflow } = await import("../src/workflow-coordinator.mjs");
  t.after(() => { delete process.env.PLAN_STEPS; });
  config.agents.writer.permission = "workspace-write";
  config.workflow = { name: "docs", coordinator: "lead", allowedFiles: ["src/", "guide.md"], maxSteps: 4 };
  authorize();
  const ctx = { ...host(), goal: "给登录增加超时处理并更新指南" };
  const db = workflowStore();
  t.after(() => db.close());

  // Sensitive goal must be rejected before launch.
  await assert.rejects(coordinateWorkflow({ ...ctx, goal: "password leak" }));
  assert.equal(launches().length, 0);

  // Out-of-scope file proposal must be rejected and leave zero flows persisted.
  process.env.PLAN_STEPS = JSON.stringify([
    { id: "timeout", brief: "越界修改", needs: [], developer: "writer", reviewer: "peer",
      files: ["outside.mjs"], validator: "node" },
  ]);
  await assert.rejects(coordinateWorkflow(ctx));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM flows").get().n, 0);
  // Clear unconfirmed initial reservation in test before retrying valid plan with fresh policy.
  db.prepare("DELETE FROM flow_coordinates").run();
  ctx.usage = () => ({ ...host().usage(), coordinator: { calls: launches().length - 1 } });

  // Valid decomposition persists brief, files, and validator preset name.
  process.env.PLAN_STEPS = JSON.stringify([
    { id: "timeout", brief: "修改服务端和客户端超时", needs: [], developer: "writer", reviewer: "peer",
      files: ["src/server.mjs", "src/client.mjs"], validator: "node" },
    { id: "guide", brief: "补充超时说明", needs: ["timeout"], developer: "writer", reviewer: "peer",
      files: ["guide.md"], validator: "node" },
  ]);
  const baseCalls = launches().length;
  ctx.usage = () => ({ ...host().usage(), coordinator: { calls: launches().length - baseCalls } });
  assert.deepEqual(await coordinateWorkflow(ctx), { plan: "docs", version: 1 });
  assert.match(launches().at(-1).text, /给登录增加超时处理并更新指南/);
  assert.match(launches().at(-1).text, /角色：协调员/);
  const flow = workflowState(db, ctx);
  assert.deepEqual(flow.spec.steps.map(s => s.id), ["timeout", "guide"]);
  assert.equal(flow.spec.steps[0].brief, "修改服务端和客户端超时");
  assert.equal(flow.spec.steps[0].validator, "node");
  assert.deepEqual(flow.spec.steps[0].files, ["src/server.mjs", "src/client.mjs"]);

  // Reserved revision echoes data.steps (proving validator is preserved in promptFor).
  delete process.env.PLAN_STEPS;
  let wake;
  ctx.callsUsed = () => 1;
  ctx.execute = intent => { wake = intent.id; return { id: wake, confirmed: true }; };
  processEvent(db, ctx, { id: randomUUID(), source: "validator", task: "timeout", sequence: 1,
    expires: Date.now() + 60000, revision: flow.tasks.timeout.revision }, () => ({
    level: 1, action: "replan", outcome: "escalate", candidate: "a".repeat(64), proof: "b".repeat(64),
    attempt: randomUUID(), generation: 1,
  }));
  assert.ok(wake);
  ctx.usage = () => ({ ...host().usage(), coordinator: { calls: launches().length - baseCalls },
    validWakes: launches().length - baseCalls === 2 ? [digest(wake)] : [] });
  assert.deepEqual(await coordinateWorkflow(ctx, wake), { plan: "docs", version: 2 });
  assert.equal(workflowState(db, ctx).spec.steps[0].validator, "node");
});
