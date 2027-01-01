import { test } from "node:test";
import { randomUUID } from "node:crypto";
import childProcess, { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const home = realpathSync(mkdtempSync(join(tmpdir(), "r8-check-")));
process.env.CODEX_HOME = home;
process.env.HOME = home;
process.env.GIT_CONFIG_NOSYSTEM = "1";
const { historicalProject, exerciseBoundary, sampleUsage, localTools } = await import("./fixtures/r72.mjs");
const { hash, outcome, retirementReceipt } = await import("../src/worker-receipt.mjs");
const { candidateSnapshot } = await import("../src/worker-candidate.mjs");
const { digest } = await import("../src/local-policy.mjs");
const { validateGoal, runCheck, runCheckAsync, reviewPacket } = await import("../src/workflow-validation.mjs");
const { getAdapter } = await import("../src/adapters/index.mjs");
const { buildRolePrompt } = await import("../src/workflow-skill.mjs");

function project(t, managed = false, replay = false) {
  const cwd = process.cwd();
  const root = join(home, "base");
  mkdirSync(root, { recursive: true });
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    rmSync(home, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  mkdirSync("test");
  const history = replay && historicalProject(root);
  if (!history) {
    writeFileSync("a", "1\n");
    writeFileSync("test/a.test.mjs", 'import { readFileSync } from "node:fs"; if (Number(readFileSync("a","utf8")) !== 2) throw Error();\n');
  }
  git("add", ".");
  git("commit", "-qm", "initial");
  const sha = git("rev-parse", "HEAD");
  if (history.before) assert.equal(git("rev-parse", "HEAD^{tree}"), history.before);
  const path = join(root, ".worktrees", "wm-draft");
  const workspace = { path, name: "wm-draft", sha };
  if (!managed) {
    git("worktree", "add", "-qb", workspace.name, path);
    writeFileSync(join(path, "a"), "2\n");
  }
  const job = { id: "draft", worker: "author", repo: root, workspace, attempt: randomUUID(), generation: 1,
    base: sha, binding: "local", policy: "original", plan: "one", state: "closed" };
  const step = { id: job.id, files: ["a"], tests: ["test/a.test.mjs"], e2e: ["test/a.test.mjs"], validators: ["v1","v1","v1","v1"] };
  if (history) Object.assign(step, { files: [history.file], tests: [history.target], e2e: [history.target] });
  const ctx = { isolated: true, check: () => true, binding: "local", policy: "original", plan: "one", calls: 24 };
  if (!managed) job.candidate = candidateSnapshot(job).hash;
  const seen = { job };
  function record(review, verdict = "pass", slot) {
    const started = Date.now();
    const date = new Date(started);
    const pad = n => String(n).padStart(2, "0");
    const dir = join(home, "sessions", String(date.getFullYear()), pad(date.getMonth()+1), pad(date.getDate()));
    mkdirSync(dir, { recursive: true });
    const id = randomUUID(), turn = randomUUID();
    const task = { ...job, worker: review ? "independent" : "author", started, sandbox: "workspace-write", agent: "codex",
      chain: [job.id, "audit"], pane: randomUUID(), window: randomUUID(), thread: ctx.owner ?? "owner" };
    const report = { result: "checked", tests: "unit", passed: true };
    const reviewer = slot?.id ?? "audit";
    const inspect = "callback workflow inspect " + reviewer + " --repo local";
    task.workflow = 1;
    const template = ctx.templates?.[task.worker];
    if (template) Object.assign(task, { templateHash: digest(template), model: template.model });
    let packet;
    if (review) {
      packet = reviewPacket(job, seen.author, undefined, seen.test);
      Object.assign(task, { id: reviewer, chain: [job.id, reviewer], attempt: slot?.attempt ?? randomUUID(), workspace: { path: root, sha },
        sandbox: "read-only", pin: packet.pin, inspection: digest(packet) });
      Object.assign(report, { candidate: task.pin.candidate, verdict });
    }
    const prompt = "[Workmux Worker " + task.id + " / " + task.attempt + "] " +
      task.sandbox + "\n" + (review ? inspect : "draft");
    task.promptHash = hash(prompt);
    const event = item => ({ type: "event_msg", payload: {
      type: "item_completed", thread_id: id, turn_id: turn, item } });
    const rows = [
      { type: "session_meta", payload: { id, cwd: task.workspace.path, timestamp: date.toISOString() } },
      { type: "turn_context", payload: { turn_id: turn, cwd: task.workspace.path,
        model: template?.model, approval_policy: "never", sandbox_policy: { type: task.sandbox } } },
      event({ type: "UserMessage", content: [{ type: "text", text: prompt }] }),
      event({ type: "CommandExecution", status: "completed", cwd: pathToFileURL(task.workspace.path).href,
        exit_code: 0, command: ["/bin/zsh", "-lc", review ? inspect : "node --test"],
        aggregated_output: review ? JSON.stringify(packet) : "" }),
      { type: "event_msg", payload: { type: "task_complete", turn_id: turn,
        last_agent_message: JSON.stringify(report) } },
    ];
    const file = join(dir, "rollout-fixture-" + id + ".jsonl");
    writeFileSync(file, rows.map(r => JSON.stringify(r) + "\n").join(""));
    const accepted = { id, turn };
    const progress = { attempt: task.attempt, state: "pending-review", accepted, report: outcome(task, accepted) };
    const proof = retirementReceipt(task, progress);
    assert.ok(proof);
    if (!review) job.proof = proof;
    return { task, progress, proof, file, rows };
  }
  if (!managed) seen.author = record(false);
  const validate = () => validateGoal(ctx, step, seen);
  const check = kind => runCheck(ctx, job, step, kind);
  const commit = () => {
    const { path } = job.workspace;
    git("-C", path, "commit", "-qam", "reviewed");
    return git("-C", path, "rev-parse", "HEAD");
  };
  return { validate, seen, job, check, commit, record, path, git, ctx, step, root, history };
}

function adapterTeam(ctx, step, harness) {
  const common = { harness, model: "custom-v3", prompt: "核对本轮任务", concurrency: 1 };
  ctx.agents = {
    author: { ...common, role: "developer", permission: "workspace-write" },
    independent: { ...common, role: "reviewer", permission: "read-only" },
  };
  Object.assign(step, { developer: "author", reviewer: "independent", files: ["a", "b"] });
}

function adapterRound(slot, agent, packet, id = randomUUID(), verdict = "pass") {
  const { role, permission, harness, model } = agent;
  const workspace = packet ? { path: slot.repo, sha: slot.base } : slot.workspace;
  const cwd = workspace.path;
  const body = JSON.stringify(packet ?? { files: ["a", "b"] });
  const { promptHash, skillDigest } = buildRolePrompt({ role, templatePrompt: agent.prompt, body });
  const task = { ...slot, agent: harness, model, workspace, workflow: 1, receipt: "adapter-v1",
    templateHash: digest(agent), promptHash, skillDigest, chain: [slot.id], thread: "owner",
    pane: randomUUID(), window: randomUUID(), sandbox: permission };
  const report = { result: "checked", tests: "unit", passed: true };
  if (packet) {
    Object.assign(task, { pin: packet.pin, inspection: digest(packet) });
    Object.assign(report, { candidate: packet.pin.candidate, verdict });
  }
  const answer = JSON.stringify(report);
  const events = {
    codex: [
      { type: "thread.started", thread_id: id }, { type: "turn.started" },
      { type: "item.completed", item: { type: "command_execution", aggregated_output: body } },
      { type: "item.completed", item: { type: "agent_message", text: answer } }, { type: "turn.completed" },
    ],
    agy: [
      { event: "init", conversation_id: id, init: { cwd, model } },
      { event: "step_update", step_update: { step_type: "tool", tool_name: "read_file",
        state: "DONE", tool_info: { output: body } } },
      { event: "result", result: { conversation_id: id, response: answer, status: "SUCCESS" } },
    ],
    dst: [
      { type: "session", sessionId: id, cwd },
      { type: "tool_call", tool: "read", callId: "read" },
      { type: "tool_result", callId: "read", result: body },
      { type: "final", sessionId: id, reason: { kind: "completed" }, text: answer },
    ],
  };
  const pid = packet ? 45 : 42;
  const transcript = { harness, cwd, promptHash, skillDigest, pid, exitCode: 0,
    lines: events[harness].map(row => JSON.stringify(row)) };
  const { proof } = getAdapter(harness).verifyReceipt({ role, permission, cwd, model, promptHash, skillDigest, pid }, transcript);
  const progress = { attempt: task.attempt, state: "pending-review", accepted: { id, pid }, proof,
    report: { ...report, checked: true } };
  return { task, progress, proof, transcript };
}

function adapterUsage(rounds) {
  return { worker: { calls: rounds.length }, coordinator: { calls: 0 }, incomplete: 0, missingTurns: 0,
    workerTurns: rounds.map(({ progress: { accepted: a } }) => digest([a.id, a.pid])), validWakes: [],
    unmatched: { calls: 0 }, callbacks: { late: { calls: 0 }, expired: { calls: 0 }, unknown: { calls: 0 } }, progress: 0 };
}

for (const harness of ["codex", "agy", "dst"]) test(harness + " adapter-v1 verifies two files and a >16 KiB review through L3", t => {
  const { ctx, step, job, path, git, seen, validate, check, commit } = project(t, true);
  adapterTeam(ctx, step, harness);
  git("worktree", "add", "-qb", job.workspace.name, path);
  writeFileSync(join(path, "a"), "2\n");
  writeFileSync(join(path, "b"), "x".repeat(17000) + "\n");
  git("-C", path, "add", "b");
  job.candidate = candidateSnapshot(job).hash;
  const author = seen.author = adapterRound(job, ctx.agents.author);
  job.proof = author.proof;
  assert.equal(validate().action, "test");
  seen.test = check("test");
  assert.equal(validate().action, "review");
  const packet = reviewPacket(job, author, undefined, seen.test);
  assert.deepEqual(packet.files.map(file => file.path), step.files);
  assert.ok(Buffer.byteLength(JSON.stringify(packet)) > 16384);
  const peer = { ...job, id: "audit", attempt: randomUUID(), worker: "independent" };
  const review = (id, verdict) => adapterRound(peer, ctx.agents.independent, packet, id, verdict);
  seen.review = review(author.progress.accepted.id);
  assert.equal(validate().outcome, "blocked");
  seen.review = review(undefined, "changes");
  assert.equal(validate().action, "repair");
  const raw = seen.review = review();
  const gate = validate();
  assert.equal(gate.action, "full");
  for (const alter of [
    r => r.transcript.lines[1] += " ",
    r => r.progress.accepted.id = randomUUID(),
    r => r.progress.report.verdict = "changes",
    r => r.progress.report.candidate = "other",
    r => r.progress.report.passed = false,
    r => r.progress.report.result = "other",
    r => r.task.skillDigest = r.transcript.skillDigest = digest("wrong"),
    r => r.task.sandbox = "workspace-write",
    r => r.progress.accepted.pid++,
    r => delete r.progress.accepted.pid,
    r => r.progress.proof = digest("wrong"),
    r => r.progress.attempt = randomUUID(),
    r => r.progress.state = "running",
  ]) {
    seen.review = structuredClone(raw);
    alter(seen.review);
    assert.equal(validate().outcome, "blocked", String(alter));
  }
  seen.review = raw;
  for (const alter of [
    r => r.progress.report.result = "other",
    r => r.progress.report.tests = "other",
    r => r.progress.report.passed = false,
    r => r.task.excludedViewers = [digest(r.progress.accepted.id.toLowerCase())],
    r => r.task.sandbox = "proposal",
    r => r.task.promptHash = digest("other"),
    r => r.transcript.lines[0] += " ",
    r => r.task.thread = "agy:" + r.progress.accepted.id,
  ]) {
    seen.author = structuredClone(author);
    alter(seen.author);
    const result = validate();
    assert.equal(result.outcome, "blocked", String(alter));
    assert.equal(result.level, 0);
  }
  seen.author = author;
  raw.transcript.lines[0] += " ";
  assert.throws(gate.guard);
  raw.transcript.lines[0] = raw.transcript.lines[0].trimEnd();
  seen.full = check("full");
  assert.equal(validate().action, "commit");
  seen.remote = seen.commit = commit();
  assert.equal(validate().action, "end-to-end");
  seen.e2e = check("end-to-end");
  seen.usage = adapterUsage([author, raw]);
  const result = validate();
  assert.deepEqual([result.level, result.outcome, result.action], [3, "pass", null]);
});

test("inspection binds the independent test receipt even if a replacement has a valid proof", t => {
  const { job, seen, record, validate, check } = project(t);
  seen.test = check("test");
  const legacy = reviewPacket(job, seen.author);
  assert.deepEqual(Object.keys(legacy), ["pin", "files", "tests"]);
  const { pin, ...localTest } = seen.test;
  const packet = reviewPacket(job, seen.author, undefined, seen.test);
  assert.deepEqual(packet, { ...legacy, localTest });
  assert.notEqual(digest(packet), digest(legacy));
  seen.review = record(true);
  const gate = validate();
  assert.equal(gate.action, "full");
  const { proof, ...changed } = { ...seen.test, output: digest("different TAP") };
  Object.assign(seen.test, changed, { proof: digest(changed) });
  assert.throws(gate.guard);
  assert.equal(validate().outcome, "blocked");
});

test("runCheckAsync yields to the event loop and produces the same receipts on success and failure", async t => {
  const { ctx, job, path, step, check, commit } = project(t);
  const run = () => runCheckAsync(ctx, job, step, "test");
  const expected = check("test");
  let tick = false;
  let starts = 0;
  ctx.check = () => { if (!tick) starts++; return true; };
  setImmediate(() => { tick = true; });
  const results = await Promise.all([run(), run()]);
  assert.ok(tick);
  assert.equal(starts, 2, "both checks yield before their second authorization");
  for (const receipt of results) assert.equal(JSON.stringify(receipt), JSON.stringify(expected));
  writeFileSync(join(path, "a"), "bad\n");
  job.candidate = candidateSnapshot(job).hash;
  const failed = await run();
  assert.equal(failed.exit, 1);
  assert.equal(JSON.stringify(failed), JSON.stringify(check("test")));
  let checks = 0;
  ctx.check = () => ++checks < 3;
  await assert.rejects(run());
  assert.equal(checks, 3);
  ctx.check = () => true;
  writeFileSync(join(path, "a"), "2\n");
  job.candidate = candidateSnapshot(job).hash;
  assert.deepEqual(await runCheckAsync(ctx, job, step, "full"), check("full"));
  commit();
  assert.deepEqual(await runCheckAsync(ctx, job, step, "end-to-end"), check("end-to-end"));
});

test("runCheckAsync rejects a launch error without a pid or close event", { timeout: 5000 }, async t => {
  const { ctx, job, step } = project(t);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const start = t.mock.method(childProcess, "spawn", () => {
    queueMicrotask(() => child.emit("error", new Error("launch failed")));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(runCheckAsync(ctx, job, step, "test"), /Workflow proof/);
  assert.equal(start.mock.callCount(), 1);
  child.emit("close", 0);
});

test("runCheckAsync rejects changed worktree identity and oversized TAP output", async t => {
  const { ctx, job, path, step, check } = project(t);
  const run = () => runCheckAsync(ctx, job, step, "test");
  let checks = 0;
  ctx.check = () => {
    if (++checks === 2) writeFileSync(join(path, "a"), "2\n");
    return true;
  };
  await assert.rejects(run());
  assert.equal(checks, 2);
  ctx.check = () => true;
  writeFileSync(join(path, step.tests[0]), 'process.stdout.write("x".repeat(8 * 1024 * 1024));\n');
  job.candidate = candidateSnapshot(job).hash;
  assert.throws(() => check("test"));
  await assert.rejects(run());
});

test("explicit ctx.repo must be an absolute path without NUL bytes", async () => {
  const { repoOf } = await import("../src/workflow-events.mjs");
  for (const repo of ["", "relative", "/bad\0dir", null, 1, []]) assert.throws(() => repoOf({ repo }));
  assert.equal(repoOf({ repo: undefined }), process.cwd());
  assert.equal(repoOf({ repo: home }), home);
});

test("explicit ctx.repo drives a workflow and independent async checks from another directory", async t => {
  const { driveWorkflow } = await import("../src/workflow-runner.mjs");
  const { createFlow, workflowState } = await import("../src/workflow-events.mjs");
  const { workflowStore } = await import("../src/workflow-store.mjs");
  const { resource, retireTree } = await import("../src/workflow-resources.mjs");
  const { bind } = await import("../src/tickets.mjs");
  const { bindingID } = await import("../src/worker-state.mjs");
  const { writePolicy } = await import("../src/local-policy.mjs");
  const { job, ctx, step, root, git, commit } = project(t, true);
  adapterTeam(ctx, step, "codex");
  ctx.agents.lead = { ...ctx.agents.author, harness: "agy", role: "coordinator", permission: "intent" };
  const lead = randomUUID();
  bind(lead, false, "agy");
  ctx.owner = "agy:" + lead;
  ctx.binding = bindingID();
  writePolicy(".workflow-" + ctx.plan, { id: ctx.policy, binding: ctx.binding, thread: ctx.owner,
    grants: ["show"], config: { workflow: { coordinator: "lead" }, agents: ctx.agents } });
  const elsewhere = mkdtempSync(join(home, "elsewhere-"));
  process.chdir(elsewhere);
  const db = workflowStore();
  t.after(() => db.close());
  const cap = { developer: 1, reviewer: 1, windows: 1, trees: 1 };
  const rounds = new Map();
  let remote = null;
  Object.assign(ctx, {
    repo: root, base: job.base, deadline: Date.now() + 120000, now: Date.now, repairs: 1,
    limits: { machine: cap, repository: cap, plan: cap, template: cap },
    capabilities: () => Object.values(ctx.agents),
    create(name, target) {
      git("-C", root, "worktree", "add", "-qb", name, job.workspace.path, target.sha);
      return job.workspace;
    },
    launch(slot, packet, agent) {
      if (!packet) {
        writeFileSync(join(slot.workspace.path, "a"), "2\n");
        writeFileSync(join(slot.workspace.path, "b"), "extra\n");
        git("-C", slot.workspace.path, "add", "b");
      }
      const raw = adapterRound(slot, agent, packet);
      raw.task.thread = ctx.owner;
      rounds.set(slot.attempt, raw);
      const { id, pane, window, promptHash } = raw.task;
      const { id: viewer, pid } = raw.progress.accepted;
      return { instance: slot.attempt, id, pane, window, promptHash, viewer, pid };
    },
    observe: ({ attempt }) => ({ ended: true, gone: true, released: true, attempt, proof: rounds.get(attempt).proof }),
    round: slot => rounds.get(slot.attempt),
    commit, push: (_, sha) => { remote = sha; }, remote: () => remote,
    usage: () => adapterUsage([...rounds.values()]),
  });
  const spec = { version: 1, name: ctx.plan, deadline: ctx.deadline, repairs: 1, supplements: 1, calls: ctx.calls,
    steps: [{ ...step, needs: [] }], coordinator: "lead", agents: ctx.agents, resources: cap };
  createFlow(db, ctx, spec);
  const state = () => workflowState(db, ctx);
  assert.equal(state().repo, root);
  assert.throws(() => workflowState(db, { ...ctx, repo: undefined }));
  assert.throws(() => createFlow(db, { ...ctx, plan: "other" }, { ...spec, name: "other" }));
  for (let sequence = 1; sequence <= 16 && state().status !== "completed"; sequence++) {
    driveWorkflow(db, ctx, { source: "resource", id: randomUUID(), sequence, task: step.id,
      revision: state().tasks.draft.revision, expires: ctx.deadline });
    assert.equal(process.cwd(), elsewhere);
    if (sequence === 3) {
      const slot = resource(db, step.id, ctx.repo);
      assert.equal(slot.state, "closed");
      assert.equal(resource(db, step.id), undefined);
      const author = ctx.round(slot);
      const receipt = await runCheckAsync(ctx, slot, step, "test");
      assert.equal(validateGoal(ctx, step, { job: slot, author, test: receipt }).action, "review");
      assert.equal(validateGoal({ ...ctx, repo: elsewhere }, step, { job: slot, author }).outcome, "blocked");
      await assert.rejects(runCheckAsync({ ...ctx, repo: elsewhere }, slot, step, "test"));
    }
  }
  assert.equal(state().status, "completed");
  const accepted = resource(db, step.id, root);
  assert.equal(accepted.state, "accepted");
  assert.equal(state().tasks.draft.level, 3);
  ctx.treeDelay = 0;
  ctx.verify = slot => ({ attempt: slot.attempt, candidate: slot.candidate, verdict: "pass",
    commit: remote, dependencies: 0 });
  assert.equal(retireTree(db, ctx, accepted).state, "removed");
  driveWorkflow(db, ctx, { source: "resource", id: randomUUID(), sequence: 17, task: step.id,
    revision: state().tasks.draft.revision, expires: ctx.deadline });
  assert.equal(state().status, "completed");
  assert.equal(process.cwd(), elsewhere);
});

test("actual raw rounds, candidate, independent review, test commands, commit and remote pin each layer", t => {
  const { validate, seen, job, check, record, commit, ctx } = project(t);
  assert.equal(validate().action, "test");
  seen.test = check("test");
  assert.equal(validate().action, "review");
  seen.review = record(true, "changes");
  assert.equal(validate().outcome, "fail");
  seen.review = record(true);
  assert.equal(validate().action, "full");
  seen.full = check("full");
  assert.equal(validate().action, "commit");
  seen.commit = commit();
  assert.equal(validate().action, "push");
  seen.remote = seen.commit;
  assert.equal(validate().action, "end-to-end");
  seen.e2e = check("end-to-end");
  const turns = [seen.author, seen.review].map(({ progress: { accepted } }) => digest([accepted.id, accepted.turn]));
  seen.usage = { worker: { calls: 2 }, coordinator: { calls: 24 }, incomplete: 0, missingTurns: 0,
    workerTurns: turns, validWakes: [],
    unmatched: { calls: 0 }, callbacks: { late: { calls: 0 }, expired: { calls: 0 },
      unknown: { calls: 0 } }, progress: 0 };
  assert.equal(validate().level, 3);
  assert.equal(validate().outcome, "pass");
  seen.usage.workerTurns = [turns[0], turns[0]];
  assert.equal(validate().outcome, "inconclusive");
  seen.usage.workerTurns = [turns[0], digest(["unrelated", "turn"])];
  assert.equal(validate().outcome, "inconclusive");
  seen.usage.workerTurns = turns;
  seen.required = { workers: turns, wakes: [digest("missed-wake")] };
  assert.equal(validate().outcome, "inconclusive");
  seen.usage.validWakes = seen.required.wakes;
  assert.equal(validate().outcome, "pass");
  seen.required.floor = 24;
  seen.usage.coordinator.calls = 23;
  assert.equal(validate().outcome, "inconclusive");
  seen.usage.coordinator.calls = 24;
  seen.usage.progress = 1;
  assert.equal(validate().outcome, "blocked");
  seen.usage.progress = 0;
  seen.usage.callbacks.late.calls = 1;
  assert.equal(validate().outcome, "blocked");
  seen.usage.callbacks.late.calls = 0;
  seen.usage.coordinator.calls++;
  assert.equal(validate().outcome, "blocked");
  seen.usage.coordinator.calls--;
  seen.usage.missingTurns++;
  assert.equal(validate().outcome, "inconclusive");
  seen.remote = job.base;
  assert.equal(validate().outcome, "blocked");
  ctx.check = () => false;
  assert.throws(() => check("full"));
});

test("model claims, changed tests, self-review and out-of-scope files cannot be accepted", t => {
  const { validate, seen, check, record, path } = project(t);
  seen.test = { passed: true };
  assert.notEqual(validate().outcome, "pass");
  seen.test = check("test");
  seen.review = record(true);
  seen.review.task.pane = seen.author.task.pane;
  assert.equal(validate().outcome, "blocked");
  seen.review = record(true);
  writeFileSync(join(path, "outside"), "extra");
  assert.equal(validate().outcome, "blocked");
  rmSync(join(path, "outside"));
  seen.author.progress.report.result = "invented";
  assert.equal(validate().outcome, "blocked");
});

test("authorization and independent Worker identity are checked again at the action boundary", t => {
  const { validate, check, seen, record, ctx, job } = project(t);
  seen.test = check("test");
  seen.review = record(true);
  const gate = validate();
  assert.equal(gate.action, "full");
  seen.review.progress.report.tests = "replaced";
  assert.throws(gate.guard);
  seen.review = record(true);
  job.worker = "other";
  assert.equal(validate().outcome, "blocked");
  job.worker = "author";
  ctx.check = (_, action) => action !== "full";
  assert.throws(() => check("full"));
});

test("required artifacts, full diff and actual test results outrank model reports", t => {
  const { validate, step, path, job, seen, check } = project(t);
  step.artifacts = ["missing"];
  assert.equal(validate().outcome, "fail");
  step.artifacts = ["a"];
  assert.equal(validate().outcome, "pass");
  writeFileSync(join(path, "a"), "2   \n");
  job.candidate = candidateSnapshot(job).hash;
  assert.equal(validate().outcome, "fail");
  writeFileSync(join(path, "a"), "bad\n");
  job.candidate = candidateSnapshot(job).hash;
  seen.test = check("test");
  assert.equal(validate().outcome, "fail");
});

for (const deny of ["withdraw", "withdraw-review", "inspect", "wrong-viewer", "wrong-turn", "commit", "push", "lost-commit", "lost-push",
  "pause", "pause-resume", "changed-review", "missing-turn", "incomplete-wake", "changed-wake", "valid-wake",
  "downstream", "retired", "dependent-replan", "agy-lead", "R7.2", null])
test("local rejection, repair and recheck with " + (deny ?? "verified Git delivery"), async t => {
  const { driveWorkflow, recoverDelivery } = await import("../src/workflow-runner.mjs");
  const { workflowStore } = await import("../src/workflow-store.mjs");
  const { createFlow, workflowState, setFlowPaused } = await import("../src/workflow-events.mjs");
  const { resource, retireTree } = await import("../src/workflow-resources.mjs");
  const { bindingID, save } = await import("../src/worker-state.mjs");
  const { writePolicy } = await import("../src/local-policy.mjs");
  const { ctx, git, step, root, job, path, seen, record, commit, history } = project(t, true, deny === "R7.2");
  const lead = deny === "agy-lead";
  const configured = !deny || !!history || lead;
  const page = history && process.env.R8_REAL_LAB === "1" && localTools(t, home);
  const minutes = page ? 15 : 2;
  const mutation = join(home, "mutant");
  if (history) assert.equal(exerciseBoundary(mutation, history, history.base), "changes");
  let db = workflowStore();
  t.after(() => db.close());
  const remote = join(home, "remote.git");
  git("init", "--bare", "-q", remote);
  git("remote", "add", "origin", remote);
  const records = new Map();
  const launches = [];
  const cli = join(import.meta.dirname, "../bin/workmux-callback.mjs");
  const call = (thread, ...args) => execFileSync(process.execPath, [cli, ...args], {
    encoding: "utf8", stdio: "pipe", env: { ...process.env, CODEX_THREAD_ID: thread },
  });
  let inspections = 0;
  function inspectActive(raw) {
    const { task, progress, rows, file } = raw;
    const running = { attempt: task.attempt, state: "running", accepted: progress.accepted };
    save(task.attempt + ".workflow-round", { task, progress: running });
    const write = items => writeFileSync(file, items.map(r => JSON.stringify(r) + "\n").join(""));
    const command = thread => call(thread, "workflow", "inspect", task.id, "--repo", root);
    write(rows.slice(0, 3));
    assert.throws(() => call(ctx.owner, "worker", "status", task.id));
    assert.throws(() => command(ctx.owner));
    assert.throws(() => command(randomUUID()));
    const packet = JSON.parse(page ? page("review", root, [cli, "workflow", "inspect", task.id, "--repo", root], progress.accepted.id)
      : command(progress.accepted.id));
    assert.deepEqual(packet, reviewPacket(job, seen.author, undefined, seen.test));
    const record = (original, changes, current = original.progress) =>
      save(original.task.attempt + ".workflow-round", { task: { ...original.task, ...changes }, progress: current });
    for (const changes of [{ templateHash: "x" }, { workspace: { path: root, sha: "c".repeat(40) } }]) {
      record(raw, changes, running);
      assert.throws(() => command(progress.accepted.id));
    }
    record(raw, { model: "default" }, running);
    const other = { ...rows[1], payload: { ...rows[1].payload, model: "other" } };
    write([rows[0], other, rows[2]]);
    assert.throws(() => command(progress.accepted.id));
    record(raw, {}, running);
    write([...rows.slice(0, 3), other]);
    assert.throws(() => command(progress.accepted.id));
    write(rows.slice(0, 3));
    record(seen.author, { templateHash: "x" });
    assert.throws(() => command(progress.accepted.id));
    record(seen.author, {});
    save(task.id + ".intent", { state: "retained", attempt: task.attempt });
    assert.throws(() => command(progress.accepted.id));
    rmSync(join(".local", "workmux-callback", task.id + ".intent"));
    write(rows);
    assert.throws(() => command(progress.accepted.id));
    save(task.attempt + ".workflow-round", { task, progress });
    inspections++;
  }
  let commits = 0, pushes = 0, wakes = 0, reopens = 0;
  const cap = { developer: 1, reviewer: 1, windows: 1, trees: 1 };
  Object.assign(ctx, {
    check: (target, action) => !(target.id === "draft" && action === deny),
    wake() { wakes++; return true; },
    deadline: Date.now() + minutes * 60000, now: Date.now, base: job.base, repairs: 1,
    limits: { machine: cap, repository: cap, plan: cap, template: cap },
    create(name, target) {
      const path = join(root, ".worktrees", name);
      git("worktree", "add", "-qb", name, path, target.sha);
      if (deny === "pause") setFlowPaused(db, ctx, true);
      return { name, path, sha: target.sha };
    },
    launch(slot, packet, selected, planned) {
      if (ctx.templates) {
        assert.deepEqual(selected, ctx.templates[slot.worker]);
        assert.equal(planned.id, "draft");
      }
      launches.push(slot.role);
      const review = slot.role === "reviewer";
      let raw;
      if (review) {
        seen.test = JSON.parse(db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind='test'").get(job.attempt).receipt);
        assert.deepEqual(packet, reviewPacket(job, seen.author, undefined, seen.test));
        const expected = launches.length === 2 ? "changes" : "pass";
        const verdict = history ? exerciseBoundary(mutation, history, packet.files[0].after) : expected;
        assert.equal(verdict, expected);
        raw = record(true, verdict, slot);
      } else {
        Object.assign(job, slot);
        const { path } = slot.workspace;
        if (history) writeFileSync(join(path, history.file), slot.repairs ? history.final : history.draft);
        else writeFileSync(join(path, "a"), slot.repairs ? "2\n" : "02\n");
        if (page) assert.match(page(slot.repairs ? "repair" : "draft", path,
          ["--test", "--test-reporter=tap", history.file]), /^# pass 12$/m);
        job.candidate = candidateSnapshot(job).hash;
        seen.author = raw = record(false);
      }
      records.set(slot.attempt, raw);
      if (configured) {
        save(raw.task.attempt + ".workflow-round", { task: raw.task, progress: raw.progress });
      }
      const { id, promptHash, pane, window } = raw.task;
      return { instance: slot.attempt, id, promptHash, pane, window,
        viewer: review && deny === "wrong-viewer" ? randomUUID() : raw.progress.accepted.id,
        turn: review && deny === "wrong-turn" ? randomUUID() : raw.progress.accepted.turn };
    },
    observe(slot) {
      return { ended: true, released: true, gone: true, attempt: slot.attempt, proof: records.get(slot.attempt).proof };
    },
    round: slot => records.get(slot.attempt),
    commit() {
      commits++;
      const sha = commit();
      if (deny === "lost-commit") throw Error("lost");
      return sha;
    },
    push(slot, sha) {
      pushes++;
      git("-c", "push.followTags=false", "push", "origin", sha + ":refs/heads/" + slot.workspace.name);
      if (deny === "lost-push") throw Error("lost");
    },
    remote(slot) {
      if (!pushes && deny === "pause-resume") {
        setFlowPaused(db, ctx, true);
        setFlowPaused(db, ctx, false);
      }
      if (!pushes && deny === "changed-review") {
        const peer = [...records.values()].at(-1);
        peer.progress.report.tests = "changed";
      }
      return git("ls-remote", "--refs", "origin", "refs/heads/" + slot.workspace.name).split("\t")[0] || null;
    },
    usage: () => ({ coordinator: { calls: 0 }, worker: { calls: records.size }, incomplete: 0, missingTurns: 0,
      workerTurns: [...records.values()].map(({ progress: { accepted: a } }) => digest([a.id, a.turn])), validWakes: [],
      unmatched: { calls: 0 }, callbacks: { late: { calls: 0 }, expired: { calls: 0 }, unknown: { calls: 0 } },
      progress: 0 }),
  });
  let spec = { version: 1, name: ctx.plan, deadline: ctx.deadline, repairs: 1, supplements: 1,
    calls: 24, steps: [{ ...step, needs: [], developer: "author", reviewer: "independent" }] };
  if (page) delete ctx.create;
  let supplements = 0;
  if (deny === "missing-turn") {
    const original = ctx.usage;
    ctx.usage = () => {
      const usage = original();
      usage.workerTurns[0] = digest(["other", "turn"]);
      return usage;
    };
    ctx.supplement = () => { supplements++; return true; };
  }
  if (history) ctx.usage = () => sampleUsage(join(home, "usage.sqlite"), records);
  if (deny?.endsWith("-wake")) {
    const original = ctx.usage;
    let reads = 0;
    ctx.intervention = () => "replan";
    ctx.usage = () => {
      const usage = original();
      if (deny === "incomplete-wake") usage.incomplete = 1;
      usage.coordinator.calls = deny === "changed-wake" && ++reads > 1 ? 24 : 23;
      return usage;
    };
  }
  const downstream = ["downstream", "retired", "dependent-replan"].includes(deny);
  if (downstream) {
    if (deny !== "retired") cap.trees = 2;
    spec.steps.push({ ...spec.steps[0], id: "finish", needs: ["draft"] });
  }
  if (configured) {
    const { compileWorkflow } = await import("../src/workflow-config.mjs");
    const session = randomUUID();
    ctx.owner = lead ? "agy:" + session : session;
    if (lead) call("", "bind", "--agent", "agy", "--thread", session);
    else call(ctx.owner, "bind");
    ctx.binding = bindingID();
    ctx.policy = randomUUID();
    const common = { harness: "codex", model: "explicit-model", prompt: "Only the assigned task", concurrency: 1 };
    const agents = {
      author: { ...common, role: "developer", permission: "workspace-write" },
      independent: { ...common, role: "reviewer", permission: "read-only" },
    };
    ctx.templates = agents;
    ctx.capabilities = () => Object.values(agents);
    const config = { agents, resources: cap, policy: { minutes, repairs: 1, supplements: 1, calls: 24 },
      validators: { node: { tests: step.tests, e2e: step.e2e, artifacts: step.files } },
      workflow: { name: ctx.plan, steps: [{ id: "draft", needs: [], files: step.files,
        developer: "author", reviewer: "independent", validator: "node" }] } };
    if (lead) {
      agents.lead = { ...common, role: "coordinator", harness: "agy", permission: "intent", model: "default" };
      config.workflow.coordinator = "lead";
    }
    writePolicy(".workflow-" + ctx.plan, { id: ctx.policy, binding: ctx.binding, thread: ctx.owner, grants: ["show"], config });
    spec = compileWorkflow(JSON.stringify(config), config, ctx.deadline - minutes * 60000);
  }
  createFlow(db, ctx, spec);
  const state = () => workflowState(db, ctx);
  for (let i = 1; i <= 25 && state().tasks.draft.status !== "completed"; i++) {
    if (i === 2 && deny === "withdraw") ctx.check = (_, action) => action !== "develop";
    if (i === 6 && deny === "withdraw-review") ctx.check = (_, action) => action !== "review";
    if (deny === "inspect") ctx.check = (_, action) => action !== "inspect";
    const event = { source: "resource", id: randomUUID(), sequence: i, task: "draft",
      revision: state().tasks.draft.revision, expires: ctx.deadline };
    try {
      if (history) {
        for (const source of ["progress", "ack", "timeout"]) {
          driveWorkflow(db, ctx, { ...event, id: randomUUID(), source,
            expires: source === "timeout" ? 1 : ctx.deadline });
        }
        assert.equal(wakes, 0);
      }
      driveWorkflow(db, ctx, event);
      if (history) {
        db.close();
        db = workflowStore();
        reopens++;
      }
      driveWorkflow(db, ctx, event);
      if (configured && inspections * 2 + 2 === launches.length) inspectActive([...records.values()].at(-1));
    } catch (error) {
      if (deny?.startsWith("lost-")) {
        assert.equal(error.message, "lost");
        const id = state().tasks.draft.pending;
        assert.ok(id);
        const { reconcileEffect } = await import("../src/workflow-events.mjs");
        assert.throws(() => reconcileEffect(db, ctx, id, () => ({ id, confirmed: true })));
        recoverDelivery(db, ctx, id);
        continue;
      }
      if (configured) throw error;
      assert.match(error.message, /scope|requires|confirmed/);
      break;
    }
  }
  if (deny?.endsWith("-wake")) {
    assert.equal(wakes, deny === "valid-wake" ? 1 : 0);
    assert.equal(state().tasks.draft.status, {
      "valid-wake": "escalate", "changed-wake": "uncertain", "incomplete-wake": "budget",
    }[deny]);
    if (wakes) assert.equal(state().wakes, 1);
    return;
  }
  if (downstream) {
    const notify = sequence => driveWorkflow(db, ctx, { source: "resource", id: randomUUID(), sequence,
      task: "finish", revision: state().tasks.finish.revision, expires: ctx.deadline });
    assert.equal(state().tasks.draft.status, "completed");
    notify(1);
    notify(2);
    const draft = resource(db, "draft");
    if (deny === "retired") {
      assert.equal(resource(db, "finish").state, "queued");
      ctx.treeDelay = 0;
      ctx.verify = slot => ({ attempt: slot.attempt, candidate: slot.candidate, verdict: "pass",
        commit: ctx.remote(slot), dependencies: 0 });
      assert.equal(retireTree(db, ctx, draft).state, "removed");
      notify(3);
    }
    assert.equal(resource(db, "finish").state, "running");
    notify(4);
    assert.equal(resource(db, "finish").state, "closed");
    assert.equal(state().tasks.draft.status, "completed");
    assert.equal(records.size, 5);
    if (deny === "dependent-replan") {
      ctx.intervention = slot => slot.id === "finish" ? "replan" : undefined;
      notify(5);
      notify(6);
      assert.equal(wakes, 1);
      assert.equal(state().wakes, 1);
      assert.equal(state().tasks.draft.status, "completed");
      assert.equal(state().tasks.finish.status, "escalate");
      return;
    }
    for (let sequence = 5; sequence < 25 && state().status !== "completed"; sequence++) notify(sequence);
    assert.equal(state().status, "completed");
    const pin = state().tasks.draft.evidence;
    driveWorkflow(db, ctx, { source: "resource", id: randomUUID(), sequence: 100, task: "draft",
      revision: state().tasks.draft.revision, expires: ctx.deadline });
    assert.equal(state().tasks.draft.evidence, pin);
    assert.equal(state().status, "completed");
    assert.equal(commits, 2);
    assert.equal(pushes, 2);
    assert.equal(wakes, 0);
    if (deny === "retired") {
      git("update-ref", "refs/heads/" + draft.workspace.name, draft.base);
      notify(101);
      assert.equal(state().tasks.draft.status, "blocked");
      assert.equal(state().tasks.finish.status, "frozen");
    }
    return;
  }
  if (deny === "withdraw") {
    assert.deepEqual(launches, []);
    assert.equal(resource(db, "draft").state, "queued");
    return;
  }
  if (["withdraw-review", "inspect"].includes(deny)) {
    assert.deepEqual(launches, ["developer"]);
    assert.equal(commits, 0);
    return;
  }
  if (["wrong-viewer", "wrong-turn"].includes(deny)) {
    assert.equal(state().tasks.draft.status, "blocked");
    assert.equal(commits + pushes, 0);
    return;
  }
  if (deny === "missing-turn") {
    assert.equal(state().tasks.draft.status, "inconclusive");
    assert.equal(supplements, 1);
    assert.equal(wakes, 0);
    assert.equal(launches.length, 4);
    return;
  }
  if (deny === "pause") {
    assert.equal(state().status, "paused");
    assert.deepEqual(launches, []);
    return;
  }
  if (["commit", "push", "pause-resume", "changed-review"].includes(deny)) {
    assert.equal(commits, deny === "commit" ? 0 : 1);
    assert.equal(pushes, 0);
    assert.notEqual(state().status, "completed");
    return;
  }
  assert.equal(state().status, "completed", JSON.stringify(state().tasks));
  assert.equal(state().tasks.draft.repairs, 1);
  assert.deepEqual(launches, ["developer", "reviewer", "developer", "reviewer"]);
  assert.equal(commits, 1);
  assert.equal(pushes, 1);
  if (configured) assert.equal(inspections, 2);
  if (configured && !lead) {
    const view = JSON.parse(call(ctx.owner, "workflow", "show", ctx.plan));
    assert.equal(view.status, "completed");
    assert.equal(view.tasks[0].level, 3);
    assert.equal(view.usage.coordinator.calls, 0);
    assert.equal(view.usage.worker.calls, 4);
    assert.doesNotMatch(JSON.stringify(view), /explicit-model|Only the assigned|\.test\.mjs|promptHash/);
  }
  assert.equal(resource(db, "draft").state, "accepted");
  assert.equal(ctx.remote(resource(db, "draft")), git("-C", path, "rev-parse", "HEAD"));
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 2);
  if (history) {
    const sha = ctx.remote(resource(db, "draft"));
    if (page) {
      const handoff = JSON.parse(page("handoff", root, [cli, "workflow", "show", ctx.plan], ctx.owner));
      assert.equal(handoff.status, "completed");
      assert.equal(handoff.occupied.trees, 1);
      assert.equal(git("rev-parse", sha + "^{tree}"), history.after);
      for (const doc of ["plan", "handoff"])
        assert.match(git("show", sha + ":docs/dev/multi-agent-" + doc + ".md"), /R7\.2/);
      const full = db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind='full'").get(job.attempt);
      assert.equal(JSON.parse(full.receipt).passed, 389);
      t.diagnostic("Verified complete f2a55e5 and 820b01c trees, original suite 389/389 and both R7.2 documents");
    }
    assert.equal(git("rev-parse", sha + "^"), job.base);
    assert.equal(git("diff", "--name-only", job.base, sha), history.file);
    assert.equal(git("show", sha + ":" + history.file), history.final.trim());
    assert.equal(git("-C", path, "status", "--porcelain"), "");
    assert.equal(wakes, 0);
    assert.equal(state().wakes, 0);
    assert.equal(records.size, 4);
    assert.equal(db.prepare("SELECT count(*) n FROM rounds").get().n, 4);
    assert.ok(reopens > 10);
    t.diagnostic("R7.2 synthetic rounds=4, SQLite reopens=" + reopens +
      ", no-op events=" + reopens * 3 + ", coordinator wakes=0, commits=1, pushes=1");
  }
  git("--git-dir", remote, "update-ref", "refs/heads/" + job.workspace.name, job.base);
  driveWorkflow(db, ctx, { source: "resource", id: randomUUID(), sequence: 99, task: "draft",
    revision: state().tasks.draft.revision, expires: ctx.deadline });
  assert.equal(state().tasks.draft.status, "blocked");
  if (configured && !lead) assert.match(call(ctx.owner, "workflow", "watch", ctx.plan), /远端版本未确认/);
  assert.notEqual(state().status, "completed");
  assert.equal(pushes, 1);
});

test("a successor's independent reviewer has its own generation and pins the new author", t => {
  const { job, seen, record, check, validate } = project(t);
  job.generation = 2;
  seen.author = record(false);
  seen.test = check("test");
  seen.review = record(true);
  seen.review.task.generation = 1;
  assert.equal(validate().action, "full");
  seen.review.task.pin.generation = 1;
  assert.equal(validate().outcome, "blocked");
});

for (const agent of ["agy", "dst"]) test("a " + agent + " one-shot proposal needs its exact runner, model and tested bytes", async t => {
  const { seen, ctx, step, job, check, record, validate, commit, git } = project(t);
  const { snapshot } = await import("../src/development.mjs");
  const { save } = await import("../src/worker-state.mjs");
  const { runnerReport } = await import("../src/worker-receipt.mjs");
  const { checkInbox } = await import("../src/tickets.mjs");
  checkInbox(true);
  const task = seen.author.task;
  const developer = { harness: agent, permission: "proposal", role: "developer", model: "default",
    prompt: "本轮目标", concurrency: 1 };
  Object.assign(task, { agent, edit: "a", testFile: step.tests[0], model: "default", templateHash: digest(developer) });
  step.developer = "author";
  ctx.agents = { author: developer };
  const accepted = { pid: 42, id: (agent === "dst" ? "session-" : "") + randomUUID() };
  const runner = { ...accepted, attempt: task.attempt, agent, pane: task.pane, window: task.window,
    promptHash: task.promptHash, report: { result: "checked", tests: "unit", passed: true },
    check: { exit: 0, hash: snapshot(task) } };
  function saveRunner() {
    save("draft.runner", runner);
    const proof = job.proof = digest(runner);
    seen.author = { task, proof, progress: { accepted, attempt: task.attempt, proof, state: "pending-review",
      report: runnerReport(task, runner) } };
  }
  saveRunner();
  assert.equal(validate().action, "test");
  task.model = "other";
  assert.equal(validate().outcome, "blocked");
  task.model = "default";
  runner.check.hash = "e".repeat(64);
  saveRunner();
  assert.equal(validate().outcome, "blocked");
  runner.check.hash = snapshot(task);
  saveRunner();
  seen.test = check("test");
  seen.review = record(true);
  assert.equal(validate().action, "full");
  seen.full = check("full");
  seen.commit = commit();
  assert.equal(validate().action, "push");
  seen.remote = seen.commit;
  seen.e2e = check("end-to-end");
  const peer = seen.review.progress.accepted;
  seen.usage = { worker: { calls: 2 }, coordinator: { calls: 0 }, incomplete: 0, missingTurns: 0,
    workerTurns: [digest([accepted.id, accepted.pid]), digest([peer.id, peer.turn])], validWakes: [],
    unmatched: { calls: 0 }, callbacks: { late: { calls: 0 }, expired: { calls: 0 }, unknown: { calls: 0 } }, progress: 0 };
  assert.equal(validate().outcome, "pass");
  git("worktree", "remove", "--", job.workspace.path);
  Object.assign(job, { role: "developer", tree: false, state: "removed", commit: seen.commit });
  assert.equal(validate().outcome, "pass");
  save("draft.runner", { ...runner, pid: 43 });
  assert.equal(validate().outcome, "blocked");
});

test("a configured Codex author must match the template and the raw turn model", t => {
  const { ctx, seen, step, validate } = project(t);
  step.developer = "author";
  ctx.agents = { author: { harness: "codex", permission: "workspace-write", role: "developer",
    model: "explicit-model", prompt: "author", concurrency: 1 } };
  const task = seen.author.task;
  task.templateHash = digest(ctx.agents.author);
  task.model = "explicit-model";
  assert.equal(validate().outcome, "blocked");
  task.model = "default";
  assert.equal(validate().outcome, "blocked");
});

for (const agent of ["agy", "dst"]) test(agent + " peer must read exactly the private packet in a fresh verified round", async t => {
  const { ctx, step, job, seen, check, validate, record } = project(t);
  const { installEngine } = await import("./fixtures/workflow-engine.mjs");
  const { runPacketReview } = await import("../src/workflow-review.mjs");
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
    for (const key of ["SESSION", "FAULT", "VERDICT"]) delete process.env[key];
  });
  installEngine(home, agent);
  process.env.PATH = home + ":" + before;
  seen.test = check("test");
  const peer = record(true).task;
  peer.excludedViewers = [digest(seen.author.progress.accepted.id.toLowerCase())];
  const template = { harness: agent, permission: "read-only", role: "reviewer", prompt: "核对实际候选",
    model: agent === "agy" ? "gemini-4-neon-high" : "default", concurrency: 1 };
  ctx.agents = { independent: template };
  step.reviewer = "independent";
  const packet = reviewPacket(job, seen.author, undefined, seen.test);
  const run = async (fault = "", verdict = "pass", guard = () => true) => {
    process.env.FAULT = fault;
    process.env.VERDICT = verdict;
    process.env.SESSION = (agent === "agy" ? "" : "session-") + randomUUID();
    return runPacketReview(peer, template, packet, { check: guard, isolated: true });
  };
  for (const fault of ["changed", "candidate", "missing", "path", "exit", agent === "agy" ? "model" : "slice"])
    await assert.rejects(run(fault), undefined, fault);
  await assert.rejects(run("", "pass", () => false));
  await assert.rejects(runPacketReview(peer, template, packet, { check: () => true }));
  const historical = (agent === "agy" ? "" : "session-") + randomUUID();
  process.env.SESSION = historical;
  process.env.FAULT = "";
  let admitted = false;
  await assert.rejects(runPacketReview({ ...peer, excludedViewers: [digest(historical)] }, template,
    packet, { check: () => true, isolated: true, accepted() { admitted = true; } }));
  assert.equal(admitted, false);
  const huge = { ...packet, files: [{ path: "a", before: null, after: "x".repeat(270000) }] };
  await assert.rejects(runPacketReview(peer, template, huge, { check: () => true, isolated: true }));
  seen.review = await run("", "changes");
  assert.equal(validate().action, "repair");
  const raw = seen.review = await run();
  assert.equal(validate().action, "full");
  for (const alter of [
    r => r.progress.report.verdict = "changes",
    r => r.progress.accepted.pid++,
    r => r.progress.accepted.turn = randomUUID(),
    r => r.task.pane = seen.author.task.pane,
    r => r.task.promptHash = "x",
    r => r.transcript.lines.splice(2, 1),
  ]) {
    seen.review = structuredClone(raw);
    alter(seen.review);
    assert.equal(validate().outcome, "blocked");
  }
  seen.review = raw;
  const gate = validate();
  raw.transcript.lines.pop();
  assert.throws(gate.guard);
});

test("coordinator comparison preserves colons within the session id", t => {
  const { ctx, step, job, seen, validate } = project(t);
  adapterTeam(ctx, step, "agy");
  ctx.owner = "agy:team:lead";
  for (const id of ["TEAM:LEAD", "lead"]) {
    seen.author = adapterRound(job, ctx.agents.author, undefined, id);
    seen.author.task.thread = ctx.owner;
    job.proof = seen.author.proof;
    if (id === "lead") assert.equal(validate().action, "test");
    else assert.equal(validate().outcome, "blocked");
  }
});

test("a coordinator cannot be credited as author or reviewer via a namespaced session", t => {
  const { validate, check, seen, record, ctx } = project(t);
  seen.test = check("test");
  seen.review = record(true);
  const owner = "agy:" + randomUUID();
  ctx.owner = owner;
  assert.equal(validate().outcome, "blocked");
  for (const peer of [seen.author, seen.review]) {
    ctx.owner = "agy:" + peer.progress.accepted.id.toUpperCase();
    seen.author.task.thread = seen.review.task.thread = ctx.owner;
    assert.equal(validate().outcome, "blocked");
  }
  seen.author.task.thread = seen.review.task.thread = ctx.owner = owner;
  assert.equal(validate().action, "full");
});
