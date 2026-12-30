import { setTimeout as delay } from "node:timers/promises";
import { headless } from "./headless.mjs";
import { runnerPresent } from "./rex.mjs";
import { log, useRepository } from "./runtime.mjs";
import { checkInbox, requireCoordinator } from "./tickets.mjs";
import { bindingID, read, save, worker } from "./worker-state.mjs";
import { hash, parseReport } from "./worker-receipt.mjs";

// Rex returns the window identity to dispatch, not to the child. Wait for its reservation.
async function runWorker(id, attempt, message) {
  useRepository();
  checkInbox();
  let task;
  for (let i = 0; i < 80; i++) {
    task = worker(id);
    if (task?.attempt !== attempt || task.pane) break;
    await delay(100);
  }
  if (
    !task?.pane ||
    task.attempt !== attempt ||
    task.sandbox !== "read-only" ||
    !["agy", "dst"].includes(task.agent) ||
    task.workspace.path !== process.cwd() ||
    task.promptHash !== hash(message) ||
    task.binding !== bindingID() ||
    read(id + ".decision") ||
    !runnerPresent(task, process.pid)
  )
    throw new Error();
  requireCoordinator(task.thread);
  const key = id + ".runner";
  const record = {
    attempt,
    agent: task.agent,
    pane: task.pane,
    window: task.window,
    promptHash: task.promptHash,
    pid: process.pid,
  };
  save(key, record, true);
  const update = () => {
    save(key, record);
    save("worker-change", attempt);
  };
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.once(signal, () => controller.abort());
  try {
    const answer = await headless(task.agent, message, {
      signal: controller.signal,
      accepted(session) {
        record.id = session;
        update();
        log("Read-only Worker running.");
      },
    });
    record.report = parseReport(answer);
    update();
    log(record.report.passed ? "Worker ended. Independent review required." : "Worker blocked.");
  } catch {
    record.failed = true;
    update();
    throw new Error();
  }
}

runWorker(...process.argv.slice(2)).catch(() => {
  log("Worker unconfirmed. Inspect the original task before retrying.");
  process.exitCode = 1;
});
