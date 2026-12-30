import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headless } from "../src/headless.mjs";
import { WorkerFailure } from "../src/worker-failure.mjs";

// Exercise the actual stdin/stdout and exit paths with only disposable executables.
function engine(t, agent) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "event-test-")));
  const { HOME, PATH } = process.env;
  t.after(() => {
    Object.assign(process.env, { HOME, PATH });
    rmSync(cwd, { recursive: true, force: true });
  });
  process.env.HOME = cwd;
  process.env.PATH = cwd;
  writeFileSync(join(cwd, agent === "dst" ? "dsh" : "agy"), `#!${process.execPath}
    const fs = require("node:fs");
    fs.readFileSync(0);
    process.stdout.write(fs.readFileSync("events"));
    process.exitCode = Number(fs.readFileSync("exit"));
  `, { mode: 0o700 });
  const id = (agent === "dst" ? "session-" : "") + randomUUID();
  const init = agent === "dst" ? { type: "session", sessionId: id, cwd }
    : { event: "init", conversation_id: id, init: { cwd, permission_mode: "request-review" } };
  const final = agent === "dst" ? { type: "final", sessionId: id, reason, text: "answer" }
    : { event: "result", result: { conversation_id: id, status: "SUCCESS", response: "answer" } };
  const run = (events, { exit = 0, resume } = {}) => {
    writeFileSync(join(cwd, "events"), Buffer.concat([init, ...events].flatMap((row) => [
      Buffer.isBuffer(row) ? row : Buffer.from(JSON.stringify(row)), Buffer.from("\n"),
    ])));
    writeFileSync(join(cwd, "exit"), String(exit));
    return headless(agent, "test", { cwd, resume });
  };
  async function reject(events, code, options) {
    await assert.rejects(run(events, options), (e) => {
      assert.ok(e instanceof WorkerFailure);
      assert.equal(e.failure.code, code);
      assert.doesNotMatch(JSON.stringify(e), /PRIVATE/);
      return true;
    });
  }
  return { cwd, id, final, run, reject };
}

const reason = { kind: "completed" };
const start = { type: "status", phase: "turn_start", turn: 1 };
const step = { type: "status", phase: "step_start", turn: 1, step: 1 };
const done = { ...step, phase: "step_end" };
const end = { type: "status", phase: "turn_end", turn: 1, reason };
const call = { type: "tool_call", callId: "one", tool: "read", input: { file_path: "guide" } };
const result = { type: "tool_result", callId: "one", status: "completed", result: "PRIVATE" };
const cut = { ...result, truncated: true, result: "文".repeat(2730) };
const turn = (...rows) => [start, step, ...rows, done, end];

test("DSH accepts only a UTF-8 result prefix at the 8 KiB boundary", async (t) => {
  const { run, reject, final } = engine(t, "dst");
  const events = (row) => [...turn(call, row), final];
  assert.equal(await run(events({ ...result, result: "🙂".repeat(2048) })), "answer");
  const callId = "🙂".repeat(2047);
  assert.equal(await run([...turn({ ...call, callId }, { ...cut, callId }), final]), "answer");
  for (const remaining of [0, 1, 2, 3]) {
    const prefix = "文".repeat(2729) + "a".repeat(5 - remaining);
    assert.equal(await run(events({ ...cut, result: prefix })), "answer");
  }
  for (const size of [8188, 8193])
    await reject(events({ ...cut, result: "x".repeat(size) }), "event-truncated");
  await reject(events({ ...result, result: "文".repeat(2731) }), "event-limit");
  await reject(events({ ...cut, result: "x".repeat(8191) + "\ud800" }), "event-truncated");
  const malformed = Buffer.from(JSON.stringify(cut));
  malformed[malformed.indexOf("文")] = 0xff;
  await reject(events(malformed), "event-invalid");
});

test("DSH counts escaped bytes and newline in the 32 KiB cap, excluding final", async (t) => {
  const { run, reject, final } = engine(t, "dst");
  const escaped = (size) => {
    const bytes = size - Buffer.byteLength(JSON.stringify({ ...cut, result: "" })) - 1;
    const extra = bytes - 8192;
    return { ...cut, result: "\0".repeat(Math.floor(extra / 5)) + "\n".repeat(extra % 5) +
      "a".repeat(8192 - Math.floor(extra / 5) - extra % 5) };
  };
  assert.equal(Buffer.byteLength(JSON.stringify(escaped(32768))) + 1, 32768);
  const long = "文".repeat(12000);
  assert.equal(await run([...turn(call, escaped(32768)), { ...final, text: long }]), long);
  await reject([...turn(call, escaped(32769)), final], "event-limit");
  await reject([...turn(call, { type: "tool_result", truncated: true }), final], "event-truncated");
  await reject([...turn(call, { ...cut, status: "error" }), final], "tool-failed");
});

