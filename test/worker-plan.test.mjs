import assert from "node:assert/strict";
import { test } from "node:test";
import { canStart, parsePlan } from "../src/worker-plan.mjs";

const options = Object.freeze({
  steps: "build,docs,review:build+docs,ship:review",
  minutes: "30",
  parallel: "2",
});

test("parses ordered steps and derives the deadline only from the duration and clock", () => {
  const input = Object.freeze({ __proto__: null, ...options, name: "other", deadline: 0 });
  assert.deepEqual(parsePlan("release-7", input, 123), {
    name: "release-7",
    steps: [
      { id: "build", needs: [] },
      { id: "docs", needs: [] },
      { id: "review", needs: ["build", "docs"] },
      { id: "ship", needs: ["review"] },
    ],
    deadline: 1_800_123,
    parallel: 2,
  });
});

test("accepts both bounds for step count, minutes and parallelism", () => {
  const name = "a".repeat(28);
  assert.deepEqual(parsePlan(name, { steps: name, minutes: "1", parallel: "1" }, 0), {
    name, steps: [{ id: name, needs: [] }], deadline: 60_000, parallel: 1,
  });
  const ids = Array.from({ length: 31 }, (_, i) => "s" + i);
  const steps = ids.join(",") + ",last:" + ids.join("+");
  const plan = parsePlan("max", { steps, minutes: "1440", parallel: "8" }, 0);
  assert.equal(plan.deadline, 86_400_000);
  assert.equal(plan.parallel, 8);
  assert.equal(plan.steps.length, 32);
  assert.deepEqual(plan.steps.at(-1), { id: "last", needs: ids });
  assert.throws(() => parsePlan("max", { ...options, steps: steps + ",extra" }));
});

test("requires unique steps and distinct, previously declared dependencies", () => {
  for (const steps of [
    undefined, null, ["build"], "", ",a", "a,", "a,,b", "a, b", "a,b: a", "a\n",
    "a,a", "a,b,a:b", "a:a", "a:b,b", "a,b:c", "a,b:a+a", "a,b,c:a+b+a",
    "a:", "a,:a", "a,b:+a", "a,b:a+", "a,b:a++a", "a,b:a:", "a,b:a:a", "a+b",
  ]) assert.throws(() => parsePlan("plan", { ...options, steps }));
});

test("applies local, prototype and sensitive name restrictions to plans and steps", () => {
  for (const name of [
    "", "Build", "1build", "a_b", "-a", "a".repeat(29), "__proto__", "constructor", "prototype",
    "api-key", "new-token", "deploy123456", "sk-example",
  ]) {
    assert.throws(() => parsePlan(name, options));
    assert.throws(() => parsePlan("plan", { ...options, steps: name }));
  }
  assert.throws(() => parsePlan(["plan"], options));
});

test("requires canonical positive decimal strings within each budget", () => {
  for (const [key, over] of [["minutes", "1441"], ["parallel", "9"]]) {
    for (const value of [
      undefined, null, 1, ["1"], "", "0", "01", "+1", "-1", "1.0", "1e0", "0x1", " 1",
      "1 ", "1\n", "１", over,
    ]) assert.throws(() => parsePlan("plan", { ...options, [key]: value }));
  }
});

test("rejects inherited options and invalid inputs without disclosing their contents", () => {
  const unreadable = { ...options, get steps() { throw new Error("PRIVATE"); } };
  const proxy = new Proxy(options, { getPrototypeOf() { throw new Error("PRIVATE"); } });
  for (const [name, input] of [
    ["plan", undefined], ["plan", null], ["plan", Object.create(options)],
    ["plan", { __proto__: { other: true }, ...options }], ["plan", unreadable], ["plan", proxy],
    ["PRIVATE", options], ["plan", { ...options, steps: "build,docs:PRIVATE" }],
    ["plan", { ...options, minutes: "PRIVATE" }],
  ]) {
    assert.throws(() => parsePlan(name, input), (error) => {
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack + JSON.stringify(error), /PRIVATE/);
      return true;
    });
  }
});

