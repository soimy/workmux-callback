import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
const home = realpathSync(mkdtempSync(join(tmpdir(), "workflow-config-")));
process.env.HOME = home;
assert.equal(homedir(), home);
const { compileWorkflow, selectAgent, resolveTeam } = await import("../src/workflow-config.mjs");
const { createFlow, reviseFlow, workflowState, processEvent } = await import("../src/workflow-events.mjs");
const { workflowStore } = await import("../src/workflow-store.mjs");

function fixture() {
  const agent = (role, harness, model, permission) => ({ role, harness, model, permission,
    prompt: "只处理本轮目标", concurrency: 1 });
  const config = {
    agents: {
      author: agent("developer", "codex", "default", "workspace-write"),
      peer: agent("reviewer", "codex", "default", "read-only"),
      small: agent("developer", "agy", "gemini-4-neon-high", "proposal"),
      other: agent("reviewer", "dst", "deepseek-flash", "read-only"),
    },
    workflow: { name: "sprint", steps: [
      { id: "draft", needs: [], developer: "author", reviewer: "peer", files: ["a"], validator: "node" },
      { id: "guide", needs: ["draft"], developer: "author", reviewer: "peer", files: ["guide"], validator: "node" },
    ] },
    validators: { node: { tests: ["test/a.test.mjs"], artifacts: [], e2e: ["test/flow.test.mjs"] } },
    resources: { developer: 2, reviewer: 2, windows: 4, trees: 5 },
    policy: { minutes: 60, repairs: 1, supplements: 1, calls: 24 },
  };
  const grant = structuredClone(config);
  const compile = () => compileWorkflow(JSON.stringify(config), grant, 1000);
  return { config, grant, compile };
}

test("templates select the named authorized engine and model only when capability is proven", () => {
  const { compile } = fixture();
  const spec = compile();
  assert.equal(spec.deadline, 3601000);
  assert.deepEqual(spec.steps[0].tests, ["test/a.test.mjs"]);
  for (const name of ["author", "peer", "small", "other"]) {
    const agent = spec.agents[name];
    const capability = { harness: agent.harness, model: agent.model, role: agent.role, permission: agent.permission };
    assert.deepEqual(selectAgent(spec, name, [capability]), agent);
    assert.throws(() => selectAgent(spec, name, [{ ...capability, model: "different" }]));
    assert.throws(() => selectAgent(spec, name, []));
  }
});

test("all 27 role assignments select the exact authorized templates, including teams without Codex", () => {
  const backends = ["codex", "agy", "dst"];
  for (const lead of backends) for (const developer of backends) for (const reviewer of backends) {
    const { config } = fixture();
    const { agents, workflow } = config;
    workflow.coordinator = "lead";
    agents.lead = { ...agents.peer, role: "coordinator", harness: lead, permission: "intent" };
    agents.author.harness = developer;
    agents.author.permission = developer === "codex" ? "workspace-write" : "proposal";
    agents.peer.harness = reviewer;
    const spec = compileWorkflow(JSON.stringify(config), config, 1);
    assert.equal(spec.coordinator, "lead");
    const caps = [agents.lead, agents.author, { ...agents.peer, receipt: "packet-v1" }];
    assert.deepEqual(resolveTeam(spec, spec.steps[0], caps), {
      coordinator: agents.lead, developer: agents.author, reviewer: agents.peer,
    });
    assert.throws(() => resolveTeam(spec, spec.steps[0], caps.slice(1)));
    if (reviewer !== "codex") {
      assert.throws(() => resolveTeam(spec, spec.steps[0], Object.values(agents)));
      assert.throws(() => resolveTeam(spec, spec.steps[0], [...caps.slice(0, 2), { ...caps[2], model: "other" }]));
    }
    const grant = structuredClone(config);
    for (const change of [
      c => delete c.workflow.coordinator,
      c => c.workflow.coordinator = "peer",
      c => c.workflow.coordinator = ["lead"],
      c => c.agents.lead.permission = "workspace-write",
      c => c.agents.lead.concurrency = 2,
    ]) {
      const bad = structuredClone(config);
      change(bad);
      assert.throws(() => compileWorkflow(JSON.stringify(bad), grant, 1));
      assert.throws(() => compileWorkflow(JSON.stringify(bad), bad, 1));
    }
  }
});