test("DSH never accepts truncated controls, ambiguous identifiers or unknown errors", async (t) => {
  const { reject, final } = engine(t, "dst");
  for (const row of [
    { ...call, truncated: true },
    { ...call, input: undefined, truncated: true },
    { ...step, phase: "step_end", truncated: true },
    { type: "text", text: cut.result, truncated: true },
    { type: "thinking", text: cut.result, truncated: true },
  ]) await reject([...turn(row), final], "event-truncated");
  await reject([...turn(), { ...final, truncated: true }], "event-truncated");
  for (const callId of ["x".repeat(8189), "🙂".repeat(2048)])
    await reject([...turn({ ...call, callId }, { ...cut, callId }), final], "event-truncated");
  for (const error of [false, "", 0, null, {}, { code: "PRIVATE" }])
    await reject([...turn(call, { ...cut, error }), final], "tool-failed");
  await reject([...turn(call, { ...cut, status: undefined }), final], "tool-failed");
  await reject([...turn(call, { ...cut, tool: "bash" }), final], "event-truncated");
  await reject([...turn(call, { ...cut, truncated: "true" }), final], "event-truncated");
  await reject([...turn(call, cut), final], "engine-exit", { exit: 1 });
});

test("DSH checks unique IDs, result type, paired calls and complete inputs", async (t) => {
  const { run, reject, final, id } = engine(t, "dst");
  const other = { ...call, tool: "grep", input: { pattern: "term" }, callId: "two" };
  const second = { ...result, callId: "two" };
  assert.equal(await run([...turn(call, other, second, cut), final]), "answer");
  const glob = { ...call, tool: "glob", input: { pattern: "*.md" } };
  const text = { type: "text", text: 'a:"status":"error"' };
  assert.equal(await run([...turn(text, { ...text, type: "thinking" }, glob, result), final]), "answer");
  for (const rows of [[result, call], [call, second], [call, call], [call, result, result],
    [call, result, call, result], [{ ...call, callId: " " }], [{ ...call, callId: 1 }]])
    await reject([...turn(...rows), final], "tool-mismatch");
  await reject([...turn(call), final], "tool-incomplete");
  await reject([...turn(call, { ...result, result: {} }), final], "event-invalid");
  await reject([...turn(call, { ...result, result: undefined }), final], "event-invalid");
  await reject([...turn(call, { ...result, status: "failed" }), final], "tool-failed");
  await reject([...turn({ ...call, tool: "bash" }, result), final], "tool-denied");
  await reject([...turn(call, cut), final], "tool-denied", { resume: id });
  for (const input of [undefined, null, "bad", [], {}, { file_path: 1 }])
    await reject([...turn({ ...call, input }, result), final], "event-invalid");
  await reject([...turn({ ...call, input: { file_path: "文".repeat(2731) } }, result), final], "event-limit");
});

test("DSH rejects duplicate control fields and misplaced status data", async (t) => {
  const { reject, final } = engine(t, "dst");
  const duplicate = Buffer.from(JSON.stringify(cut).replace('{"type"', '{"status":"error","type"'));
  await reject([...turn(call, duplicate), final], "event-invalid");
  await reject([{ ...start, usage: {} }, step, done, end, final], "event-invalid");
  await reject([start, step, { ...done, usage: { error: "PRIVATE" } }, end, final], "event-invalid");
  await reject([...turn(call, { ...result, status: "error" }), final], "tool-failed");
  await reject([...turn(call, cut), { ...final, sessionId: undefined }], "wrong-session");
});

