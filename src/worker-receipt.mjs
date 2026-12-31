import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  existsSync,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { codexHome } from "./tickets.mjs";
import { run, state, uuid } from "./runtime.mjs";
import { primaryMatches } from "./workspace.mjs";
import { digest } from "./local-policy.mjs";
import { read } from "./worker-state.mjs";
import { rexSession, workerWindow } from "./worker-label.mjs";
import { dstReceipt } from "./dst-interactive.mjs";
import { parseEvent, validSession } from "./headless.mjs";
import { interactiveProposal } from "./interactive-proposal.mjs";
import { agyReceipt } from "./agy-interactive.mjs";
import { sensitive } from "./prompt.mjs";
import { reviewCommits, storedReviewCommits } from "./github-store.mjs";
import { failure, safeFailure, WorkerFailure } from "./worker-failure.mjs";

export const hash = (text) => createHash("sha256").update(text).digest("hex");

// Workmux status omits the hook's Codex session and owner. Match only this new pane.
export function registration(task, pid) {
  const files = readdirSync(state).filter((f) =>
    f.endsWith("__" + encodeURIComponent(task.pane) + ".json"),
  );
  if (files.length !== 1) return;
  const a = JSON.parse(readFileSync(join(state, files[0]), "utf8"));
  if (
    a.pane_key?.backend === "rex" &&
    a.pane_key.pane_id === task.pane &&
    a.workdir === task.workspace.path &&
    a.owner?.pid === pid &&
    a.agent_kind === "codex" &&
    uuid.test(a.agent_session_id)
  )
    return { id: a.agent_session_id, started: a.owner.started, instance: a.pane_key.instance };
}

function rollout(task, id) {
  // A launch can cross local midnight. Never scan the contents of other sessions.
  for (const ms of [task.started, task.started + 86400000]) {
    const day = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    const dir = join(
      codexHome,
      "sessions",
      String(day.getFullYear()),
      pad(day.getMonth() + 1),
      pad(day.getDate()),
    );
    if (!existsSync(dir)) continue;
    const file = readdirSync(dir).find(
      (f) => f.startsWith("rollout-") && f.endsWith("-" + id + ".jsonl"),
    );
    if (file) return join(dir, file);
  }
}

// Bound reads even when the Worker has produced a long tool transcript.
function records(file, part) {
  const tail = part === "tail";
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, tail ? 256 * 1024 : 4 * 1024 * 1024));
    const start = tail ? size - buf.length : 0;
    const count = readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8", 0, count).split("\n");
    if (part === "complete" && (count !== size || lines.at(-1))) return [];
    try {
      return lines.slice(start ? 1 : 0, -1).map((line) => JSON.parse(line));
    } catch {
      throw new WorkerFailure("record-unreadable");
    }
  } finally {
    closeSync(fd);
  }
}

export function receipt(task, id) {
  const file = rollout(task, id);
  if (!file) throw new WorkerFailure("receipt-missing");
  const match = matchReceipt(task, id, records(file, "head"));
  if (match) return { id, turn: match.turn };
}

export function activeReceipt(task, accepted) {
  if (!uuid.test(accepted?.id) || !uuid.test(accepted.turn)) return false;
  const file = rollout(task, accepted.id);
  if (!file) return false;
  const rows = records(file, "complete");
  if (task.workflow === 1 && rows.filter(r => r.type === "turn_context").length !== 1) return false;
  return matchReceipt(task, accepted.id, rows)?.turn === accepted.turn &&
    rows.every(({ type, payload }) =>
      (type !== "turn_context" || (payload.turn_id === accepted.turn &&
        payload.cwd === task.workspace.path && payload.approval_policy === "never" &&
        payload.sandbox_policy?.type === task.sandbox && !payload.sandbox_policy.network_access)) &&
      (type !== "event_msg" || (!["task_complete", "turn_aborted"].includes(payload.type) &&
        (!payload.turn_id || payload.turn_id === accepted.turn))));
}