test("config cannot introduce scripts, cycles, unknown presets, hidden commands or more authority", () => {
  for (const change of [
    c => c.script = "echo",
    c => c.validators.node.run = "echo",
    c => c.workflow.steps[0].needs = ["guide"],
    c => c.workflow.steps[0].reviewer = "author",
    c => c.workflow.steps[0].validator = "unknown",
    c => c.workflow.steps[0].files = ["../a"],
    c => c.validators.node.tests = [],
    c => c.agents.peer.permission = "workspace-write",
    c => c.agents.peer.prompt = "password",
    c => c.agents.author.harness = "other",
    c => c.policy.calls++,
    c => c.resources.trees++,
    c => c.agents.author.concurrency++,
  ]) {
    const { config, compile } = fixture();
    change(config);
    assert.throws(compile);
  }
  const { config, grant } = fixture();
  assert.throws(() => compileWorkflow(JSON.stringify(config).replace('"minutes":60', '"minutes":5,"minutes":60'), grant, 1));
});

test("only a private terminal grant and the original coordinator can propose or revise plans", t => {
  const { config } = fixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-cli-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const thread = randomUUID();
  const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, CODEX_THREAD_ID: thread };
  const options = { cwd, env, encoding: "utf8", stdio: "pipe" };
  execFileSync("git", ["init", "-qb", "main"], options);
  const cli = join(import.meta.dirname, "../bin/workmux-callback.mjs");
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], options);
  const command = (...args) => JSON.parse(run("workflow", ...args));
  const terminal = (...args) => execFileSync(process.execPath, [
    "--import", 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})',
    cli, "workflow", ...args], { ...options, env: { ...env, CODEX_THREAD_ID: "" } });
  const file = join(root, "plan.json");
  const plan = "sprint";
  const save = () => writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  save();
  run("bind");
  assert.throws(() => command("authorize", plan, file));
  assert.throws(() => command("submit", plan, file));
  writeFileSync(join(cwd, "grant"), JSON.stringify(config), { mode: 0o600 });
  assert.throws(() => terminal("authorize", plan, "grant"));
  terminal("authorize", plan, file);
  assert.throws(() => command("submit", plan, file, "--thread", thread));
  assert.throws(() => command("submit", plan, file, "--repo", cwd, "--repo", cwd));
  assert.throws(() => command("submit", "different", file));
  config.policy.calls++;
  save();
  assert.throws(() => command("submit", plan, file));
  config.policy.calls--;
  save();
  assert.deepEqual(command("submit", plan, file), { plan, version: 1 });
  assert.throws(() => command("submit", plan, file));
  env.CODEX_THREAD_ID = randomUUID();
  assert.throws(() => command("revise", plan, "1", file));
  env.CODEX_THREAD_ID = thread;
  config.workflow.steps[1].reviewer = "other";
  save();
  assert.deepEqual(command("revise", plan, "1", file), { plan, version: 2 });
  assert.throws(() => command("revise", plan, "1", file));
  const dbFile = join(root, ".workmux-callback", "workflow.sqlite");
  const bytes = readFileSync(dbFile);
  assert.throws(() => command("inspect", "audit-1234567890abcdef12"), /reconciliation/);
  const view = command("show", plan);
  assert.equal(view.plan, plan);
  assert.equal(view.version, 2);
  assert.equal(view.status, "active");
  assert.deepEqual(view.tasks.map(t => t.status), ["ready", "waiting"]);
  assert.ok(view.tasks.every(t => t.next && t.verification));
  assert.ok(view.tasks[1].reason.includes("draft"));
  assert.doesNotMatch(JSON.stringify(view), /只处理本轮目标|prompt|\.test\.mjs|binding|revision|[a-f0-9-]{30}/);
  const snapshot = run("workflow", "watch", plan);
  assert.match(snapshot, /draft.*就绪/);
  assert.match(snapshot, /工作树.*0.*5/);
  assert.match(snapshot, /调用.*未知/);
  assert.deepEqual(readFileSync(dbFile), bytes);
  env.CODEX_THREAD_ID = randomUUID();
  assert.throws(() => command("show", plan));
  assert.throws(() => command("watch", plan));
  env.CODEX_THREAD_ID = thread;
  assert.throws(() => command("show", plan, "--thread", thread));
  assert.throws(() => command("revoke", plan));
  terminal("revoke", plan);
  assert.throws(() => command("show", plan));
  assert.throws(() => command("revise", plan, "2", file));
  assert.equal(execFileSync("git", ["status", "--short"], options), "?? grant\n");
});

