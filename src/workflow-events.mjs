import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { atomic } from "./private-db.mjs";
import { digest } from "./local-policy.mjs";
import { uuid } from "./runtime.mjs";
import { parsePlan } from "./worker-plan.mjs";
import { compileWorkflow, isBoundaryGrant } from "./workflow-config.mjs";

const sources = ["user", "github", "validator", "resource", "budget", "timeout", "progress", "ack"];
const actions = {
  pass: ["develop", "test", "review", "full", "commit", "push", "end-to-end", "accept", null],
  fail: ["repair"], inconclusive: ["supplement"], blocked: [null], escalate: ["replan"],
};

function requireFlow(valid) {
  if (!valid) throw new Error("Workflow scope or evidence not confirmed.");
}

export function repoOf(ctx) {
  const repo = ctx?.repo;
  if (repo === undefined) return process.cwd();
  requireFlow(typeof repo === "string" && isAbsolute(repo) && !repo.includes("\0"));
  return repo;
}

function check(ctx, flow, action) {
  requireFlow(flow?.binding && flow.policy && flow.repo === repoOf(ctx) &&
    flow.spec.name === ctx.plan && flow.binding === ctx.binding && flow.policy === ctx.policy &&
    ctx.check(flow, action) === true);
}

export function workflowState(db, ctx) {
  const row = db.prepare("SELECT data FROM flows WHERE repo=? AND plan=?").get(repoOf(ctx), ctx.plan);
  const flow = row && JSON.parse(row.data);
  check(ctx, flow, "show");
  return flow;
}

// Finish the reservation in the same transaction as the verified plan intent.
function finishCoordination(db, ctx, flow) {
  if (!ctx.coordination) return;
  const { id, owner, proof, verify } = ctx.coordination;
  const calls = verify();
  requireFlow(Number.isSafeInteger(calls) && calls >= (flow.callsFloor ?? 1) && calls <= flow.spec.calls &&
    db.prepare("UPDATE flow_coordinates SET owner=NULL, proof=? WHERE id=? AND owner=? AND proof IS NULL")
      .run(proof, id, owner).changes === 1);
  flow.callsFloor = calls;
}

export function checkNewPlan(db, spec, repo = process.cwd()) {
  const ids = new Set(spec.steps.map(s => s.id));
  for (const row of db.prepare("SELECT plan,data FROM flows WHERE repo=?").iterate(repo))
    requireFlow(row.plan !== spec.name && JSON.parse(row.data).spec.steps.every(step => !ids.has(step.id)));
}

export function createFlow(db, ctx, spec) {
  const { name, steps, deadline, repairs, supplements, calls, version } = spec;
  requireFlow(Number.isSafeInteger(deadline) && deadline > ctx.now() &&
    [repairs, supplements, calls].every(n => Number.isSafeInteger(n) && n >= 0) &&
    Number.isSafeInteger(version) && version > 0 && Array.isArray(steps) && steps.length > 0);
  const topology = steps.map(s => s.id + (s.needs.length ? ":" + s.needs.join("+") : "")).join(",");
  const parsed = parsePlan(name, { steps: topology, parallel: "1", minutes: "1" });
  requireFlow(steps.length === parsed.steps.length && steps.every((s, i) =>
    s.id === parsed.steps[i].id && digest(s.needs) === digest(parsed.steps[i].needs) &&
    Array.isArray(s.validators) && s.validators.length === 4 && s.validators.every(v => typeof v === "string" && v)));
  const tasks = Object.fromEntries(steps.map(s => [s.id, { revision: randomUUID(), sequences: {},
    repairs: 0, supplements: 0, status: s.needs.length ? "waiting" : "ready" }]));
  const flow = { spec, tasks, wakes: 0, repo: repoOf(ctx), binding: ctx.binding, policy: ctx.policy, status: "active" };
  flow.scope = digest([flow.repo, name, flow.binding, flow.policy]);
  atomic(db, () => {
    check(ctx, flow, "submit");
    checkNewPlan(db, spec, flow.repo);
    finishCoordination(db, ctx, flow);
    db.prepare("INSERT INTO flows VALUES(?,?,?)").run(flow.repo, name, JSON.stringify(flow));
  });
}