function matchReceipt(task, id, items, reservation) {
  const meta = items[0]?.payload;
  const turn = items.find((r) => r.type === "turn_context")?.payload;
  const messages = items.filter(
    (r) => r.type === "event_msg" && r.payload.item?.type === "UserMessage",
  );
  const msg = messages[0]?.payload;
  if (
    messages.length !== 1 ||
    items[0]?.type !== "session_meta" ||
    meta.id !== id ||
    meta.cwd !== task.workspace.path ||
    !(Date.parse(meta.timestamp) >= task.started) ||
    !uuid.test(turn?.turn_id) ||
    (task.workflow === 1 && task.model && task.model !== "default" && turn.model !== task.model) ||
    turn.cwd !== meta.cwd ||
    turn.approval_policy !== "never" ||
    turn.sandbox_policy?.type !== task.sandbox ||
    turn.sandbox_policy.network_access ||
    msg?.type !== "item_completed" ||
    msg.thread_id !== id ||
    msg.turn_id !== turn.turn_id ||
    msg.item.content?.length !== 1 ||
    msg.item.content[0].type !== "text" ||
    typeof msg.item.content[0].text !== "string" ||
    !msg.item.content[0].text.startsWith(
      `[Workmux Worker ${task.id} / ${task.attempt}] ${task.sandbox}\n`,
    ) ||
    hash(msg.item.content[0].text) !== task.promptHash
  )
    return;
  let commits = [];
  if (task.prReview === true)
    commits = reservation ? storedReviewCommits(task, reservation) : reviewCommits(task);
  if (commits) return { turn: turn.turn_id, commits,
    inspect: task.pin && msg.item.content[0].text.split("\n").find(line =>
      line.includes((task.workflow === 1 ? " workflow inspect " : " worker inspect ") + task.id + " --repo ")) };
}

const rejected = (code) => ({ passed: false, failure: failure(code) });

export function outcome(task, accepted) {
  const file = rollout(task, accepted.id);
  if (!file) return;
  // The tail can signal completion, but long output may hide a failed command.
  if (
    !records(file, "tail").some(
      (r) =>
        r.type === "event_msg" &&
        r.payload.turn_id === accepted.turn &&
        r.payload.type === "task_complete",
    )
  )
    return;
  return verifiedReport(task, accepted, file);
}

function terminalCommand(item) {
  return Number.isInteger(item.exit_code) &&
    (item.status === "completed" || (item.status === "failed" && item.exit_code !== 0));
}

function commandsEnded(events) {
  const open = new Set();
  for (const { payload: { type, item } } of events) {
    if (item?.type !== "CommandExecution") continue;
    if (type === "item_started") {
      if (!item.id || open.has(item.id)) return false;
      open.add(item.id);
    } else if (type === "item_completed") {
      if (!terminalCommand(item)) return false;
      open.delete(item.id);
    }
  }
  return open.size === 0;
}

// A failed report can prove the end of a pane's turn, never a successful delivery.
export function retirementReceipt(t, p) {
  const a = p.accepted;
  if (!uuid.test(a?.id) || !uuid.test(a.turn) || t.prReview) return;
  const file = rollout(t, a.id);
  if (!file) return;
  const rows = records(file, "complete");
  const events = rows.filter(r => r.type === "event_msg");
  if (rows.filter(r => r.type === "turn_context").length !== 1 ||
      events.some(({ payload }) => (payload.turn_id && payload.turn_id !== a.turn) ||
        payload.type === "turn_aborted") || !commandsEnded(events)) return;
  const { failure, ...report } = verifiedReport(t, a, file, undefined, rows);
  if (failure?.stage === "receipt" ||
      !isDeepStrictEqual(failure, p.failure) ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify([report])), JSON.parse(JSON.stringify([p.report]))) ||
      p.state !== (report.passed ? "pending-review" : "blocked")) return;
  return digest(rows);
}