test("the executor refuses ambiguous authority, unobservable reviews and stale engine capabilities", () => {
  const { config, grant, compile } = fixture();
  const make = () => Object.values(config.agents).map(a => ({ ...a }));
  const spec = compile();
  assert.equal(resolveTeam(spec, spec.steps[0], make()).developer.model, "default");
  assert.throws(() => resolveTeam(spec, spec.steps[0], make().slice(0,1)));
  for (const name of ["small", "other"]) {
    const { role } = spec.agents[name];
    config.workflow.steps[0][role] = name;
    const next = compile();
    assert.throws(() => resolveTeam(next, next.steps[0], make()));
    config.workflow.steps[0][role] = grant.workflow.steps[0][role];
  }
  for (const harness of ["agy", "dst"]) {
    config.agents.small.harness = harness;
    config.agents.small.model = "default";
    config.workflow.steps[0].developer = "small";
    const next = compileWorkflow(JSON.stringify(config), config, 1000);
    assert.equal(resolveTeam(next, next.steps[0], make()).developer.harness, harness);
  }
  for (const invalid of [
    c => c.agents.peer.permission = "workspace-write",
    c => c.agents.author.prompt = "password",
    c => c.agents.other.model = "unavailable",
    c => c.validators.node.script = "/bin/sh",
    c => c.workflow.steps[1].needs = ["guide"],
    c => c.workflow.steps[0].files = ["test/A.test.mjs"],
    c => c.workflow.steps[0].files = [".git/hooks/post-update"],
    c => c.validators.node.tests = ["--eval"],
    c => c.policy.repairs = -1,
    c => c.policy.minutes = 0,
    c => c.resources.windows = 0,
    c => c.agents.peer.concurrency = 0,
  ]) {
    const bad = structuredClone(grant);
    invalid(bad);
    assert.throws(() => compileWorkflow(JSON.stringify(bad), bad, 1000));
  }
});

test("template and plan ceilings are enforced again when an authorized queued launch becomes possible", async t => {
  const { driveWorkflow } = await import("../src/workflow-runner.mjs");
  const { resource } = await import("../src/workflow-resources.mjs");
  const { config, grant } = fixture();
  config.workflow.steps[1].needs = [];
  config.workflow.name = "caps";
  const spec = compileWorkflow(JSON.stringify(config), config, 1000);
  const db = workflowStore();
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  const cap = { developer: 4, reviewer: 3, windows: 5, trees: 6 };
  let actions = 0;
  let capabilities = Object.values(grant.agents);
  const ctx = {
    plan: spec.name, policy: "private", binding: "orig", base: "a".repeat(40),
    now: () => 2000, deadline: spec.deadline, calls: spec.calls, repairs: spec.repairs,
    limits: { machine: cap, repository: cap, plan: cap, template: cap },
    capabilities: () => capabilities,
    check: () => true, create() { actions++; throw Error("unexpected creation"); },
  };
  const trigger = (task, sequence) => driveWorkflow(db, ctx, { task, sequence, source: "resource",
    expires: spec.deadline, id: randomUUID(), revision: workflowState(db, ctx).tasks[task].revision });
  createFlow(db, ctx, spec);
  trigger("draft", 1);
  trigger("guide", 1);
  const queued = resource(db, "draft");
  assert.equal(queued.state, "queued");
  db.prepare("UPDATE allocations SET data=? WHERE repo=? AND id=?")
    .run(JSON.stringify({ ...queued, state: "starting", window: true, busy: true, tree: true }), process.cwd(), "draft");
  trigger("guide", 2);
  assert.equal(actions, 0);
  assert.equal(resource(db, "guide").state, "queued");
  db.prepare("UPDATE allocations SET data=? WHERE repo=? AND id=?").run(JSON.stringify(queued), process.cwd(), "draft");
  ctx.limits.plan = { ...cap, developer: true };
  ctx.limits.template = { ...cap, developer: "1" };
  trigger("guide", 3);
  assert.equal(actions, 0);
  ctx.limits.plan = cap;
  trigger("guide", 4);
  assert.equal(actions, 0);
  ctx.limits.template = cap;
  capabilities = [];
  assert.throws(() => trigger("guide", 5));
  assert.equal(actions, 0);
  assert.equal(resource(db, "guide").state, "queued");
  ctx.capabilities = () => {
    ctx.capabilities = () => Object.values(grant.agents);
    const revised = structuredClone(config);
    revised.policy.minutes = 1;
    reviseFlow(db, ctx, JSON.stringify(revised), config, 1);
    return ctx.capabilities();
  };
  assert.throws(() => trigger("guide", 6));
  assert.equal(actions, 0);
  assert.equal(resource(db, "guide").state, "queued");
});