export function reviseFlow(db, ctx, text, grant, expected) {
  return atomic(db, () => {
    const flow = workflowState(db, ctx);
    const old = flow.spec;
    check(ctx, flow, "revise");
    requireFlow(old.version === expected && ["active", "paused"].includes(flow.status) &&
      !Object.values(flow.tasks).some(task => task.pending));
    const boundary = isBoundaryGrant(grant);
    const spec = compileWorkflow(text, grant, old.started, expected + 1);
    requireFlow(spec.name === old.name && spec.coordinator === old.coordinator && spec.deadline > ctx.now() &&
      ["deadline", "repairs", "supplements", "calls"].every(k => spec[k] <= old[k]) &&
      Object.keys(spec.resources).every(k => spec.resources[k] <= old.resources[k]) &&
      same(spec.agents, old.agents) && (boundary || spec.steps.length === old.steps.length));
    // Preserve serialized template hashes even if a coordinator reordered JSON keys.
    spec.agents = old.agents;
    db.prepare("INSERT INTO flow_versions VALUES(?,?,?)").run(flow.scope, old.version, JSON.stringify(flow));
    const priorById = new Map(old.steps.map(s => [s.id, s]));
    const nextIds = new Set(spec.steps.map(s => s.id));
    if (boundary) {
      for (const row of db.prepare("SELECT plan,data FROM flows WHERE repo=? AND plan<>?").iterate(flow.repo, spec.name))
        requireFlow(JSON.parse(row.data).spec.steps.every(other => !nextIds.has(other.id)));
      for (const prior of old.steps) {
        const task = flow.tasks[prior.id];
        if (task.started || task.status === "completed") requireFlow(nextIds.has(prior.id));
        else if (!nextIds.has(prior.id)) delete flow.tasks[prior.id];
      }
    }
    for (const [i, step] of spec.steps.entries()) {
      const prior = boundary ? priorById.get(step.id) : old.steps[i];
      if (!prior) {
        flow.tasks[step.id] = { revision: randomUUID(), sequences: {}, repairs: 0, supplements: 0,
          status: step.needs.every(dep => flow.tasks[dep]?.status === "completed") ? "ready" : "waiting" };
        continue;
      }
      const task = flow.tasks[step.id];
      if (!boundary) {
        requireFlow(step.id === prior.id && prior.needs.every(n => step.needs.includes(n)) &&
          same(step.validators, prior.validators) &&
          (spec.agents[step.developer].permission !== "workspace-write" ||
            old.agents[prior.developer].permission === "workspace-write"));
      }
      if (task.started || task.status === "completed") {
        step.version = prior.version;
        requireFlow(same(step, prior));
        if (task.status !== "escalate") continue;
      }
      task.revision = randomUUID();
      delete task.evidence;
      task.status = step.needs.every(dep => flow.tasks[dep]?.status === "completed") ? "ready" : "waiting";
    }
    if (boundary) requireFlow(spec.steps.some(step => flow.tasks[step.id].status !== "completed"));
    flow.spec = spec;
    finishCoordination(db, ctx, flow);
    save(db, ctx, flow);
    return spec.version;
  });
}

function save(db, ctx, flow) {
  check(ctx, flow, "record");
  db.prepare("UPDATE flows SET data=? WHERE repo=? AND plan=?").run(JSON.stringify(flow), flow.repo, ctx.plan);
}

export function setFlowPaused(db, ctx, paused) {
  atomic(db, () => {
    const flow = workflowState(db, ctx);
    requireFlow(typeof paused === "boolean" && ctx.now() < flow.spec.deadline &&
      flow.status === (paused ? "active" : "paused"));
    check(ctx, flow, paused ? "pause" : "resume");
    for (const task of Object.values(flow.tasks)) task.revision = randomUUID();
    flow.status = paused ? "paused" : "active";
    save(db, ctx, flow);
  });
}

function dependencies(flow, step) {
  return step.needs.map(dep => flow.tasks[dep].evidence);
}

function refresh(flow) {
  let complete = true;
  for (const step of flow.spec.steps) {
    const task = flow.tasks[step.id];
    if (task.status === "completed" && task.upstream !== digest(dependencies(flow, step))) {
      task.status = "frozen";
      task.revision = randomUUID();
    }
    if (!step.needs.every(dep => flow.tasks[dep].status === "completed")) {
      if (task.status !== "waiting" && task.status !== "frozen") {
        task.revision = randomUUID();
        task.status = "frozen";
      }
    } else if (["waiting", "frozen"].includes(task.status)) {
      task.status = task.pending ? "uncertain" : "ready";
      delete task.evidence;
    }
    complete &&= task.status === "completed";
  }
  flow.status = complete ? "completed" : "active";
}

