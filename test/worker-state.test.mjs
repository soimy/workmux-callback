import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { read } from "../src/worker-state.mjs";

const safe = { isFile: () => true, uid: process.getuid(), mode: 0o600, nlink: 1 };
const unlinked = { ...safe, nlink: 0 };
const linked = { ...safe, nlink: 2 };

function simulate(t, first, next = first) {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Atomics, "wait", (_array, _index, _value, ms) => {
    elapsed += ms;
    assert.ok(elapsed <= 2000);
  });
  const stat = t.mock.method(fs, "lstatSync", () => next);
  stat.mock.mockImplementationOnce(() => first);
  const contents = t.mock.method(fs, "readFileSync", () => '{"stage":"new"}');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { stat, contents, elapsed: () => elapsed };
}

test("progress replaced by rename is rechecked before reading the new file", (t) => {
  const { stat } = simulate(t, unlinked, safe);
  assert.deepEqual(read("task.progress"), { stage: "new" });
  assert.equal(stat.mock.callCount(), 2);
});

test("exclusive worker publication still waits for the staging link to disappear", (t) => {
  const { stat } = simulate(t, linked, safe);
  assert.deepEqual(read("task.worker"), { stage: "new" });
  assert.equal(stat.mock.callCount(), 2);
});

for (const [key, stat] of [["task.progress", unlinked], ["task.worker", linked]]) {
  test(`persistent nlink=${stat.nlink} on ${key} is rejected after the deadline`, (t) => {
    const { elapsed, contents } = simulate(t, stat);
    assert.throws(() => read(key), /Unsafe Worker state/);
    assert.equal(elapsed(), 2000);
    assert.equal(contents.mock.callCount(), 0);
  });
}

for (const [reason, replacement] of [
  ["second link", linked],
  ["wrong owner", { ...safe, uid: safe.uid + 1 }],
  ["public permissions", { ...safe, mode: 0o644 }],
  ["non-regular file", { ...safe, isFile: () => false }],
]) {
  test(`progress replacement is rejected immediately for ${reason}`, (t) => {
    const { stat, contents } = simulate(t, unlinked, replacement);
    assert.throws(() => read("task.progress"), /Unsafe Worker state/);
    assert.equal(stat.mock.callCount(), 2);
    assert.equal(contents.mock.callCount(), 0);
  });
}
