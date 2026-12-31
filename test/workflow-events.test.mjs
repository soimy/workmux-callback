import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";

const home = realpathSync(mkdtempSync(join(tmpdir(), "workflow-events-")));
process.env.HOME = home;
assert.equal(homedir(), home);
const { workflowStore } = await import("../src/workflow-store.mjs");
const { createFlow, workflowState, processEvent, reconcileEffect } = await import("../src/workflow-events.mjs");
const { digest } = await import("../src/local-policy.mjs");

function setup(t, limits = {}) {
  const db = workflowStore();
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const actions = [];
  let now = 1000;
  const step = (id, needs = []) => ({ id, needs, files: ["a"], tests: ["test/a.test.mjs"],
    validators: ["v1", "v1", "v1", "v1"] });
  const spec = { version: 1, name: "one", deadline: 10000, repairs: 1, supplements: 1,
    calls: 24, steps: [step("draft"), step("finish", ["draft"]), step("other")], ...limits };
  let active = true;
  const ctx = {
    binding: "local", policy: "original", plan: "one",
    now: () => now, check: () => active, callsUsed: () => 0, recheck: () => true,
    execute(intent) { actions.push(intent); return { id: intent.id, confirmed: true }; },
  };
  const state = () => workflowState(db, ctx);
  createFlow(db, ctx, spec);
  let sequence = 0;
  const event = (patch = {}) => ({
    source: "validator", id: randomUUID(), task: "draft", sequence: ++sequence,
    revision: state().tasks.draft.revision, expires: 10000, ...patch,
  });
  const run = (e, judge) => processEvent(db, ctx, e, judge);
  const evidence = (outcome, action, candidate = "a", level = 1) => () => ({
    outcome, action, level, candidate: digest(candidate), attempt: "dev-1", generation: 1,
    proof: digest([candidate, outcome, level]),
  });
  return { db, ctx, spec, state, actions, event, run, evidence,
    set: time => now = time, revoke: () => active = false };
}

test("stale callbacks, progress, ACK, duplicate and out-of-order observations never execute", t => {
  const { run, state, event, actions, evidence, revoke } = setup(t);
  const none = () => assert.fail("must not even evaluate");
  for (const patch of [{ source: "ack" }, { source: "progress" }, { expires: 1000 }, { revision: "old" }])
    run(event(patch), none);
  const e = event();
  run(e, evidence("pass", "review"));
  run(e, none);
  run(event({ sequence: 1 }), none);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, "review");
  assert.notEqual(state().tasks.draft.status, "completed");
  revoke();
  assert.throws(() => run({ ...e, id: randomUUID() }, none));
  assert.equal(actions.length, 1);
});

test("repair and evidence budgets persist independently, same proof cannot charge twice", t => {
  const { db, ctx, run, state, event, actions, evidence } = setup(t);
  run(event(), evidence("inconclusive", "supplement"));
  run(event(), evidence("inconclusive", "supplement"));
  assert.equal(state().tasks.draft.supplements, 1);
  run(event(), evidence("fail", "repair"));
  run(event(), evidence("fail", "repair"));
  assert.equal(state().tasks.draft.repairs, 1);
  assert.deepEqual(actions.map(i => i.action), ["supplement", "repair"]);
  const reopened = workflowStore();
  try { assert.deepEqual(workflowState(reopened, ctx), state()); } finally { reopened.close(); }
  run(event(), evidence("fail", "repair", "changed"));
  assert.equal(state().tasks.draft.status, "budget");
  assert.equal(actions.length, 2);
});

test("crash after dispatch freezes the original intent across restart until reconciled", t => {
  const { db, ctx, run, event, actions, evidence, state } = setup(t);
  const publish = evidence("pass", "review", "a", 2);
  ctx.execute = intent => { actions.push(intent); throw Error("unknown"); };
  assert.throws(() => run(event(), publish), /unknown/);
  run(event(), publish);
  assert.equal(actions.length, 1);
  assert.equal(state().tasks.draft.status, "uncertain");
  const id = actions[0].id;
  assert.throws(() => reconcileEffect(db, ctx, id, () => ({ id: "wrong", confirmed: true })));
  reconcileEffect(db, ctx, id, intent => ({ id: intent.id, confirmed: true }));
  run(event(), publish);
  assert.equal(actions.length, 1);
});

test("only an explicit escalation wakes once, blocking and deadlines preserve pending work", t => {
  const { run, event, evidence, set, actions, state } = setup(t);
  run(event(), evidence("escalate", "replan"));
  run(event(), evidence("escalate", "replan"));
  assert.deepEqual(actions.map(i => i.action), ["replan"]);
  assert.equal(state().tasks.draft.status, "escalate");
  set(10001);
  run(event({ expires: 12000, source: "timeout" }), () => assert.fail());
  assert.equal(state().status, "expired");
  assert.equal(actions.length, 1);
});

