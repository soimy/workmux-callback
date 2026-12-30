import { checkStep } from "./worker-inbox.mjs";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { developmentBase, develop } from "./development.mjs";
import { takenOver } from "./worker-cleanup.mjs";
import { headless } from "./headless.mjs";
import { runnerPresent } from "./rex.mjs";
import { log, useRepository, uuid } from "./runtime.mjs";
import { checkInbox, requireCoordinator } from "./tickets.mjs";
import { bindingID, local, read, save, worker } from "./worker-state.mjs";
import { hash, parseReport } from "./worker-receipt.mjs";
import { diagnose, failure, WorkerFailure } from "./worker-failure.mjs";

function parseProposal(answer) {
  let value;
  try {
    value = JSON.parse(answer);
  } catch {
    throw new WorkerFailure("proposal-json");
  }
  if (
    typeof value?.passed !== "boolean" ||
    typeof value.result !== "string" ||
    !value.result.trim() ||
    (value.passed && (typeof value.before !== "string" || typeof value.after !== "string"))
  )
    throw new WorkerFailure("proposal-fields");
  return value;
}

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
    (task.edit
      ? task.sandbox !== "workspace-write" || !uuid.test(task.thread) || !local.test(task.id)
      : task.sandbox !== "read-only" || task.workspace.path !== process.cwd()) ||
    !["agy", "dst"].includes(task.agent) ||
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
    const { signal } = controller;
    function active() {
      if (task.plan) checkStep(task);
      requireCoordinator(task.thread);
      if (
        signal.aborted ||
        !runnerPresent(task, process.pid) ||
        !isDeepStrictEqual(worker(id), task) ||
        task.binding !== bindingID() ||
        read(id + ".decision") ||
        takenOver(task)
      )
        throw new WorkerFailure("inactive");
    }
    if (task.edit) {
      active();
      developmentBase(task);
    }
    if (task.plan) checkStep(task);
    const answer = await headless(task.agent, message, {
      cwd: task.workspace.path,
      signal,
      accepted(session) {
        record.id = session;
        update();
        log("Worker running.");
      },
    });
    if (task.edit) {
      const proposal = parseProposal(answer);
      const { result, passed } = proposal;
      const tests = "node --test " + task.testFile;
      record.report = parseReport(JSON.stringify({ result, passed, tests }));
      if (record.report.passed) {
        record.check = await develop(task, proposal, active, signal);
        record.report = parseReport(
          JSON.stringify({ result, passed, tests: tests + " (exit " + record.check.exit + ")" }),
          record.check.exit === 0,
        );
        if (record.check.exit !== 0) record.report.failure = failure("test-failed");
      }
    } else record.report = parseReport(answer);
    if (record.report.failure) {
      record.failure = record.report.failure;
      delete record.report.failure;
    }
    update();
    log(record.report.passed ? "Worker ended. Independent review required." : "Worker blocked.");
  } catch (error) {
    record.failed = true;
    delete record.report;
    record.failure = diagnose(error);
    update();
    throw new Error();
  }
}

runWorker(...process.argv.slice(2)).catch(() => {
  log("Worker unconfirmed. Inspect the original task before retrying.");
  process.exitCode = 1;
});
