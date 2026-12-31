import { isDeepStrictEqual } from "node:util";
import { log, run, scopedAgents, uuid } from "./runtime.mjs";
import { requireCoordinator } from "./tickets.mjs";
import { bindingID, listener, read, save, worker, workerDecision, workerPolicy } from "./worker-state.mjs";
import { evidence, registration, retirementReceipt } from "./worker-receipt.mjs";
import { digest } from "./local-policy.mjs";
import { checkWorkspace } from "./workspace.mjs";
import { idleComposer, idleWorkerProcess } from "./rex.mjs";
import { retirement, retirementProof } from "./worker-retirement.mjs";
import { nativeReadiness } from "./worker-native-idle.mjs";
import { rexSession, windowBlocks, workerLabel, workerWindow } from "./worker-label.mjs";

const recheckMs = 30_000;

function audit(t, suffix, state, reason, automatic, due, retired) {
  const entry = { attempt: t.attempt, state, reason, at: Date.now(), automatic, due, retired };
  save(t.id + suffix, entry, suffix !== ".resource");
  log(`Worker ${t.id} ${t.attempt} ${state} ${reason}`);
}

function recorded(t, suffix) {
  const entry = read(t.id + suffix);
  if (entry && entry.attempt !== t.attempt) throw new Error("Mismatched Worker resource.");
  return entry;
}

// The old listener consumed the exclusive slot even when it never attempted
// a close. Only a named maintainer sweep may revisit these two old outcomes.
function reservation(t) {
  const old = recorded(t, ".intent");
  if (!uuid.test(t.id) && old?.state === "retained" && old.automatic === true &&
      ["process-or-input-changed", "window-or-focus-changed"].includes(old.reason))
    return { key: ".retry-intent", intent: recorded(t, ".retry-intent"), old };
  return { key: ".intent", intent: old };
}

// An upgrade or a one-off resource sweep cannot reactivate old plan steps.
export const takenOver = (t) => recorded(t, ".intent")?.state === "retained";

// A focus or input deferral does not invalidate an accepted dependency.
export function planBlocked(t) {
  const r = recorded(t, ".resource");
  return takenOver(t) || (!r?.retired && ["retained", "failed"].includes(r?.state));
}

export function keep(t, reason) {
  const { key, intent } = reservation(t);
  if (recorded(t, ".resource")?.state === "cleaned" || intent?.state === "retained") return;
  if (intent)
    throw new Error("Close already reserved. Reconcile with worker cleanup.");
  audit(t, key, "retained", reason, false);
}

function verified(t, at, now) {
  return Number.isSafeInteger(t.started) && t.started > 0 &&
    Number.isSafeInteger(at) &&
    at >= t.started && at <= now;
}

// Workmux timestamps are Unix seconds. All three clocks run concurrently.
function waitForDone(t, at, view, delay) {
  const { elapsed_secs, updated_ts } = view.agent;
  const { observedAt } = view;
  const start = Math.floor(t.started / 1000);
  const current = Math.floor(observedAt / 1000);
  if (
    !verified(t, at, observedAt) ||
    !Number.isSafeInteger(updated_ts) || updated_ts <= 0 || updated_ts < start || updated_ts > current ||
    !Number.isSafeInteger(elapsed_secs) || elapsed_secs < 0 || elapsed_secs > current - start
  )
    return { reason: "invalid-done-time" };
  const due = Math.max(
    at + delay * 1000,
    (updated_ts + delay) * 1000,
    observedAt + (delay - elapsed_secs) * 1000,
  );
  if (due > observedAt) return { reason: "done-delay", due };
  if (view.foreground) return { reason: "foreground", due: Date.now() + recheckMs };
}

function progress(t, decision) {
  const original = read(t.id + ".progress");
  const late = decision?.state === "cancelled" && recorded(t, ".retired-turn");
  if (!late) return original;
  return original && late.original === digest(original) ? late : undefined;
}

