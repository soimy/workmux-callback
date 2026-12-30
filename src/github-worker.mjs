import { authorize } from "./github-policy.mjs";
import { atomic, checkStore, lookup, storePath, subscription } from "./github-store.mjs";
import { run, uuid } from "./runtime.mjs";
import { bindingID, read, worker, workerDecision } from "./worker-state.mjs";
import { takenOver } from "./worker-cleanup.mjs";
import { endedTurn, registration } from "./worker-receipt.mjs";
import { status } from "./rex.mjs";

export function assigned(t) {
  const task = worker(t.id);
  if (!task && !t.worker) return;
  if (
    !task ||
    t.worker?.id !== t.id ||
    task.attempt !== t.worker.attempt ||
    task.sandbox !== t.worker.sandbox
  )
    throw new Error("Missing or mismatched Worker reservation.");
  return task;
}

export function beforeLaunch(task) {
  return ["workspace", "authorization", "listener"].includes(task.stage) &&
    !task.started && !task.label && !task.pane && !task.window && !read(task.id + ".progress");
}

export function checkBase(task, commit) {
  if (task.sandbox !== "read-only") return;
  if (
    commit ||
    task.workspace?.path !== process.cwd() ||
    run("git", ["rev-parse", "HEAD"]).trim() !== task.workspace.sha
  )
    throw new Error("Read-only Worker base changed or unexpected commit.");
}

export function obsolete() {
  return { state: "superseded", reason: "任务已被替换。停止处理，不采纳本轮结论。" };
}

function idle(task, progress) {
  const { pid, id, started, instance } = progress.accepted;
  const { pane, window } = progress;
  if (
    !/^block:/.test(pane) || !uuid.test(pane.slice(6)) ||
    !/^window:/.test(window) || !uuid.test(window.slice(7)) ||
    !/^session:/.test(task.session) || !uuid.test(task.session.slice(8)) ||
    (task.pane && task.pane !== pane) ||
    (task.window && task.window !== window)
  )
    return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === "ESRCH";
  }
  // The interactive Codex process can outlive its turn. Prove that the same pane is idle.
  if (!instance || !started) return false;
  const owner = registration({ ...task, pane }, pid);
  if (owner?.id !== id || owner.started !== started || owner.instance !== instance) return false;
  const info = JSON.parse(
    run("rex", ["--autostart=false", "block", "inspect", "-s", task.session, pane, "--json"]),
  );
  if (info.block?.window_id !== window) return false;
  const record = status({ session: task.session, pane_id: pane, workdir: task.workspace.path });
  return record?.state === "done" && record.owner.pid === pid;
}

export function workerExecution(t, sub, retired) {
  try {
    const task = assigned(t);
    if (!task) return;
    if (retired && beforeLaunch(task)) return;
    if (
      (task.agent ?? "codex") !== "codex" ||
      task.thread !== sub.thread ||
      task.binding !== bindingID() ||
      (takenOver(task) && (!retired || read(task.id + ".intent")?.reason !== "cancelled"))
    )
      return "unconfirmed";
    const p = read(t.id + ".progress");
    const decision = workerDecision(task);
    if (!endedTurn(task, p, t, retired) || !idle(task, p))
      return p?.attempt === task.attempt && p.state === "running" ? "running" : "unconfirmed";
    if (decision?.state === "completed" && p.state === "pending-review" && p.report?.passed) return "verified";
    return p.state === "pending-review" ? "pending-review" : "manual";
  } catch {
    return "unconfirmed";
  }
}

// Serialize progress, delivery and cleanup with replacement and policy changes.
// Local Workers never open the GitHub database. Missing history is not proof of replacement.
export function withGitHubWorker(task, action, fn) {
  if (!uuid.test(task.id)) return fn();
  checkStore();
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(storePath);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000");
    return atomic(db, () => {
      const sub = subscription(db);
      const { t, superseded } = lookup(db, task.id, true);
      if (action === "observe" &&
          (superseded || (t.state !== "claimed" && workerDecision(task)?.state !== "completed")))
        return;
      if (sub.thread !== task.thread || task.binding !== bindingID() ||
          assigned(t)?.attempt !== task.attempt || task.sandbox !== t.worker.sandbox)
        throw new Error("Mismatched GitHub Worker.");
      try {
        authorize(db, sub, t);
      } catch (error) {
        if (action === "observe") return;
        throw error;
      }
      if (superseded) {
        if (action !== "status") throw new Error("Unknown or superseded GitHub task.");
        checkBase(task);
        return obsolete();
      }
      if (t.state === "closed") throw new Error("Closed GitHub task.");
      return fn();
    });
  } finally {
    db.close();
  }
}
