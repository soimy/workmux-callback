import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorizeIntent } from "../src/workflow-contract.mjs";
import { replayUsage } from "../src/workflow-usage.mjs";
import { digest } from "../src/local-policy.mjs";

const current = {
  binding: "original", policy: "local", plan: "one", generation: 1, attempt: "first",
  candidate: "v1", coordinator: "main", author: "dev", reviewer: "peer",
  grants: ["submit", "show", "inspect", "develop", "review", "validate", "reserve", "commit"],
};
const { binding, policy, plan, generation, attempt, candidate } = current;
const pin = { binding, policy, plan, generation, attempt, candidate };

test("local role and scope constrain every intent, including Git and audit", () => {
  for (const [role, id, allowed] of [
    ["user", "operator", []],
    ["coordinator", "main", ["submit", "show"]],
    ["developer", "dev", ["develop"]],
    ["reviewer", "peer", ["inspect", "review"]],
    ["validator", "local", ["validate"]],
    ["executor", "local", ["reserve", "commit"]],
  ]) {
    for (const action of [...current.grants, "push", "approve", "sql", "constructor"]) {
      const check = () => authorizeIntent({ role, id }, action, pin, current);
      if (allowed.includes(action)) assert.doesNotThrow(check);
      else assert.throws(check, /denied/);
    }
  }
  for (const change of [
    { binding: "other" }, { policy: null }, { grants: [] }, { plan: "new" },
    { attempt: "later" }, { candidate: "new" }, { generation: 2 },
    { coordinator: null }, { coordinator: "peer" }, { reviewer: "dev" }, { author: "peer" }, { takenOver: true },
  ]) assert.throws(() => authorizeIntent({ role: "reviewer", id: "peer" }, "review", pin, { ...current, ...change }));
  for (const invalid of [undefined, {}, "", "  "])
    assert.throws(() => authorizeIntent({ role: "validator", id: "local" }, "validate",
      { ...pin, candidate: invalid }, { ...current, candidate: invalid }));
  assert.throws(() => authorizeIntent({ role: "coordinator", id: "other" }, "submit", pin, current));
  assert.throws(() => authorizeIntent({ role: "coordinator", id: "main" }, "submit", { ...pin, role: "executor" }, current));
});