function verifiedReport(task, accepted, file, reservation, items = records(file, "complete")) {
  if (!items.length) return rejected("record-incomplete");
  const match = matchReceipt(task, accepted.id, items, reservation);
  if (!match || match.turn !== accepted.turn) return rejected("receipt-mismatch");
  const events = items.filter((r) => r.type === "event_msg" && r.payload.turn_id === accepted.turn);
  const end = events.find((r) => r.payload.type === "task_complete")?.payload;
  if (!end || items.at(-1)?.payload !== end) return rejected("turn-changed");
  if ((reservation || task.chain) && !commandsEnded(events)) return rejected("command-incomplete");
  const last = events.findLast(
    (r) => r.payload.type === "item_completed" && r.payload.item?.type === "CommandExecution",
  )?.payload.item;
  let commandError;
  if (last) {
    if (last.cwd !== pathToFileURL(task.workspace.path).href) commandError = "command-directory";
    else if (!terminalCommand(last)) commandError = "command-incomplete";
    else if (last.exit_code !== 0) commandError = "command-failed";
  }
  if (reservation && commandError === "command-directory") return rejected("command-directory");
  const audit = task.chain && task.sandbox === "read-only" && task.agent === "codex";
  const report = validateReport(end.last_agent_message, last && !commandError, match.commits, audit, audit ? task.pin : undefined);
  if (task.chain && report.passed) {
    if (!report.checked) return rejected("command-incomplete");
    const commands = events.filter(r => r.payload.item?.type === "CommandExecution");
    if (task.pin && !commands.some(({ payload: { type, item } }) => {
      const cmd = item.command;
      return type === "item_completed" && item.exit_code === 0 && terminalCommand(item) &&
        item.cwd === pathToFileURL(task.workspace.path).href && Array.isArray(cmd) &&
        cmd.length === 3 && ["/bin/zsh", "/bin/bash", "/bin/sh"].includes(cmd[0]) &&
        ["-lc", "-c"].includes(cmd[1]) && match.inspect && cmd[2] === match.inspect &&
        typeof item.aggregated_output === "string" &&
        item.aggregated_output.split(/\r?\n/).some(line => hash(line) === task.inspection);
    })) return rejected("command-incomplete");
    if (task.pin && !audit && (!Array.isArray(last.command) || !last.command.length ||
        last.command.some(arg => typeof arg !== "string" || arg.includes(" worker inspect "))))
      return rejected("command-incomplete");
    report.command = digest(commands);
  }
  if (commandError && report.checked === false) report.failure = failure(commandError);
  return report;
}

// Execution accounting only. Never return a report or accept a receipt failure as a failed job.
export function endedTurn(task, p, reservation, retired) {
  const a = p?.accepted;
  if (
    p?.attempt !== task.attempt ||
    !uuid.test(a?.id) ||
    !uuid.test(a.turn) ||
    !Number.isSafeInteger(a.pid) ||
    a.pid <= 1 ||
    !!reservation.worker.review !== (task.prReview === true)
  )
    return false;
  const file = rollout(task, a.id);
  const report = file && verifiedReport(task, a, file, reservation);
  if (!report || report.failure?.stage === "receipt" || ["command-incomplete", "command-directory"].includes(report.failure?.code))
    return false;
  // The observer stops writing when a task is replaced. The accepted turn may finish later.
  if (retired && !p.report && p.stage !== "done" && ["running", "blocked"].includes(p.state))
    return true;
  return (
    p.stage === "done" &&
    p.state === (report.passed ? "pending-review" : "blocked") &&
    (!p.failure ||
      (p.failure.stage === report.failure?.stage && (p.failure.code === report.failure?.code ||
        (p.failure.code === "command-incomplete" && report.failure?.code === "command-failed")))) &&
    ["passed", "result", "tests", "checked"].every((key) => report[key] === p.report?.[key])
  );
}

export function parseReport(message, checked) {
  return validateReport(message, checked, []);
}

export function reviewReport(message, pin) {
  return validateReport(message, true, [], true, pin);
}

export function nativeReceipt(t, progress, verified) {
  const wait = t.agent === "agy" && progress.permissionWait;
  if (!t.interactive || !t.window || workerWindow(t, rexSession(t.session)) !== t.window)
    throw new WorkerFailure(wait ? "permission-interrupted" : "receipt-mismatch");
  const primary = run("git", ["rev-parse", "--absolute-git-dir"]).trimEnd();
  const claim = t.edits && read(t.id + ".apply");
  if (claim !== undefined && (!progress.proof || claim?.attempt !== t.attempt || claim.proof !== progress.proof))
    throw new WorkerFailure("receipt-mismatch");
  const turn = t.agent === "agy"
    ? agyReceipt(t, progress.accepted, !!claim, wait, verified)
    : dstReceipt(t, progress, !!claim, verified);
  if (!primaryMatches(primary, t.workspace.sha)) throw new WorkerFailure("workspace-changed");
  if (progress.proof && turn.proof !== progress.proof) throw new WorkerFailure("turn-changed");
  return turn;
}

export function nativeReport(t, p, message) {
  if (!t.edits) return validateReport(message, undefined, [], true);
  const { result } = interactiveProposal(t, message);
  const tested = read(t.id + ".tested");
  if (tested === undefined) return { result, tests: "Pending local application.", passed: false };
  const claim = read(t.id + ".apply");
  if (!p.proof || claim?.attempt !== t.attempt || claim.proof !== p.proof ||
      tested?.attempt !== t.attempt || tested.proof !== p.proof)
    throw new WorkerFailure("test-unconfirmed");
  if (tested.failure) return {
    result, tests: "Local application or test failed.", passed: false, checked: false,
    failure: safeFailure(tested.failure),
  };
  if (tested.check?.exit !== 0 || !/^[a-f0-9]{64}$/.test(tested.check.hash))
    throw new WorkerFailure("test-unconfirmed");
  return { result, tests: "node --test " + t.testFile, checked: true, passed: true };
}

