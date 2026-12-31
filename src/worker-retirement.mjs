import { isDeepStrictEqual } from "node:util";
import { digest } from "./local-policy.mjs";
import { local, read, save, workerDecision, workerPolicy } from "./worker-state.mjs";
import { retirementPlan } from "./worker-inbox.mjs";
import { retirementReceipt } from "./worker-receipt.mjs";
import { retirementSnapshot } from "./worker-candidate.mjs";

function eligible(t) {
  return local.test(t.id) && t.agent === "codex" && !t.interactive && !t.prReview &&
    !t.edit && !t.edits && !t.failure && t.stage === "registration" &&
    t.sandbox === (t.workspace.name ? "workspace-write" : "read-only");
}

// Nothing here is a delivery decision. Pin original output, including malformed
// reports, and any uncommitted files before allowing asynchronous retirement.
export function retirementProof(t, p, decision) {
  const receipt = retirementReceipt(t, p);
  if (!receipt) return;
  if (p.retirementReceipt && receipt !== p.retirementReceipt) return;
  const delivered = decision?.state === "completed";
  if (delivered && !!decision.commit !== !!t.workspace.name) return;
  const candidate = t.workspace.name && retirementSnapshot(t, delivered ? decision.commit : undefined);
  const hash = digest([receipt, candidate?.hash]);
  if (!delivered && p.retirementHash && hash !== p.retirementHash) return;
  return { hash, receipt, unchanged: candidate?.unchanged };
}

export function pinRetirement(t, p) {
  if (p.stage !== "done" || !eligible(t) || !workerPolicy(t)?.retire) return;
  try {
    const proof = retirementProof(t, p);
    if (proof) {
      p.retirementHash = proof.hash;
      p.retirementReceipt = proof.receipt;
    }
  } catch {
    // Unverifiable files must never prevent an ordinary report or review.
  }
}

export function lateCancellation(t, p, decision, report) {
  const key = t.id + ".retired-turn";
  if (!eligible(t) || !workerPolicy(t)?.retire || !report || read(t.id + ".intent") || read(key)) return;
  const late = { ...p, ...report, at: Date.now(), original: digest(p) };
  pinRetirement(t, late);
  // A failed first capture is final too. A later scan might see someone else's edits.
  if (isDeepStrictEqual(decision, workerDecision(t)) && isDeepStrictEqual(p, read(t.id + ".progress")))
    save(key, late.retirementHash ? late : { attempt: t.attempt, original: late.original, failed: true }, true);
}

export function retirement(t, p, decision, policy, named) {
  if (!policy?.cleanup || (!named && !policy.retire) || !eligible(t) ||
      p?.attempt !== t.attempt || p.stage !== "done" || !p.report || p.delivery === "sending" ||
      (!named && (!p.retirementHash || !p.retirementReceipt)) || !Number.isSafeInteger(p.at) ||
      p.at < t.started || p.at > Date.now()) return;
  let reason;
  let at = p.at;
  if (decision?.state === "completed" && named) {
    if (p.state !== "pending-review" || !p.report.passed || p.failure) return;
    reason = "completed";
    at = decision.verifiedAt;
  } else if (decision?.state === "cancelled") {
    if (t.plan && !retirementPlan(t, p, true)) return;
    reason = "cancelled";
    at = Math.max(p.at, decision.cancelledAt ?? (named ? p.at : NaN));
  } else if (!decision) {
    const plan = t.plan && retirementPlan(t, p);
    if (t.plan && !plan) return;
    if (p.state === "blocked" && p.report.passed === false &&
        ["report", "command"].includes(p.failure?.stage)) reason = "failed";
    if (p.state === "pending-review" && p.report.passed && !p.failure &&
        ["expired", "returned"].includes(plan)) reason = plan;
  }
  if (!reason || !Number.isSafeInteger(at) || at < p.at || at > Date.now()) return;
  return { reason, at, delay: policy.delay * (p.failure ? 3 : 1) };
}