test("requires every dependency to be completed and never reserves or restarts a step", () => {
  const plan = parsePlan("release", options, 0);
  const states = new Map();
  assert.equal(canStart(plan, "other", states, 1), false);
  assert.equal(canStart(plan, "build", states, 1), true);
  assert.equal(canStart(plan, "review", states, 1), false);
  assert.equal(states.size, 0);
  states.set("build", "completed");
  assert.equal(canStart(plan, "build", states, 1), false);
  assert.equal(canStart(plan, "review", states, 1), false);
  states.set("docs", "pending-review");
  assert.equal(canStart(plan, "review", states, 1), false);
  states.set("docs", "completed");
  assert.equal(canStart(plan, "review", states, 1), true);
  assert.equal(canStart(plan, "ship", states, 1), false);
  assert.deepEqual(states, new Map([["build", "completed"], ["docs", "completed"]]));
});

test("only completed releases a slot, even when a recorded state is unknown or empty", () => {
  const plan = parsePlan("parallel", { ...options, steps: "a,b,c,d" }, 0);
  const states = new Map([["a", "running"], ["b", "completed"]]);
  assert.equal(canStart(plan, "c", states, 1), true);
  for (const state of [
    "running", "pending-apply", "pending-review", "blocked", "cancelled", "failed", "unknown",
    undefined, null, "", { state: "completed" },
  ]) {
    states.set("b", state);
    assert.equal(canStart(plan, "c", states, 1), false);
    assert.equal(canStart(plan, "b", new Map([["b", state]]), 1), false);
  }
  states.set("c", "running");
  assert.equal(canStart(plan, "d", states, 1), false);
});

test("the deadline is exclusive", () => {
  const plan = parsePlan("release", options, 100);
  const states = new Map();
  assert.equal(canStart(plan, "build", states, plan.deadline - 1), true);
  assert.equal(canStart(plan, "build", states, plan.deadline), false);
  assert.equal(canStart(plan, "build", states, plan.deadline + 1), false);
});

test("an invalid clock, missing deadline or missing state map cannot permit dispatch", () => {
  const plan = parsePlan("release", options, 0);
  const states = new Map();
  for (const now of [NaN, Infinity, "0", null, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => parsePlan("release", options, now));
    assert.equal(canStart(plan, "build", states, now), false);
  }
  assert.equal(canStart({ ...plan, deadline: undefined }, "build", states, 1), false);
  assert.equal(canStart(plan, "build", undefined, 1), false);
});

test("audit chains reserve unique reviewers and at most one separately named repair", () => {
  const opt = { ...options, audit: "build+qa+fix+again,docs+editor" };
  const plan = parsePlan("run", opt);
  assert.deepEqual(plan.audits, [["build", "qa", "fix", "again"], ["docs", "editor"]]);
  for (const audit of ["", "build", "build+qa+fix", "build+qa+fix+again+extra", "build+build",
    "build+qa,docs+qa", "build+qa,build+again", "build+docs", "absent+qa", "build+sk-example",
    "build+qa,qa+another", "build+qa+fix+qa", "build+qa,", "build+qa:build"])
    assert.throws(() => parsePlan("run", { ...options, audit }));
  assert.throws(() => parsePlan("run", { ...opt, steps: Array.from({ length: 32 }, (_, i) => "t" + i).join(","), audit: "t1+test" }));
});

test("a four-part audit chain accepts 32 total names and rejects 33", () => {
  const steps = Array.from({ length: 29 }, (_, i) => "s" + i).join(",");
  const audit = "s0+review+fix+recheck";
  const plan = parsePlan("max", { ...options, steps, audit }, 0);
  assert.equal(plan.steps.length, 29);
  assert.deepEqual(plan.audits, [["s0", "review", "fix", "recheck"]]);
  assert.throws(() => parsePlan("max", { ...options, steps: steps + ",s29", audit }, 0));
});
