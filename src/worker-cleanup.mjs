import { isDeepStrictEqual } from "node:util";
import { log, run, scopedAgents, uuid } from "./runtime.mjs";
import { requireCoordinator } from "./tickets.mjs";
import { bindingID, read, save, worker, workerDecision, workerPolicy } from "./worker-state.mjs";
import { evidence, registration } from "./worker-receipt.mjs";
import { checkWorkspace } from "./workspace.mjs";
import { idleWorker } from "./rex.mjs";

function audit(t, suffix, state, reason, automatic) {
  const entry = { attempt: t.attempt, state, reason, at: Date.now(), automatic };
  save(t.id + suffix, entry, suffix === ".intent");
  log(`Worker ${t.id} ${t.attempt} ${state} ${reason}`);
}

function recorded(t, suffix) {
  const entry = read(t.id + suffix);
  if (entry && entry.attempt !== t.attempt) throw new Error("Mismatched Worker resource.");
  return entry;
}

export const takenOver = (t) => recorded(t, ".intent")?.state === "retained";

export function keep(t, reason, automatic = false) {
  if (recorded(t, ".resource")?.state === "cleaned" || takenOver(t)) return;
  if (recorded(t, ".intent"))
    throw new Error("Close already reserved. Reconcile with worker cleanup.");
  audit(t, ".intent", "retained", reason, automatic);
}

export function resource(t, decision, state) {
  const result = recorded(t, ".resource");
  if (result?.state === "cleaned") return result;
  const intent = recorded(t, ".intent");
  if (intent || result) return intent ?? result;
  if (decision?.state !== "completed") return { state: "retained", reason: state };
  if (t.interactive) return { state: "retained", reason: "interactive-agy" };
  if (t.agent && t.agent !== "codex") return { state: "retained", reason: "headless-runner" };
  const p = t.policy && workerPolicy(t);
  if (!p?.cleanup || !Number.isSafeInteger(decision.verifiedAt))
    return { state: "retained", reason: "automatic-cleanup-disabled" };
  return { state: "pending", due: decision.verifiedAt + p.delay * 1000 };
}

function location(t) {
  const session = JSON.parse(
    run("rex", ["--autostart=false", "session", "inspect", t.session, "--json"]),
  );
  if (session.session_id !== t.session || !Array.isArray(session.windows))
    throw new Error("Unknown Rex session.");
  const windows = session.windows.filter((w) =>
    w.layers.some((l) => l.blocks.some((b) => b.block_id === t.pane)),
  );
  return {
    missing: !windows.length,
    background:
      windows.length === 1 &&
      windows[0].window_id === t.window &&
      windows[0].label === t.label &&
      !!session.active_window_id &&
      session.active_window_id !== t.window,
  };
}

function snapshot(t, accepted) {
  const { missing, background } = location(t);
  const raw = JSON.parse(run("workmux", ["status", "--json"]));
  if (!accepted.instance || raw.context?.instance !== accepted.instance)
    throw new Error("Unknown Workmux instance.");
  const agents = scopedAgents(
    raw,
    new Set([t.pane]),
    process.cwd(),
    new Set(t.workspace.name ? [t.workspace.path] : []),
    new Set([t.pane]),
  );
  const matches = raw.agents.filter((a) => a.pane_id === t.pane);
  const agent = agents.length === 1 && matches.length === 1 && agents[0];
  const exited = gone(accepted.pid);
  return {
    absent: exited && missing && !matches.length,
    exited,
    background,
    agent: agent && { ...agent, session: t.session },
  };
}

function gone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    if (err.code === "ESRCH") return true;
    throw err;
  }
}

function unsafe(t, p, decision, view) {
  const { agent } = view;
  const { started, pid, id, instance } = p.accepted;
  const { name, path, sha } = t.workspace;
  if (!view.background) return "window-or-focus-changed";
  if (
    agent?.status !== "done" ||
    agent.workdir !== path ||
    agent.window_name !== t.label ||
    (name && (agent.worktree !== name || agent.branch !== name))
  )
    return "agent-changed";
  if (name) {
    try {
      checkWorkspace(t, decision.commit);
    } catch {
      return "workspace-changed";
    }
  } else if (path !== process.cwd() || run("git", ["rev-parse", "HEAD"]).trim() !== sha)
    return "base-changed";
  const owner = registration(t, pid);
  if (
    view.exited ||
    !started ||
    owner?.id !== id ||
    owner.started !== started ||
    owner.instance !== instance
  )
    return "owner-changed";
}

export function cleanup(t, decision, automatic) {
  if (decision?.state !== "completed") return;
  if (t.interactive || (t.agent && t.agent !== "codex")) return;
  const state = resource(t, decision);
  if (state.state === "cleaned" || takenOver(t)) return;
  const reconcile = state.state === "unconfirmed";
  if (automatic && !reconcile && state.state !== "pending") return;
  if (automatic && Date.now() < state.due) return state.due;
  const p = read(t.id + ".progress");
  const pid = p?.accepted?.pid;
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    !p.accepted.instance ||
    !p.accepted.started ||
    p.attempt !== t.attempt ||
    t.label !== "Worker-" + t.attempt ||
    p.window !== t.window ||
    p.pane !== t.pane ||
    !/^session:/.test(t.session) ||
    !uuid.test(t.session.slice(8)) ||
    !/^window:/.test(t.window) ||
    !uuid.test(t.window.slice(7)) ||
    !/^block:/.test(t.pane) ||
    !uuid.test(t.pane.slice(6))
  ) {
    if (!reconcile) keep(t, "missing-identity", automatic);
    return;
  }
  try {
    const before = snapshot(t, p.accepted);
    if (before.absent) {
      audit(t, ".resource", "cleaned", reconcile ? "close-confirmed" : "already-absent", automatic);
      return;
    }
    if (reconcile) return;
    const reason = unsafe(t, p, decision, before);
    if (reason) return keep(t, reason, automatic);
    if (
      t.binding !== bindingID() ||
      requireCoordinator(t.thread) !== t.thread ||
      !isDeepStrictEqual(worker(t.id), t) ||
      !isDeepStrictEqual(workerDecision(t), decision) ||
      !isDeepStrictEqual(read(t.id + ".progress"), p) ||
      (automatic && !workerPolicy(t)?.cleanup)
    )
      return keep(t, "authorization-or-task-changed", automatic);
    // Recheck the turn, composer and focus after potentially slow Git and policy reads.
    if (!evidence(t, p)) return keep(t, "turn-or-evidence-changed", automatic);
    if (!idleWorker(before.agent, pid, decision.verifiedAt))
      return keep(t, "process-or-input-changed", automatic);
    if (!location(t).background) return keep(t, "window-or-focus-changed", automatic);
    // Takeover and close share one exclusive slot. After reservation only read-back is safe.
    audit(t, ".intent", "unconfirmed", "close-unconfirmed", automatic);
    try {
      run("rex", ["--autostart=false", "block", "close", "-s", t.session, "-w", t.window, t.pane]);
    } catch {
      // Rex may have closed the block before the reply was lost.
    }
    if (snapshot(t, p.accepted).absent)
      audit(t, ".resource", "cleaned", "close-confirmed", automatic);
  } catch {
    if (!recorded(t, ".intent")) audit(t, ".resource", "failed", "inspection-failed", automatic);
  }
}