test("DSH rejects crossed sessions, out-of-order steps and incomplete terminal state", async (t) => {
  const { run, reject, final, id } = engine(t, "dst");
  for (const row of [start, step, call, result, done, end, final])
    await reject([...turn(call, result), final].map((item) =>
      row === item ? { ...row, sessionId: "session-" + randomUUID() } : item), "wrong-session");
  for (const rows of [[step, start], [start, start], [start, call], [start, step, step],
    [start, step, { ...done, step: 2 }], [start, step, done, { ...end, turn: 2 }],
    [...turn(), call], [...turn(), final, start]])
    await reject([...rows, final], "unexpected-event");
  for (const rows of [[start, step, done], [start, step], [start, step, done, { ...end, reason: null }]])
    await reject([...rows, final], "invalid-final");
  for (const extra of [{ reason: null }, { reason: { kind: "error" } }, { error: "PRIVATE" },
    { reason: { kind: "completed", error: "PRIVATE" } }, { text: "" }])
    await reject([...turn(), { ...final, ...extra }], "invalid-final");
  await reject(turn(call, cut), "missing-final");
  const next = turn().map((row) => ({ ...row, turn: 2 }));
  await reject([...next, final], "unexpected-event");
  assert.equal(await run([...next, final], { resume: id }), "answer");
  assert.equal(await run([...turn(call, cut), ...next, final]), "answer");
  const usage = { inputTokens: 10, outputTokens: 12 };
  assert.equal(await run([start, step, call, cut, { ...done, usage },
    { ...step, step: 2 }, { type: "text", text: "answer" }, { ...done, step: 2 }, end, final]), "answer");
});

test("DSH rejects empty read and search controls even when the result looks successful", async (t) => {
  const { reject, final, run } = engine(t, "dst");
  for (const [tool, input] of [
    ["read", { file_path: " " }], ["glob", { pattern: " " }], ["grep", { pattern: "" }],
    ["grep", { pattern: "x", include: " " }], ["grep", { pattern: "x", include: "*.ts,*.js" }],
    ["grep", { pattern: "match", path: " " }], ["grep", { pattern: "x", include: "!foo" }],
  ]) await reject([...turn({ ...call, tool, input }, cut), final], "event-invalid");
  const grep = { ...call, tool: "grep", input: { pattern: " ", include: "" } };
  assert.equal(await run([...turn(grep, cut), final]), "answer");
  grep.input.include = "*.{ts,js}";
  assert.equal(await run([...turn(grep, cut), final]), "answer");
});

test("agy accepts one verified missing local read only after a new, successful read", async (t) => {
  const { cwd, user, update, final, run, reject } = agy(t);
  writeFileSync(join(cwd, "\ufffd"), "different");
  writeFileSync(join(cwd, "empty"), "");
  const missing = join(cwd, "absent.txt"), file = join(cwd, "sample.txt");
  writeFileSync(file, "fixture");
  symlinkSync(missing, join(cwd, "dangling"));
  symlinkSync(cwd, join(cwd, "alias"));
  const error = { type: "TOOL_ERROR", message: "file does not exist" };
  const step = (step_index, Path, state, extra) => update({
    step_type: "tool", tool_name: "read_file", step_index, state,
    tool_info: { name: "read_file", parameters: { Path }, ...extra },
  });
  const miss = (path, e = error) => [
    step(1, path, "ACTIVE"), step(1, path, "ERROR", { error: e }),
  ];
  const retry = [step(2, file, "ACTIVE"), step(2, file, "DONE", { output: "fixture" })];
  assert.equal(await run([user, ...miss(missing), ...retry, final]), "answer");
  for (const [path, output] of [[join(cwd, "\ud800"), "fixture"], [file, "\ud800"], [join(cwd, "empty"), "fixture"]])
    await reject([user, ...miss(missing), step(2, path, "ACTIVE"), step(2, path, "DONE", { output }), final], "tool-failed");
  await reject([user, ...miss(missing), final], "tool-failed");
  for (const path of [file, join(cwd, "dangling"), join(cwd, "alias", "other"),
    join(cwd, ".hidden"), cwd + "/../outside", "absent.txt"])
    await reject([user, ...miss(path), ...retry, final], "tool-failed");
  for (const e of [{ ...error, type: "DENIED" }, { ...error, message: "permission denied" },
    { ...error, denied: true }])
    await reject([user, ...miss(missing, e), ...retry, final], "tool-failed");
  await reject([user, step(1, file, "ACTIVE"), miss(missing)[1], ...retry, final], "tool-mismatch");
  await reject([user, retry[0], ...miss(missing), retry[1], final], "tool-failed");
  await reject([user, ...miss(missing), retry[0], step(2, file, "DONE"), final], "tool-failed");
  await reject([user, step(2, missing, "ACTIVE"), retry[1], final], "tool-mismatch");
});

