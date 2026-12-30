import { isDeepStrictEqual } from "node:util";
import { checkInterrupt, developInteractive, validateEdits } from "./development.mjs";
import { interactiveProposal } from "./interactive-proposal.mjs";
import { log, uuid } from "./runtime.mjs";
import { diagnose, WorkerFailure } from "./worker-failure.mjs";
import { local, read, save } from "./worker-state.mjs";

const signals = ["SIGINT", "SIGTERM", "SIGHUP"];

function requirePending(t, p) {
  if (
    typeof t?.id !== "string" || !local.test(t.id) ||
    typeof t.thread !== "string" || !uuid.test(t.thread) ||
    typeof t.attempt !== "string" || !uuid.test(t.attempt) ||
    t.interactive !== true || !["agy", "dst"].includes(t.agent) ||
    t.sandbox !== "read-only" || t.edit !== undefined || t.prReview ||
    p?.state !== "pending-apply" || p.attempt !== t.attempt ||
    !t.pane || p.pane !== t.pane || !t.window || p.window !== t.window ||
    !p.accepted?.id || typeof p.proof !== "string" || !/^[a-f0-9]{64}$/.test(p.proof)
  )
    throw new WorkerFailure("inactive");
}

export async function applyInteractive(t, p, recheck, checkLocal) {
  requirePending(t, p);
  const { id, attempt } = t;
  const claim = { attempt, proof: p.proof };
  const task = structuredClone(t);
  const progress = structuredClone(p);
  const controller = new AbortController();
  const abort = () => controller.abort();

  function requireCurrent(expectedClaim) {
    checkLocal?.();
    if (
      controller.signal.aborted ||
      !isDeepStrictEqual(t, task) || !isDeepStrictEqual(p, progress) ||
      !isDeepStrictEqual(read(id + ".apply"), expectedClaim) ||
      !isDeepStrictEqual(read(id + ".progress"), progress) ||
      read(id + ".tested") !== undefined ||
      read(id + ".decision") !== undefined || read(id + ".intent") !== undefined
    )
      throw new WorkerFailure("inactive");
  }

  for (const name of signals) process.on(name, abort);
  let claimed = false;
  try {
    requireCurrent();
    const message = recheck();
    const { edits } = interactiveProposal(t, message);
    validateEdits(t.edits, t.testFile);
    // Live verification can take time. Re-read local state before the exclusive claim.
    await checkInterrupt(controller.signal);
    requireCurrent();
    save(id + ".apply", claim, true);
    claimed = true;

    function active() {
      try {
        if (recheck() !== message) throw new WorkerFailure("turn-changed");
        requireCurrent(claim);
      } catch (error) {
        // Keep an unknown live check error distinct from a replacement write failure.
        throw new WorkerFailure(diagnose(error).code);
      }
    }

    let record;
    try {
      const { hash, exit } = await developInteractive(t, edits, active, controller.signal,
        () => requireCurrent(claim));
      requireCurrent(claim);
      if (exit !== 0) throw new WorkerFailure("test-failed");
      record = { ...claim, check: { hash, exit } };
    } catch (error) {
      record = { ...claim, failure: diagnose(error) };
    }
    try {
      save(id + ".tested", record, true);
    } finally {
      try {
        save("worker-change", attempt);
      } catch {
        log("Worker wakeup failed. Check status locally. Do not repeat application.");
      }
    }
    return record;
  } catch (error) {
    // Never turn a publication error into a second write or expose a live check's exception.
    const failure = diagnose(error);
    if (claimed) return { ...claim, failure };
    throw new WorkerFailure(failure.code);
  } finally {
    for (const name of signals) process.off(name, abort);
  }
}
