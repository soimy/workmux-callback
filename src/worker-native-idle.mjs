import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { interactiveSnapshot } from "./development.mjs";
import { block, run, scopedAgents, state, uuid } from "./runtime.mjs";
import { rexSession, workerWindow } from "./worker-label.mjs";
import { evidence } from "./worker-receipt.mjs";
import { bindingID, local, read, worker, workerDecision } from "./worker-state.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const pid = (value) => Number.isSafeInteger(value) && value > 1;
const rexID = (value, prefix) => typeof value === "string" &&
  value.startsWith(prefix) && uuid.test(value.slice(prefix.length));

function completed(t, p, decision, now) {
  const a = p.accepted;
  return t.interactive === true && ["agy", "dst"].includes(t.agent) &&
    t.stage === "registration" && !t.failure && t.sandbox === "read-only" &&
    t.edit === undefined && !t.prReview && typeof t.id === "string" && local.test(t.id) &&
    typeof t.attempt === "string" && uuid.test(t.attempt) &&
    rexID(t.session, "session:") && rexID(t.window, "window:") && rexID(t.pane, "block:") &&
    p.attempt === t.attempt && p.window === t.window && p.pane === t.pane &&
    p.state === "pending-review" && p.stage === "done" && !p.permissionWait && !p.failure &&
    p.report?.passed === true && hash(p.proof) && typeof a?.id === "string" && uuid.test(a.id) && pid(a.pid) &&
    Number.isSafeInteger(a.length) && a.length > 0 && hash(a.prefix) &&
    decision.state === "completed" && decision.attempt === t.attempt &&
    typeof decision.checks === "string" && decision.checks.length <= 1200 && !!decision.checks.trim() &&
    [t.started, p.at, decision.verifiedAt].every(Number.isSafeInteger) &&
    t.started > 0 && t.started <= p.at && p.at <= decision.verifiedAt && decision.verifiedAt <= now &&
    (t.edits ? p.report.checked === true && typeof decision.commit === "string" &&
      /^[a-f0-9]{40}$/.test(decision.commit) && decision.commit !== t.workspace.sha :
      decision.commit === undefined && p.report.checked === undefined);
}

function current(t, p, decision) {
  return t.binding === bindingID() && isDeepStrictEqual(t, worker(t.id)) &&
    isDeepStrictEqual(p, read(t.id + ".progress")) &&
    isDeepStrictEqual(decision, workerDecision(t)) && read(t.id + ".intent") === undefined;
}

function focus(t) {
  const session = rexSession(t.session);
  const active = session.active_window_id;
  if (rexID(active, "window:") && session.windows.filter((w) => w.window_id === active).length === 1 &&
      workerWindow(t, session) === t.window)
    return active === t.window ? "foreground" : "background";
}

// Rex can emit sub-millisecond precision. Date.parse alone accepts partial dates,
// normalizes invalid days and rounds a just-too-recent timestamp down to the cutoff.
function rexDoneAt(value, started, verified, cutoff) {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  const ms = Date.parse(value);
  return !!match && ms >= started && ms < verified && ms <= cutoff &&
    (ms < cutoff || !/[1-9]/.test((match[2] ?? "").slice(3))) &&
    new Date(match[1] + "Z").toISOString().startsWith(match[1] + ".");
}

function doneSnapshot(t, a, target, verified, cutoff, delay) {
  const agy = t.agent === "agy";
  if (!agy && (!pid(a.launcher) || a.launcher === a.pid || a.turn !== 1 ||
      a.pane !== t.pane || a.window !== t.window ||
      ![a.owner, a.foreground].every((id) => id === a.pid || id === a.launcher))) return;
  const hook = agy ? registration(t, a, verified, cutoff, delay) : null;
  if (hook === undefined) return;
  const { child, foreground } = block(target, "process");
  const records = block(target, "program_status").records;
  if (records.some((r) => r.id != null && typeof r.id !== "string")) return;
  const primary = records.filter((r) => !r.id);
  const [record] = primary;
  if (primary.length !== 1 || record.app !== (agy ? "antigravity" : "dsh-tui") ||
      record.state !== "done" || record.owner?.pid !== (agy ? a.pid : a.owner) ||
      !rexDoneAt(record.updated_at, t.started, verified, cutoff) ||
      child.pid !== (agy ? a.pid : a.launcher) || foreground.pid !== (agy ? a.pid : a.foreground) ||
      ![child, foreground].every((proc) => proc.user_id === process.getuid() &&
        proc.cwd === t.workspace.path &&
        (agy ? proc.name === "agy" : ["node", "dsh", "dst", "dsh-tui"].includes(proc.name)))) return;
  return { hook, updated: record.updated_at, child: child.name, foreground: foreground.name };
}