test("all L3 goals must match; a changed upstream freezes descendants only", t => {
  const { run, event, state, evidence } = setup(t);
  const finish = id => run(event({ task: id, revision: state().tasks[id].revision }),
    evidence("pass", null, id, 3));
  run(event({ task: "finish", revision: state().tasks.finish.revision }), () => assert.fail());
  finish("draft");
  finish("other");
  assert.notEqual(state().status, "completed");
  finish("finish");
  assert.equal(state().status, "completed");
  run(event(), evidence("blocked", null, "changed", 0));
  assert.equal(state().tasks.draft.status, "blocked");
  assert.equal(state().tasks.finish.status, "frozen");
  assert.equal(state().tasks.other.status, "completed");
  assert.notEqual(state().status, "completed");
});

test("revalidated upstream evidence reopens and rechecks unchanged descendants without replaying writes", t => {
  const { run, event, state, evidence } = setup(t);
  const finish = (id, version) => run(event({ task: id, revision: state().tasks[id].revision }),
    evidence("pass", null, version, 3));
  finish("draft", "v1");
  finish("finish", "same");
  const previous = state().tasks.finish.evidence;
  run(event(), evidence("blocked", null, "v2", 0));
  finish("draft", "v2");
  finish("finish", "same");
  assert.equal(state().tasks.finish.status, "completed");
  assert.notEqual(state().tasks.finish.evidence, previous);
});

test("a zero coordinator budget disables escalation, never ordinary local validation", t => {
  const { run, event, evidence, actions, state } = setup(t, { calls: 0 });
  run(event(), evidence("escalate", "replan"));
  assert.equal(actions.length, 0);
  assert.equal(state().tasks.draft.status, "budget");
});

test("a previously completed sibling is rechecked before the last L3 can close the workflow", t => {
  const { ctx, event, run, evidence, state } = setup(t);
  for (const id of ["draft", "finish", "other"]) {
    if (id === "other") ctx.recheck = step => step.id !== "draft";
    run(event({ task: id, revision: state().tasks[id].revision }), evidence("pass", null, id, 3));
  }
  assert.equal(state().tasks.draft.status, "blocked");
  assert.equal(state().tasks.finish.status, "frozen");
  assert.notEqual(state().status, "completed");
});

test("an untrusted event cannot select a verdict, action or override the binding", t => {
  const { ctx, db, run, evidence, event, actions } = setup(t);
  const bad = event({ outcome: "pass", action: "commit", binding: "other" });
  assert.throws(() => run(bad, evidence("pass", "commit")));
  assert.throws(() => workflowState(db, { ...ctx, policy: "new" }));
  assert.throws(() => workflowState(db, { ...ctx, binding: "new" }));
  assert.equal(actions.length, 0);
});

test("operator pause invalidates queued triggers; resume restores neither time nor repair credits", async t => {
  const { setFlowPaused } = await import("../src/workflow-events.mjs");
  const { db, ctx, run, event, evidence, state, actions, set } = setup(t);
  run(event(), evidence("fail", "repair"));
  const stale = event();
  setFlowPaused(db, ctx, true);
  run(event(), () => assert.fail());
  assert.equal(state().status, "paused");
  setFlowPaused(db, ctx, false);
  run(stale, () => assert.fail());
  assert.equal(state().tasks.draft.repairs, 1);
  assert.equal(actions.length, 1);
  set(10001);
  assert.throws(() => setFlowPaused(db, ctx, false));
});

test("the executor cannot act after a guard crosses the deadline or loses permission", t => {
  const { run, event, evidence, set, actions } = setup(t);
  assert.throws(() => run(event(), () => ({ ...evidence("pass", "commit", "a", 2)(), guard: () => set(10000) })));
  assert.equal(actions.length, 0);
});

test("stale ancestors block downstream work before dispatch, even without a new upstream event", t => {
  const { ctx, event, run, evidence, actions, state } = setup(t);
  run(event(), evidence("pass", null, "draft", 3));
  ctx.recheck = () => false;
  run(event({ task: "finish", revision: state().tasks.finish.revision }), evidence("pass", "develop", "new", 0));
  assert.deepEqual(actions, []);
  assert.equal(state().tasks.draft.status, "blocked");
  assert.equal(state().tasks.finish.status, "frozen");
});

test("late ACK or timeout cannot expire a completed workflow", t => {
  const { event, run, evidence, set, state } = setup(t);
  for (const id of ["draft", "finish", "other"])
    run(event({ task: id, revision: state().tasks[id].revision }), evidence("pass", null, id, 3));
  set(10001);
  for (const source of ["ack", "timeout"]) run(event({ source }), () => assert.fail());
  assert.equal(state().status, "completed");
});