function sample(t) {
  const home = mkdtempSync(join(tmpdir(), "usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "sample.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE turns(thread,turn,role,started,batch);
    CREATE TABLE callbacks(id,sent,ack,expires);
    CREATE TABLE token_usage_record(thread,turn,response,input,cached,output);`);
  const turn = db.prepare("INSERT INTO turns VALUES(?,?,?,?,?)");
  const batch = db.prepare("INSERT INTO callbacks VALUES(?,?,?,?)");
  const record = db.prepare("INSERT INTO token_usage_record VALUES(?,?,?,?,?,?)");
  return { file, db, turn, batch, record, home };
}

test("replay matches turns, not arrival order, without touching SQLite or counting twice", t => {
  const { file, db, turn, batch, record, home } = sample(t);
  turn.run("a", 1, "coordinator", 20, "late");
  turn.run("a", 2, "coordinator", 25, "valid");
  turn.run("a", 3, "coordinator", 30, "expired");
  turn.run("b", 1, "worker", 15, null);
  batch.run("valid", 15, 31, 30);
  batch.run("expired", 10, null, 30);
  batch.run("late", 10, 15, 50);
  record.run("a", 2, "r2", 13, 7, 5);
  record.run("a", 1, "r1", 4, 1, 2);
  record.run("a", 2, "r2", 13, 7, 5);
  record.run("b", 1, "r3", 1, 1, 9);
  record.run("x", 1, "r4", 8, 2, 4);
  record.run("a", 3, "r5", null, 1, 2);
  db.close();
  const original = readFileSync(file);
  const totals = replayUsage(file);
  assert.deepEqual(totals.workerTurns, [digest(["b", 1])]);
  assert.deepEqual(totals.validWakes, [digest("valid")]);
  assert.deepEqual(totals.coordinator, { calls: 2, uncached: 9, output: 7 });
  assert.deepEqual(totals.worker, { calls: 1, uncached: 0, output: 9 });
  assert.deepEqual(totals.total, { calls: 3, uncached: 9, output: 16 });
  assert.deepEqual(totals.unmatched, { calls: 1, uncached: 6, output: 4 });
  assert.equal(totals.incomplete, 1);
  assert.equal(totals.missingTurns, 1);
  assert.equal(totals.callbacks.late.uncached, 3);
  assert.equal(totals.callbacks.valid.calls, 1);
  assert.equal(totals.callbacks.expired.turns, 1);
  assert.deepEqual(replayUsage(file), totals);
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readdirSync(home), ["sample.sqlite"]);
});

test("two turns consuming one callback remain visible even when a turn has multiple responses", t => {
  const { db, file, record, turn, batch } = sample(t);
  batch.run("once", 10, 30, 40);
  for (const i of [1, 2]) {
    turn.run("a", i, "coordinator", 20, "once");
    record.run("a", i, "reply-" + i, 5, 2, 1);
  }
  record.run("a", 2, "extra", 5, 2, 1);
  db.close();
  const stats = replayUsage(file);
  assert.deepEqual(stats.validWakes, [digest("once"), digest("once")]);
  assert.equal(stats.callbacks.valid.calls, 3);
});

test("ambiguous response provenance and conflicting counters stop the replay", t => {
  const { db, file, record } = sample(t);
  record.run("a", 1, "x", 10, 5, 1);
  record.run("a", 1, "x", 12, 5, 1);
  db.close();
  assert.throws(() => replayUsage(file), /Conflicting/);
});

test("synthetic R7.2 five Workers and eight continuations reproduce published subtotals", t => {
  const { db, file, record, turn, batch } = sample(t);
  db.exec("BEGIN");
  for (const [role, n, calls, uncached, output] of [
    ["coordinator", 8, 123, 335285, 31926], ["worker", 5, 24, 95326, 3697],
  ]) {
    const thread = i => role === "worker" ? "w" + i : "c";
    for (let i = 0; i < n; i++) {
      if (role === "coordinator") batch.run(i, 10, 30, 40);
      turn.run(thread(i), i, role, 20, role === "coordinator" ? i : null);
    }
    for (let i = 0; i < calls; i++) record.run(thread(i % n), i % n, role + i,
      7 + (i ? 1 : uncached - calls + 1), 7, i ? 1 : output - calls + 1);
  }
  db.exec("COMMIT");
  db.close();
  const stats = replayUsage(file);
  assert.equal(stats.callbacks.valid.turns, 8);
  assert.deepEqual(stats.coordinator, { calls: 123, uncached: 335285, output: 31926 });
  assert.deepEqual(stats.worker, { calls: 24, uncached: 95326, output: 3697 });
  assert.deepEqual(stats.total, { calls: 147, uncached: 430611, output: 35623 });
});

test("published totals and nested batches stay separate across 101 turns and 45 Workers", t => {
  const { db, file, record, turn, batch } = sample(t);
  db.exec("BEGIN");
  let serial = 0;
  function group(role, n, calls, input, cached, output, timing) {
    for (let i = 0; i < n; i++) {
      const id = ++serial;
      const thread = role === "worker" ? "w" + i : "main";
      if (timing) batch.run(id, 10, timing === "late" ? 11 : 31, 40);
      turn.run(thread, id, role, 20, timing ? id : null);
      const size = i === n - 1 ? calls - n + 1 : 1;
      for (let j = 0; j < size; j++) record.run(thread, id, id + "-" + j,
        i || j ? 1 : input - calls + 1, i || j ? 0 : cached, i || j ? 1 : output - calls + 1);
    }
  }
  // Only the margins below are known. Within-group counts are synthetic.
  group("coordinator", 10, 10, 6350, 0, 10, "late");
  group("coordinator", 20, 310, 737349, 0, 94324, "valid");
  group("coordinator", 71, 2690, 462033058 - 743699, 457659740, 886767 - 94334);
  group("worker", 45, 1130, 3759138, 0, 538326);
  db.exec("COMMIT");
  db.close();
  const { coordinator, worker, callbacks: { late, valid }, incomplete, missingTurns } = replayUsage(file);
  assert.deepEqual(coordinator, { calls: 3010, uncached: 4373318, output: 886767 });
  assert.deepEqual(worker, { calls: 1130, uncached: 3759138, output: 538326 });
  assert.equal(late.turns, 10);
  assert.equal(late.uncached, 6350);
  assert.equal(valid.turns, 20);
  assert.equal(late.calls + valid.calls, 320);
  assert.equal(late.output + valid.output, 94334);
  assert.equal(late.uncached + valid.uncached, 743699);
  assert.equal(incomplete + missingTurns, 0);
});

test("pure progress calls are included in coordinator totals and exposed for L3", t => {
  const { db, file, record, turn } = sample(t);
  turn.run("a", 1, "progress", 10, null);
  record.run("a", 1, "progress", 3, 2, 1);
  db.close();
  const stats = replayUsage(file);
  assert.equal(stats.progress, 1);
  assert.equal(stats.coordinator.calls, 1);
});