function validateReport(message, checked, commits, exact = false, pin) {
  if (typeof message !== "string") return rejected("invalid-json");
  let value;
  try {
    value = exact ? parseEvent(message) : JSON.parse(message);
  } catch {
    return rejected("invalid-json");
  }
  const { result, tests, passed } = value ?? {};
  if (
    typeof passed !== "boolean" ||
    ![result, tests].every((v) => typeof v === "string" && v.trim()) ||
    (exact && (Object.keys(value).length !== (pin ? 5 : 3) || !result.isWellFormed() || !tests.isWellFormed()))
  )
    return rejected("invalid-fields");
  for (const field of [result, tests]) {
    if (field.length > 1200) return rejected("too-long");
    // Match a whole identifier, including '-' and '_'. Keep a word character in its
    // place so surrounding checks such as e-mail addresses continue to work.
    const scan = commits.length
      ? field.replace(/[a-z0-9_-]+/giu, (word) => commits.includes(word) ? "x" : word)
      : field;
    if (sensitive.test(scan)) return rejected("sensitive-content");
  }
  const report = { result, tests, passed: passed && checked !== false, checked };
  if (pin) {
    if (!["pass", "changes"].includes(value.verdict) || typeof value.candidate !== "string" ||
        value.candidate !== pin.candidate) return rejected("invalid-fields");
    report.verdict = value.verdict;
    report.candidate = value.candidate;
  }
  if (!report.passed)
    report.failure = failure(checked === false ? "command-failed" : "reported-failure");
  return report;
}

export function runnerRecord(t, accepted) {
  const r = read(t.id + ".runner");
  if (
    r &&
    t.pane &&
    t.window &&
    (t.edit
      ? t.sandbox === "workspace-write" && t.workspace.name === "wm-" + t.id
      : t.sandbox === "read-only" && t.workspace.path === process.cwd()) &&
    r.attempt === t.attempt &&
    r.agent === t.agent &&
    r.promptHash === t.promptHash &&
    r.pane === t.pane &&
    r.window === t.window &&
    Number.isSafeInteger(r.pid) &&
    r.pid > 0 &&
    (!r.id || validSession(t.agent, r.id)) &&
    (!accepted || (r.id === accepted.id && r.pid === accepted.pid))
  )
    return r;
}

export function runnerReport(t, r) {
  const checked = t.edit ? r.check?.exit === 0 && /^[a-f0-9]{64}$/.test(r.check.hash) : undefined;
  const report = parseReport(JSON.stringify(r.report), checked);
  // Older runners saved a failed report without preserving the cause or starting a test.
  if (!report.passed && (r.failure || r.report?.passed === false))
    report.failure = safeFailure(r.failure);
  if (t.edit && checked === false && r.check)
    report.failure = failure(
      Number.isInteger(r.check.exit) && r.check.exit !== 0 ? "test-failed" : "test-unconfirmed",
    );
  return report;
}

export function evidence(t, p, verified) {
  try {
    return matchesEvidence(t, p, verified);
  } catch {
    // Malformed private records and database errors can contain untrusted snippets.
    return false;
  }
}

function matchesEvidence(t, p, verified) {
  const a = p?.accepted;
  if (p?.attempt !== t.attempt || p.state !== "pending-review" ||
      p.failure || p.report?.passed !== true || !a)
    return false;
  let report;
  if (t.interactive) {
    if (t.pane !== p.pane || t.window !== p.window) return false;
    const turn = nativeReceipt(t, p, verified);
    if (turn.proof !== p.proof || turn.message === undefined) return false;
    report = nativeReport(t, p, turn.message);
  } else if (t.agent && t.agent !== "codex") {
    const r = runnerRecord(t, a);
    if (!r?.id || r.failed || r.failure || !r.report) return false;
    if (t.edit && p.proof !== digest(r)) return false;
    report = runnerReport(t, r);
  } else {
    if (!uuid.test(a.id) || !uuid.test(a.turn)) return false;
    const file = rollout(t, a.id);
    report = file && verifiedReport(t, a, file);
  }
  return (
    report?.passed &&
    report.result === p.report.result &&
    report.tests === p.report.tests &&
    report.checked === p.report.checked &&
    report.command === p.report.command && report.candidate === p.report.candidate &&
    report.verdict === p.report.verdict
  );
}