// agyReceipt verifies Workmux done, instance, process start and session against
// this unique registration. Bound its last possible change on both sides of
// that check, including a rewrite with restored mtime. dst has no hook.
function registration(t, accepted, verified, cutoff, delay) {
  const raw = JSON.parse(run("workmux", ["status", "--json"]));
  const { name, path } = t.workspace;
  const agents = scopedAgents(raw, new Set([t.pane]), process.cwd(), new Set([path]), new Set(), ["agy"]);
  const [agent] = agents;
  if (!raw.context.instance || raw.agents.filter((a) => a.pane_id === t.pane).length !== 1 ||
      agents.length !== 1 || agent.agent_kind !== "agy" || agent.status !== "done" ||
      !Number.isSafeInteger(agent.updated_ts) || agent.updated_ts < Math.floor(t.started / 1000) ||
      agent.updated_ts * 1000 > cutoff || agent.updated_ts * 1000 >= verified ||
      !Number.isSafeInteger(agent.elapsed_secs) || agent.elapsed_secs < delay ||
      agent.elapsed_secs > Math.floor(Date.now() / 1000) - Math.floor(t.started / 1000) ||
      agent.workdir !== path || agent.worktree !== name || agent.branch !== name ||
      agent.window_name !== t.label ||
      (agent.agent_session_id !== undefined && agent.agent_session_id !== accepted.id)) return;
  const suffix = "__" + encodeURIComponent(t.pane) + ".json";
  const files = readdirSync(state).filter((name) => name.endsWith(suffix));
  if (files.length !== 1) return;
  const st = lstatSync(join(state, files[0]));
  if (st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o022) &&
      [st.mtimeMs, st.ctimeMs].every((ms) =>
        Number.isFinite(ms) && ms >= t.started && ms < verified && ms <= cutoff))
    return [raw.context.instance, files[0], st.dev, st.ino, st.mtimeMs, st.ctimeMs];
}

// Only the calibrated 49x40 layouts. In particular, dst can draw a space
// draft exactly like a blank row, with the insertion cursor one cell farther.
function emptyComposer(engine, target) {
  const { columns, rows } = block(target, "size");
  if (columns !== 49 || rows !== 40) return false;
  const screen = block(target, "format", { format: "vt", trim: true, extra_cursor: true, max_bytes: 65536 });
  if (screen.id != null || screen.eof !== true || screen.truncated ||
      typeof screen.content !== "string") return false;
  const lines = screen.content.split(/\r?\n/);
  const reset = "\x1b[0m";
  const [top, input, bottom] = lines.slice(-5);
  if (engine === "agy") {
    const edge = reset + "\x1b[38;2;60;64;67m" + "─".repeat(49) + reset;
    return top === edge && bottom === edge && screen.content.endsWith("\x1b[36;3H") &&
      input === reset + "\x1b[38;2;138;180;248m>" + reset + " " + reset +
        "\x1b[38;2;154;160;166mPlan mode: research & plan only (shift+tab ..." + reset;
  }
  const edge = "\x1b[2C" + reset + "\x1b[38;5;102m";
  const border = "─".repeat(43);
  const side = reset + "\x1b[38;5;145m";
  return engine === "dst" && top === edge + "╭" + border + "╮" + reset &&
    bottom === edge + "╰" + border + "╯" + reset && screen.content.endsWith("\x1b[35;7H") &&
    input === "\x1b[2C" + side + "\u2338 " + reset + "\x1b[1m\x1b[38;5;153m❯ \x1b[40C" +
      side + "\u26f6" + reset;
}

export function nativeReadiness(t, progress, decision, delaySeconds) {
  try {
    const now = Date.now();
    if (!Number.isSafeInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > 86400 ||
        !completed(t, progress, decision, now) || !current(t, progress, decision)) return;
    const atStart = focus(t);
    if (atStart !== "background") return atStart;
    const cutoff = now - delaySeconds * 1000;
    const { verifiedAt } = decision;
    const target = { session: t.session, pane_id: t.pane };
    const inspect = () => doneSnapshot(t, progress.accepted, target, verifiedAt, cutoff, delaySeconds);
    const before = inspect();
    if (!before) return;
    const tested = t.edits && read(t.id + ".tested");
    function sameDelivery() {
      return (!t.edits || (tested?.attempt === t.attempt && tested.proof === progress.proof &&
        !tested.failure && tested.check?.exit === 0 && hash(tested.check.hash) &&
        interactiveSnapshot(t, decision.commit) === tested.check.hash &&
        isDeepStrictEqual(tested, read(t.id + ".tested")))) &&
        evidence(t, progress, decision) === true && isDeepStrictEqual(before, inspect());
    }
    if (!sameDelivery()) return;
    const empty = emptyComposer(t.agent, target);
    if (!sameDelivery() || !current(t, progress, decision) || Date.now() < now) return;
    const atEnd = focus(t);
    if (atEnd !== "background") return atEnd;
    return empty ? "idle" : "input-unconfirmed";
  } catch {
    // Inspection failures can contain private transcript or terminal data.
    return undefined;
  }
}
