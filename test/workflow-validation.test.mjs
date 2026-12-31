import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const { validateGoal, runCheck, reviewPacket } = await import("../src/workflow-validation.mjs");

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
      packet = reviewPacket(job, seen.author);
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
  "downstream", "retired", "dependent-replan", "R7.2", null])
test("local rejection, repair and recheck with " + (deny ?? "verified Git delivery"), async t => {
  const { driveWorkflow, recoverDelivery } = await import("../src/workflow-runner.mjs");
  const { workflowStore } = await import("../src/workflow-store.mjs");
  const { createFlow, workflowState, setFlowPaused } = await import("../src/workflow-events.mjs");
  const { resource, retireTree } = await import("../src/workflow-resources.mjs");
  const { bindingID, save } = await import("../src/worker-state.mjs");
  const { writePolicy } = await import("../src/local-policy.mjs");
  const { ctx, git, step, root, job, path, seen, record, commit, history } = project(t, true, deny === "R7.2");
  const configured = !deny || !!history;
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
    assert.deepEqual(packet, reviewPacket(job, seen.author));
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
        assert.deepEqual(packet, reviewPacket(job, seen.author));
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
    ctx.owner = randomUUID();
    call(ctx.owner, "bind");
    ctx.binding = bindingID();
    ctx.policy = randomUUID();
    writePolicy(".workflow-" + ctx.plan, { id: ctx.policy, binding: ctx.binding, thread: ctx.owner, grants: ["show"] });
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
  if (configured) {
    assert.equal(inspections, 2);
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
  if (configured) assert.match(call(ctx.owner, "workflow", "watch", ctx.plan), /远端版本未确认/);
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