test("a revision only changes unstarted steps and cannot reset elapsed time or prior spending", t => {
  const { config, grant, compile } = fixture();
  const db = workflowStore();
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  const ctx = {
    binding: "orig", policy: "private", plan: "sprint", check: () => true, now: () => 2000,
    execute: intent => ({ id: intent.id, confirmed: true }),
  };
  const read = () => workflowState(db, ctx);
  createFlow(db, ctx, compile());
  const event = { task: "draft", sequence: 1, revision: read().tasks.draft.revision, source: "user",
    expires: 5000, id: "11111111-1111-4111-8111-111111111111" };
  processEvent(db, ctx, event, () => ({ outcome: "fail", action: "repair", attempt: "one", generation: 1,
    candidate: "a".repeat(64), proof: "b".repeat(64), level: 1 }));
  const before = read();
  const submit = (version = 1) => reviseFlow(db, ctx, JSON.stringify(config), grant, version);
  config.workflow.steps[0].developer = "small";
  assert.throws(() => submit());
  config.workflow.steps[0].developer = "author";
  config.workflow.steps[1].reviewer = "other";
  config.agents.author = Object.fromEntries(Object.entries(config.agents.author).reverse());
  config.policy.minutes = 45;
  submit();
  const after = read();
  assert.equal(JSON.stringify(after.spec.agents.author), JSON.stringify(before.spec.agents.author));
  assert.equal(after.spec.version, 2);
  assert.equal(after.spec.deadline, 1000 + 45 * 60000);
  assert.deepEqual(after.tasks.draft, before.tasks.draft);
  assert.equal(after.tasks.draft.repairs, 1);
  assert.notEqual(after.tasks.guide.revision, before.tasks.guide.revision);
  assert.equal(after.spec.steps[1].reviewer, "other");
  assert.throws(() => submit());
  config.policy.minutes = 50;
  assert.throws(() => submit(2));
  assert.equal(db.prepare("SELECT count(*) n FROM flow_versions").get().n, 1);
  assert.deepEqual(JSON.parse(db.prepare("SELECT data FROM flow_versions").get().data), before);
  processEvent(db, ctx, { ...event, id: randomUUID(), revision: after.tasks.draft.revision, sequence: 2 },
    () => ({ outcome: "pass", action: "full", level: 2, generation: 1, attempt: "one",
      candidate: "a".repeat(64), proof: "d".repeat(64) }));
  assert.equal(read().tasks.draft.status, "waiting-result");
  assert.equal(JSON.parse(db.prepare("SELECT intent FROM effects ORDER BY rowid DESC").get().intent).version, 1);
  const emit = (sequence, result) => processEvent(db, ctx, { ...event, id: randomUUID(),
    revision: read().tasks.draft.revision, sequence }, () => ({
    attempt: "one", generation: 1, candidate: "a".repeat(64), level: 2, ...result,
  }));
  ctx.callsUsed = () => 0;
  const intervention = { outcome: "escalate", action: "replan", proof: "e".repeat(64) };
  emit(3, intervention);
  assert.equal(read().tasks.draft.status, "escalate");
  config.policy.minutes = 45;
  submit(2);
  assert.equal(read().tasks.draft.status, "ready");
  ctx.callsUsed = () => assert.fail("the original wake is already reserved");
  emit(4, intervention);
  assert.equal(read().tasks.draft.status, "escalate");
  assert.equal(read().wakes, 1);
  submit(3);
  emit(5, { outcome: "pass", action: "test", proof: "f".repeat(64) });
  assert.equal(read().tasks.draft.status, "waiting-result");
  assert.equal(read().tasks.draft.repairs, 1);
  assert.equal(read().wakes, 1);
});