function agy(t) {
  const engineState = engine(t, "agy");
  const update = (data) => ({ event: "step_update",
    step_update: { conversation_id: engineState.id, state: "DONE", ...data } });
  const user = update({ step_index: 0, step_type: "user_input" });
  const tool = { step_index: 1, step_type: "tool", tool_name: "view_file" };
  const active = update({ ...tool, state: "ACTIVE" });
  const read = update({ ...tool, tool_info: { name: "view_file", output: "PRIVATE" } });
  return { ...engineState, update, user, tool, active, read };
}

test("agy pairs a native tool by session, index and name exactly once", async (t) => {
  const { run, reject, final, user, update, active, read, tool, id } = agy(t);
  assert.equal(await run([user, active, read, final]), "answer");
  const response = { step_index: 2, step_type: "agent_response" };
  const delta = update({ ...response, state: "ACTIVE", text_delta: "文" });
  assert.equal(await run([user, active, read, delta, delta, update(response), final]), "answer");
  for (const rows of [[read], [active, active], [active, read, read], [active, read, active, read],
    [active, update({ ...read.step_update, step_index: 2 })],
    [active, update({ ...tool, tool_name: "list_dir", tool_info: { name: "list_dir" } })],
    [active, update({ ...tool, tool_info: { name: "read_file" } })]])
    await reject([user, ...rows, final], "tool-mismatch");
  await reject([user, active, final], "tool-incomplete");
  await reject([user, active, read, final], "tool-denied", { resume: id });
  await reject([user, update({ ...active.step_update, tool_name: "command" }), final], "tool-denied");
  await reject([user, update({ ...active.step_update, step_index: -1 }), final], "tool-denied");
  await reject([user, update({ ...read.step_update, step_type: "agent_response" }), final], "tool-denied");
  await reject([user, { ...active, conversation_id: randomUUID() }, read, final], "wrong-session");
  await reject([user, active, update({ ...read.step_update, conversation_id: randomUUID() }), final], "wrong-session");
});

test("agy rejects ambiguous step identity and conflicting final status", async (t) => {
  const { reject, final, user, update, active, read } = agy(t);
  const reused = (row) => update({ ...row.step_update, step_index: 0 });
  await reject([user, reused(active), reused(read), final], "tool-mismatch");
  await reject([user, active, update({ ...read.step_update, tool_info: undefined }), final], "tool-mismatch");
  const duplicate = Buffer.from(JSON.stringify(final).replace('"status"', '"status":"ERROR","status"'));
  await reject([user, active, read, duplicate], "event-invalid");
  await reject([user, active, read, { ...final, result: { ...final.result, finished_reason: "print_timeout" } }], "invalid-final");
  await reject([user, { ...active, truncated: true }, read, final], "event-truncated");
  await reject([user, update({ ...active.step_update, subagent_info: {} }), final], "tool-denied");
  await reject([active, user, read, final], "tool-denied");
  await reject([update({ ...user.step_update, state: "ACTIVE", step_index: 2 }), user, final], "unexpected-event");
  await reject([user, active, read, final], "engine-exit", { exit: 1 });
});

test("agy never infers a recoverable miss from error text or a later successful read", async (t) => {
  const { reject, final, user, update, active, read, tool } = agy(t);
  const retry = [update({ ...active.step_update, step_index: 2 }), update({ ...read.step_update, step_index: 2 })];
  for (const error of ["file not found", false, 0, "", null, {},
    { type: "TOOL_ERROR", message: "file does not exist: PRIVATE" },
    { type: "permission_denied", message: "no such file or directory" },
    { type: "unknown", message: "ENOENT" }]) {
    const failed = update({ ...tool, tool_info: { name: "view_file", error } });
    await reject([user, active, failed, ...retry, final], "tool-failed");
  }
  for (const extra of [{ error: "PRIVATE" }, { denied_actions: [{}] }, { status: "ERROR" },
    { response: null }, { command: {} }])
    await reject([user, active, read, { ...final, result: { ...final.result, ...extra } }], "invalid-final");
  await reject([user, active, read, { ...final, conversation_id: randomUUID() }], "wrong-session");
  await reject([user, active, read, final, read], "unexpected-event");
});
