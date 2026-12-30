import { createHash } from "node:crypto";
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
import { state, uuid } from "./runtime.mjs";
import { digest } from "./local-policy.mjs";
import { read } from "./worker-state.mjs";
import { validSession } from "./headless.mjs";
import { sensitive } from "./prompt.mjs";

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
      throw new Error("Unreadable Worker session record.");
    }
  } finally {
    closeSync(fd);
  }
}

export function receipt(task, id) {
  const file = rollout(task, id);
  if (file) return matchReceipt(task, id, records(file, "head"));
}

function matchReceipt(task, id, items) {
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
  return { id, turn: turn.turn_id };
}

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
  return verifiedReport(task, accepted, file) ?? { passed: false };
}

function verifiedReport(task, accepted, file) {
  const items = records(file, "complete");
  if (matchReceipt(task, accepted.id, items)?.turn !== accepted.turn) return;
  const events = items.filter((r) => r.type === "event_msg" && r.payload.turn_id === accepted.turn);
  const end = events.find((r) => r.payload.type === "task_complete")?.payload;
  if (!end || items.at(-1)?.payload !== end) return;
  const last = events.findLast(
    (r) => r.payload.type === "item_completed" && r.payload.item?.type === "CommandExecution",
  )?.payload.item;
  const checked =
    last &&
    last.cwd === pathToFileURL(task.workspace.path).href &&
    last.status === "completed" &&
    last.exit_code === 0;
  return parseReport(end.last_agent_message, checked);
}

export function parseReport(message, checked) {
  try {
    const { result, tests, passed } = JSON.parse(message);
    if (
      [result, tests].every(
        (v) => typeof v === "string" && v.trim() && v.length <= 1200 && !sensitive.test(v),
      ) &&
      typeof passed === "boolean"
    )
      return { result, tests, passed: passed && checked !== false, checked };
  } catch {
    // Free text is not verification evidence.
  }
  return { passed: false };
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
  return parseReport(JSON.stringify(r.report), checked);
}

export function evidence(t, p) {
  const a = p?.accepted;
  if (p?.attempt !== t.attempt || p.state !== "pending-review" || p.report?.passed !== true || !a)
    return false;
  let report;
  if (t.agent && t.agent !== "codex") {
    const r = runnerRecord(t, a);
    if (!r?.id || r.failed || !r.report) return false;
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
    report.checked === p.report.checked
  );
}