export function dependenciesCurrent(flow, step, recheck) {
  const required = new Set(step.needs);
  for (const other of flow.spec.steps.toReversed()) {
    if (!required.has(other.id)) continue;
    for (const dep of other.needs) required.add(dep);
  }
  for (const other of flow.spec.steps) {
    if (!required.has(other.id)) continue;
    const task = flow.tasks[other.id];
    if (task.status !== "completed") return false;
    if (!stillValid(other, task, recheck)) return false;
  }
  return true;
}

function stillValid(step, task, recheck) {
  try {
    if (recheck(step, task) === true) return true;
  } catch {
    // Missing evidence freezes only this goal and its downstream work.
  }
  task.status = "blocked";
  task.reason = "readback";
  task.revision = randomUUID();
  delete task.evidence;
  return false;
}

function pinResult(flow, step, result) {
  const { outcome, level, action, proof, generation, attempt, candidate } = result;
  requireFlow(Object.hasOwn(actions, outcome) && actions[outcome].includes(action) &&
    Number.isInteger(level) && level >= 0 && level <= 3 && /^[0-9a-f]{64}$/.test(proof) &&
    Number.isSafeInteger(generation) && generation > 0 && typeof attempt === "string" && attempt &&
    (candidate === null || /^[0-9a-f]{64}$/.test(candidate)) &&
    (outcome !== "pass" || action || (level === 3 && candidate)));
  const reason = outcome === "blocked" && ["readback", "record", "permission"].includes(result.reason)
    ? result.reason : undefined;
  return { scope: flow.scope, task: step.id, reason, upstream: digest(dependencies(flow, step)), version: step.version ?? flow.spec.version, policy: flow.policy,
    validators: step.validators, generation, attempt, candidate, outcome, level, action, proof };
}

function observe(db, ctx, event, evaluate) {
  const flow = workflowState(db, ctx);
  if (ctx.version !== undefined) requireFlow(ctx.version === flow.spec.version);
  const now = ctx.now();
  if (flow.status === "completed" && now >= flow.spec.deadline) return;
  if (flow.status === "expired" || now >= flow.spec.deadline) {
    flow.status = "expired";
    save(db, ctx, flow);
    return;
  }
  if (flow.status === "paused") return;
  const { source, id, sequence, revision, expires } = event;
  requireFlow(Object.keys(event).every(key => ["source", "id", "sequence", "revision", "expires", "task"].includes(key)) &&
    sources.includes(source) && uuid.test(id) && Number.isSafeInteger(sequence) &&
    sequence > 0 && Number.isSafeInteger(expires));
  const step = flow.spec.steps.find(s => s.id === event.task);
  const task = step && flow.tasks[step.id];
  if (!task || !db.prepare("INSERT OR IGNORE INTO flow_events VALUES(?,?,?)")
      .run(flow.scope, source, id).changes) return;
  if (["progress", "ack"].includes(source) || expires <= now || task.revision !== revision ||
      (task.sequences[source] ?? 0) >= sequence || task.pending ||
      ["waiting", "frozen", "budget", "escalate"].includes(task.status)) return;
  check(ctx, flow, "validate");
  if (!dependenciesCurrent(flow, step, ctx.recheck)) {
    refresh(flow);
    save(db, ctx, flow);
    return;
  }
  // No event contents reach the verifier. Reopen local evidence at the current revision.
  const result = evaluate(step, task);
  task.sequences[source] = sequence;
  if (!result) {
    save(db, ctx, flow);
    return;
  }
  const pin = pinResult(flow, step, result);
  if (result.usage) {
    const counters = role => Object.fromEntries(["calls", "uncached", "output"].flatMap(key => {
      const value = result.usage[role]?.[key];
      return Number.isSafeInteger(value) && value >= 0 ? [[key, value]] : [];
    }));
    flow.usage = { coordinator: counters("coordinator"), worker: counters("worker") };
    flow.callsFloor = Math.max(flow.callsFloor ?? flow.wakes, flow.usage.coordinator.calls ?? 0);
  }
  const key = digest(pin);
  if (ctx.now() >= Math.min(expires, flow.spec.deadline)) return;
  if (task.evidence === key) {
    save(db, ctx, flow);
    return;
  }
  db.prepare("INSERT OR IGNORE INTO flow_evidence VALUES(?,?,?,?)")
    .run(flow.scope, step.id, key, JSON.stringify(pin));
  task.evidence = key;
  task.upstream = pin.upstream;
  task.revision = randomUUID();
  task.level = pin.level;
  task.reason = pin.reason;
  task.status = pin.outcome === "pass" ? (pin.action ? "waiting-result" : "completed") : pin.outcome;
  let intent;
  if (pin.action) {
    const counter = { repair: "repairs", supplement: "supplements" }[pin.action];
    const token = digest([flow.scope, step.id, pin.version, pin.generation, pin.attempt,
      pin.candidate, pin.action, counter && pin.proof]);
    if (!db.prepare("SELECT 1 FROM effects WHERE id=?").get(token)) {
      const calls = pin.action === "replan" ? ctx.callsUsed() : 0;
      if ((counter && task[counter] >= flow.spec[counter]) || (pin.action === "replan" &&
          (!Number.isSafeInteger(calls) || calls < (flow.callsFloor ?? flow.wakes) || calls >= flow.spec.calls)))
        task.status = "budget";
      else {
        const request = { ...pin, id: token, revision: task.revision };
        if (pin.action === "replan") request.expires = expires;
        db.prepare("INSERT INTO effects VALUES(?,?,?,NULL)").run(flow.scope, token, JSON.stringify(request));
        check(ctx, flow, pin.action);
        task.started = true;
        if (counter) task[counter]++;
        if (pin.action === "replan") {
          flow.wakes++;
          flow.callsFloor = calls + 1;
        }
        task.pending = token;
        task.status = "uncertain";
        intent = request;
      }
    }
  }
  refresh(flow);
  if (flow.status === "completed") {
    for (const other of flow.spec.steps) {
      const done = flow.tasks[other.id];
      if (other.id !== step.id) stillValid(other, done, ctx.recheck);
    }
    refresh(flow);
  }
  if (ctx.now() >= Math.min(expires, flow.spec.deadline)) throw new Error("Expired workflow event.");
  save(db, ctx, flow);
  if (intent) return { intent, guard: result.guard };
}