export function resource(t, decision, state, sweep, named = false) {
  const result = recorded(t, ".resource");
  if (result?.state === "cleaned") return result;
  const { intent, old } = reservation(t);
  if (intent) return intent;
  if (old && (!sweep || named)) return old;
  if (result && result.state !== "deferred") return result;
  const p = sweep ?? (t.policy && workerPolicy(t));
  let end;
  if (named || decision?.state !== "completed") {
    if (named || p?.retire) {
      try {
        end = retirement(t, progress(t, decision), decision, p, named);
      } catch {
        return { state: "retained", reason: "retirement-unconfirmed" };
      }
    }
    if (!end) return { state: "retained", reason: state ?? "not-retirable" };
  }
  if (t.interactive) {
    if (t.chain) return { state: "retained", reason: "live-audit-required" };
    if (!p?.include?.includes(t.agent)) return { state: "retained", reason: "interactive" };
  } else if (t.agent !== undefined && t.agent !== "codex")
    return { state: "retained", reason: "headless-runner" };
  if (!p?.cleanup) return { state: "retained", reason: "automatic-cleanup-disabled" };
  const at = end?.at ?? decision.verifiedAt;
  if (!verified(t, at, Date.now()))
    return { state: "retained", reason: "invalid-verification-time" };
  const due = at + (end?.delay ?? p.delay) * 1000;
  if (!result) return { state: "pending", due, end };
  if (result.automatic !== true || !Number.isSafeInteger(result.at) || result.at < at ||
      !Number.isSafeInteger(result.due) || result.due <= 0)
    return { state: "retained", reason: "invalid-deferral" };
  return { ...result, due: Math.max(due, result.due), end };
}

function location(t) {
  const session = rexSession(t.session);
  const active = session.active_window_id;
  const known = workerWindow(t, session) === t.window &&
    active?.startsWith("window:") && uuid.test(active.slice(7)) &&
    session.windows.filter((w) => w.window_id === active).length === 1;
  return {
    panes: new Set(session.windows.flatMap(windowBlocks)),
    background: known && active !== t.window,
    foreground: known && active === t.window,
  };
}