function pending(db, ctx, id) {
  const flow = workflowState(db, ctx);
  const row = db.prepare("SELECT intent FROM effects WHERE scope=? AND id=? AND confirmed IS NULL").get(flow.scope, id);
  requireFlow(row);
  const intent = JSON.parse(row.intent);
  const task = flow.tasks[intent.task];
  const step = flow.spec.steps.find(s => s.id === intent.task);
  requireFlow(intent.id === task.pending && intent.version === (step.version ?? flow.spec.version));
  return { flow, intent, task };
}

export function reconcileEffect(db, ctx, id, inspect) {
  const original = pending(db, ctx, id);
  check(ctx, original.flow, "reconcile");
  const result = inspect(original.intent);
  requireFlow(result?.id === id && result.confirmed === true);
  return atomic(db, () => {
    const { flow, intent, task } = pending(db, ctx, id);
    check(ctx, flow, "reconcile");
    requireFlow(digest(intent) === digest(original.intent));
    if (["commit", "push"].includes(intent.action)) {
      const kind = intent.action === "push" ? "remote" : "commit";
      const row = db.prepare("SELECT receipt FROM flow_checks WHERE attempt=? AND kind=?").get(intent.attempt, kind);
      requireFlow(row && result.sha && JSON.parse(row.receipt) === result.sha);
    }
    db.prepare("UPDATE effects SET confirmed=? WHERE id=?").run(ctx.now(), id);
    delete task.pending;
    if (task.status === "uncertain") task.status = intent.outcome === "pass" ? "waiting-result" : intent.outcome;
    save(db, ctx, flow);
  });
}

// Only the transaction winner may act. Lost results require explicit readback of this same intent.
export function processEvent(db, ctx, event, evaluate) {
  const request = atomic(db, () => observe(db, ctx, event, evaluate));
  if (!request) return;
  const { intent, guard } = request;
  guard?.();
  const { flow, task } = pending(db, ctx, intent.id);
  check(ctx, flow, intent.action);
  requireFlow(flow.status === "active" && task.revision === intent.revision && task.status === "uncertain" &&
    ctx.now() < Math.min(event.expires, flow.spec.deadline));
  const result = ctx.execute(intent);
  reconcileEffect(db, ctx, intent.id, () => result);
}