function snapshot(t, accepted) {
  const raw = JSON.parse(run("workmux", ["status", "--json"]));
  const observedAt = Date.now();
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
  const { panes, background, foreground } = location(t);
  const exited = gone(accepted.pid);
  return {
    absent: exited && !panes.has(t.pane) && !matches.length,
    duplicate: raw.agents.some((a) =>
      panes.has(a.pane_id) && a.pane_id !== t.pane && a.window_name === t.label),
    observedAt,
    exited,
    background,
    foreground,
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

function unsafe(t, p, decision, view, automatic, guard) {
  const { agent } = view;
  const { started, pid, id, instance } = p.accepted;
  const { name, path, sha } = t.workspace;
  if (!view.background && !(automatic && view.foreground)) return "window-or-focus-changed";
  if (
    view.duplicate ||
    agent?.status !== "done" ||
    agent.workdir !== path ||
    agent.window_name !== t.label ||
    (name && (agent.worktree !== name || agent.branch !== name))
  )
    return "agent-changed";
  if (name) {
    try {
      if (guard) guard.proof.unchanged();
      else checkWorkspace(t, decision.commit);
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

function authority(t, p, decision, automatic, sweep) {
  const policy = automatic && workerPolicy(sweep ? undefined : t);
  if (
    (automatic && !policy?.cleanup) ||
    (sweep && !isDeepStrictEqual(sweep, policy)) ||
    (automatic ? policy.thread : requireCoordinator(t.thread)) !== t.thread ||
    t.binding !== bindingID() ||
    !isDeepStrictEqual(worker(t.id), t) ||
    !isDeepStrictEqual(workerDecision(t), decision) ||
    !isDeepStrictEqual(progress(t, decision), p)
  )
    return;
  return policy || true;
}

function checkAuthorization(t, p, decision, automatic, sweep, guard) {
  const policy = authority(t, p, decision, automatic, sweep);
  if (!policy) return { reason: "authorization-or-task-changed" };
  if (guard) {
    const { end, proof } = guard;
    if (proof.receipt !== retirementReceipt(t, p) ||
        (!sweep && proof.hash !== p.retirementHash))
      return { reason: "turn-or-evidence-changed" };
    proof.unchanged?.();
    return { delay: end.delay };
  }
  if (!evidence(t, p)) return { reason: "turn-or-evidence-changed" };
  // A local operator may skip the delay, but the done timestamps must still be valid.
  return { delay: automatic ? policy.delay : 0 };
}

function preflight(t, p, decision, view, automatic, sweep, guard) {
  const reason = unsafe(t, p, decision, view, automatic, guard);
  if (reason) return { reason };
  const check = checkAuthorization(t, p, decision, automatic, sweep, guard);
  if (check.reason) return check;
  const wait = waitForDone(t, guard?.end.at ?? decision.verifiedAt, view, check.delay);
  if (wait) return wait;
  if (!idleWorkerProcess(view.agent, p.accepted.pid, guard?.cutoff ?? decision.verifiedAt))
    return { reason: automatic ? "process-changed" : "process-or-input-changed" };
  try {
    if (idleComposer(view.agent)) return;
  } catch (error) {
    if (!automatic) throw error;
    // A failed screen read can only defer after a fresh process check.
  }
  return automatic
    ? { reason: "input-unconfirmed", due: Date.now() + recheckMs }
    : { reason: "process-or-input-changed" };
}

function matchingProgress(t, decision) {
  const p = progress(t, decision);
  const pid = p?.accepted?.pid;
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    !p.accepted.instance ||
    !p.accepted.started ||
    p.attempt !== t.attempt ||
    !workerLabel(t) ||
    p.window !== t.window ||
    p.pane !== t.pane ||
    !/^session:/.test(t.session) ||
    !uuid.test(t.session.slice(8)) ||
    !/^window:/.test(t.window) ||
    !uuid.test(t.window.slice(7)) ||
    !/^block:/.test(t.pane) ||
    !uuid.test(t.pane.slice(6))
  )
    return;
  return p;
}

export function cleanup(t, decision, automatic, sweep, listenerCurrent, mode) {
  const named = mode === "retire" || mode === "preview";
  const preview = mode === "preview";
  if (named && (!sweep || !automatic)) throw new Error("Expected a named cleanup policy.");
  if (!named && decision?.state !== "completed" && (!automatic || sweep || t.agent !== "codex" || uuid.test(t.id))) return;
  if (!t.interactive && t.agent !== undefined && t.agent !== "codex") return;
  const { key, old, intent } = reservation(t);
  const state = resource(t, decision, undefined, sweep, named);
  const { end } = state;
  if (state.state === "cleaned" || intent?.state === "retained") return named ? state : undefined;
  const reconcile = state.state === "unconfirmed";
  if (preview && reconcile) return state;
  if (!reconcile && !end && (named || decision?.state !== "completed"))
    return named ? { state: "retained", reason: "not-retirable" } : undefined;
  if (!reconcile && (old && (!sweep || named) || (!automatic && t.interactive))) return named ? state : undefined;
  if (!automatic && !reconcile && !verified(t, decision.verifiedAt, Date.now())) return;
  if (automatic && !reconcile) {
    if (!["pending", "deferred"].includes(state.state)) return named ? state : undefined;
    if (Date.now() < state.due) return named ? state : state.due;
  }
  function retain(reason) {
    if (named) return { state: "retained", reason };
    if (!automatic) return keep(t, reason);
    // GitHub publication and slot accounting require the original hold until exit.
    if (uuid.test(t.id)) return audit(t, key, "retained", reason, true);
    if (!recorded(t, key)) audit(t, ".resource", "retained", reason, true, undefined, end?.reason);
  }
  function defer(hold) {
    if (named) return { state: "deferred", ...hold };
    if (recorded(t, key)) return;
    audit(t, ".resource", "deferred", hold.reason, true, hold.due, end?.reason);
    return hold.due;
  }
  try {
    const p = t.interactive ? read(t.id + ".progress") : matchingProgress(t, decision);
    if (!p) {
      if (!reconcile) return retain("missing-identity");
      return;
    }
    let guard;
    if (end) {
      const proof = retirementProof(t, p, decision);
      if (!proof) return retain("turn-or-evidence-changed");
      // A named terminal sweep can recheck a later idle timestamp only after
      // another full quiet interval, with the same original turn and no input.
      const cutoff = named ? Date.now() - end.delay * 1000 : end.at;
      guard = { end, proof, cutoff };
      const check = checkAuthorization(t, p, decision, automatic, sweep, guard);
      if (check.reason) return retain(check.reason);
    }
    const absent = () => t.interactive ? nativeAbsent(t, p) : snapshot(t, p.accepted).absent;
    let view = t.interactive ? undefined : snapshot(t, p.accepted);
    if (view?.absent || (t.interactive && reconcile && absent())) {
      if (preview) return retain("already-absent");
      audit(t, ".resource", "cleaned", reconcile ? "close-confirmed" : "already-absent", automatic);
      return;
    }
    if (reconcile) return;
    if (t.interactive) {
      const policy = sweep ?? workerPolicy(t);
      if (!policy?.cleanup || !policy.include?.includes(t.agent) || policy.thread !== t.thread)
        return retain("authorization-or-task-changed");
      const readiness = nativeReadiness(t, p, decision, policy.delay);
      if (!isDeepStrictEqual(workerPolicy(sweep ? undefined : t), policy))
        return retain("authorization-or-task-changed");
      if (readiness === "input-unconfirmed" || readiness === "foreground") {
        const due = Date.now() + recheckMs;
        if (recorded(t, key)) return;
        audit(t, ".resource", "deferred", readiness, true, due);
        return due;
      }
      if (readiness !== "idle") return retain("native-idle-unconfirmed");
    } else {
      let hold = preflight(t, p, decision, view, automatic, sweep, guard);
      if (!hold) {
        // A slow inspection can span a new turn, process or Workmux update.
        view = snapshot(t, p.accepted);
        hold = preflight(t, p, decision, view, automatic, sweep, guard);
      }
      if (hold && hold.due === undefined) return retain(hold.reason);
      if (!hold) {
        // Screen reads may span a new Workmux turn or changes to the workspace.
        const final = snapshot(t, p.accepted);
        if (final.observedAt < view.observedAt) return retain("invalid-done-time");
        const changed = unsafe(t, p, decision, final, automatic, guard);
        if (changed) return retain(changed);
        view = final;
      }
      if (!idleWorkerProcess(view.agent, p.accepted.pid, guard?.cutoff ?? decision.verifiedAt))
        return retain(automatic ? "process-changed" : "process-or-input-changed");
      if (!hold) {
        const focus = location(t);
        if (automatic && focus.foreground) hold = { reason: "foreground", due: Date.now() + recheckMs };
        else if (!focus.background) return retain("window-or-focus-changed");
      }
      // Screen and focus reads can outlive the authorization or the accepted turn.
      const check = checkAuthorization(t, p, decision, automatic, sweep, guard);
      if (check.reason) return retain(check.reason);
      if (Date.now() < view.observedAt) return retain("invalid-done-time");
      hold ??= waitForDone(t, guard?.end.at ?? decision.verifiedAt, view, check.delay);
      if (hold) return defer(hold);
    }
    if (sweep && !listenerCurrent?.()) return retain("listener-changed");
    if (guard) {
      if (!isDeepStrictEqual(end, retirement(t, p, decision, sweep ?? workerPolicy(t), named)))
        return retain("retirement-changed");
      const live = sweep && listener(t.session);
      if (sweep && !listenerCurrent()) return retain("listener-changed");
      if (!idleComposer(view.agent)) return defer({ reason: "input-unconfirmed", due: Date.now() + recheckMs });
      const final = snapshot(t, p.accepted);
      if (final.observedAt < view.observedAt) return retain("invalid-done-time");
      const reason = unsafe(t, p, decision, final, automatic, guard);
      if (reason) return retain(reason);
      const hold = waitForDone(t, end.at, final, end.delay);
      if (hold) return hold.due ? defer(hold) : retain(hold.reason);
      if (!idleWorkerProcess(final.agent, p.accepted.pid, guard.cutoff))
        return retain("process-changed");
      const focus = location(t);
      if (focus.foreground) return defer({ reason: "foreground", due: Date.now() + recheckMs });
      if (!focus.background) return retain("window-or-focus-changed");
      const check = checkAuthorization(t, p, decision, automatic, sweep, guard);
      if (check.reason) return retain(check.reason);
      if (!authority(t, p, decision, automatic, sweep) || recorded(t, key) || Date.now() < final.observedAt)
        return retain("authorization-or-task-changed");
      if (sweep && !isDeepStrictEqual(live, listener(t.session))) return retain("listener-changed");
    }
    if (preview) return { state: "ready", reason: end.reason };
    // Takeover and close share one exclusive slot. After reservation only read-back is safe.
    audit(t, key, "unconfirmed", "close-unconfirmed", automatic, undefined, end?.reason);
    try {
      run("rex", ["--autostart=false", "block", "close", "-s", t.session, "-w", t.window, t.pane]);
    } catch {
      // Rex may have closed the block before the reply was lost.
    }
    if (absent())
      audit(t, ".resource", "cleaned", "close-confirmed", automatic);
  } catch {
    if (named && !recorded(t, key)) return retain("inspection-failed");
    if (!recorded(t, key)) audit(t, ".resource", "failed", "inspection-failed", automatic, undefined, end?.reason);
  }
}

function nativeAbsent(t, p) {
  if (p.attempt !== t.attempt || p.pane !== t.pane || p.window !== t.window ||
      location(t).panes.has(t.pane)) return false;
  const pids = t.agent === "dst" ? [p.accepted.pid, p.accepted.launcher] : [p.accepted.pid];
  if (!pids.every((pid) => Number.isSafeInteger(pid) && pid > 1 && gone(pid))) return false;
  const raw = JSON.parse(run("workmux", ["status", "--json"]));
  return raw.context?.backend === "rex" && raw.scope?.repository === process.cwd() &&
    !raw.state_files_invalid_matching_context && !raw.agents.some((a) => a.pane_id === t.pane);
}
