import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { digest } from "./local-policy.mjs";
import { run } from "./runtime.mjs";
import { candidateSnapshot, removedSnapshot } from "./worker-candidate.mjs";
import { evidence, hash, retirementReceipt, runnerRecord } from "./worker-receipt.mjs";
import { snapshot } from "./development.mjs";
import { checkInbox } from "./tickets.mjs";
import { cleanCallbacks, usageCovered } from "./workflow-usage.mjs";
import { packetReceipt } from "./workflow-review.mjs";

function requireProof(ok) {
  if (!ok) throw new Error("Workflow proof not confirmed.");
}

const candidateView = (job, commit) =>
  job.state === "removed" ? removedSnapshot(job, commit) : candidateSnapshot(job, commit);

function turn({ task, progress, proof, transcript }, job, commit, packet, template) {
  requireProof(task.binding === job.binding && task.plan === job.plan && task.policy === job.policy &&
    task.workflow === 1 && Number.isSafeInteger(task.generation) && task.generation > 0 &&
    progress.accepted.id.toLowerCase() !== task.thread.split(":").at(-1).toLowerCase() &&
    task.chain?.includes(task.id) && progress.report?.checked === true && proof);
  // Verifiable receipt paths (M2 will replace legacy rollout/proposal checks with unified adapters).
  if (task.agent === "codex") requireProof(retirementReceipt(task, progress) === proof);
  else if (packet) {
    requireProof(["agy", "dst"].includes(task.agent) && !task.interactive && !task.edit && !task.edits);
    const raw = packetReceipt(task, template, packet, transcript);
    return requireProof(raw.proof === proof && isDeepStrictEqual(raw.progress, progress));
  } else {
    requireProof(["agy", "dst"].includes(task.agent) && !task.interactive && task.model === "default" &&
      task.edit && task.testFile && task.sandbox === "workspace-write" && progress.proof === proof &&
      progress.accepted.turn === undefined);
    checkInbox();
    const runner = runnerRecord(task, progress.accepted);
    requireProof(runner && digest(runner) === proof && runner.check?.exit === 0 &&
      runner.check.hash === (job.state === "removed" ? removedSnapshot(job, commit).proposal(task) : snapshot(task, commit)));
  }
  requireProof(evidence(task, progress));
}

export function checkTemplate(ctx, step, role, task) {
  if (ctx.owner) requireProof(ctx.owner === task.thread);
  if (!ctx.agents || !step[role]) return requireProof(task.agent === "codex");
  const agent = ctx.agents[step[role]];
  requireProof(agent.role === role && task.agent === agent.harness && task.model === agent.model &&
    task.templateHash === digest(agent));
  // Legacy single-file proposal check retained until M2 unified proposal/workspace-write adapters land.
  if (agent.permission === "proposal") requireProof(isDeepStrictEqual(step.files, [task.edit]) &&
    isDeepStrictEqual(step.tests, [task.testFile]));
}

export function reviewPacket(job, author, commit) {
  requireProof(author.proof === job.proof && author.task.id === job.id &&
    author.task.attempt === job.attempt && author.task.generation === job.generation && author.task.worker === job.worker);
  turn(author, job, commit);
  const view = candidateView(job, commit);
  requireProof(view.hash === job.candidate);
  const pin = { id: job.id, attempt: job.attempt, base: job.base, generation: job.generation,
    candidate: digest([view.hash, job.proof, job.attempt, job.generation]) };
  return { pin, files: view.files, tests: author.progress.report.tests };
}

function audit(job, author, review, commit, template) {
  const a = author.task;
  const r = review.task;
  const packet = reviewPacket(job, author, commit);
  requireProof(r.sandbox === "read-only" && r.thread === a.thread &&
    r.workspace.path === job.repo && r.workspace.sha === job.base &&
    ["id", "worker", "attempt", "pane", "window"].every(k => a[k] && r[k] && a[k] !== r[k]) &&
    review.progress.accepted.id.toLowerCase() !== author.progress.accepted.id.toLowerCase() &&
    isDeepStrictEqual(r.pin, packet.pin) && r.inspection === digest(packet));
  turn(review, job, undefined, packet, template);
  return review.progress.report.verdict;
}

// Check raw before/after bytes, including new files, without running worktree filters.
function cleanDiff(files) {
  const cwd = mkdtempSync(join(tmpdir(), "workflow-diff-"));
  try {
    for (const side of ["before", "after"]) {
      mkdirSync(join(cwd, side));
      files.forEach((file, i) => {
        if (file[side] !== null) writeFileSync(join(cwd, side, String(i)), file[side]);
      });
    }
    const result = spawnSync("git", ["diff", "--no-index", "--check", "--no-ext-diff", "--no-textconv",
      "--", "before", "after"], { cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
      timeout: 8000 });
    requireProof(!result.error && [0, 1, 3].includes(result.status));
    return result.status !== 3 && !result.stdout.length && !result.stderr.length;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function command(step, kind) {
  const files = { test: step.tests, full: [], "end-to-end": step.e2e }[kind];
  requireProof(Array.isArray(files) && (kind === "full" || files.length) && files.every(file =>
    typeof file === "string" && /^test\/(?:[\w-]+\/)*[\w.-]+\.test\.mjs$/.test(file)));
  return ["--test", "--test-reporter=tap", ...files];
}

function runPin(job, step, kind) {
  return digest([job.attempt, job.generation, job.candidate, step.validators, command(step, kind), kind]);
}

// The host must already isolate the checkout. An empty HOME alone cannot sandbox repository code.
export function runCheck(ctx, job, step, kind) {
  const args = command(step, kind);
  requireProof(ctx.isolated === true && ctx.check(job, kind) === true);
  const cwd = job.workspace.path;
  const commit = kind === "end-to-end" ? run("git", ["-C", cwd, "rev-parse", "HEAD"]).trim() : undefined;
  const view = candidateSnapshot(job, commit);
  requireProof(view.hash === job.candidate);
  const home = mkdtempSync(join(tmpdir(), "workflow-check-"));
  try {
    requireProof(ctx.check(job, kind) === true);
    view.unchanged();
    const result = spawnSync(process.execPath, args, {
      cwd, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8", timeout: 600000, maxBuffer: 8 * 1024 * 1024,
    });
    view.unchanged();
    requireProof(ctx.check(job, kind) === true && !result.error && Number.isInteger(result.status));
    const count = name => Number(result.stdout.match(new RegExp("^# " + name + " ([0-9]+)$", "m"))?.[1]);
    const record = { pin: runPin(job, step, kind), exit: result.status, output: hash(result.stdout),
      tests: count("tests"), passed: count("pass"), skipped: count("skipped") };
    return { ...record, proof: digest(record) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function tested(job, step, kind, receipt) {
  const { proof, ...record } = receipt;
  requireProof(record.pin === runPin(job, step, kind) && proof === digest(record) &&
    Number.isInteger(record.exit) && /^[a-f0-9]{64}$/.test(record.output));
  return record.exit === 0 && Number.isSafeInteger(record.tests) && record.tests > 0 &&
    record.tests === record.passed && record.skipped === 0;
}

// Only the trusted executor supplies raw receipts. Events and Worker reports cannot select a verdict.
export function validateGoal(ctx, step, seen) {
  const { job, author, review, test, full, commit, remote, e2e, usage } = seen;
  const { attempt, generation, candidate } = job;
  let level = 0;
  let view;
  function guard() {
    requireProof(ctx.check(job, "validate") === true && job.worker === author.task.worker);
    checkTemplate(ctx, step, "developer", author.task);
    turn(author, job, commit);
    if (review) checkTemplate(ctx, step, "reviewer", review.task);
    if (review) audit(job, author, review, commit, ctx.agents?.[step.reviewer]);
    view?.unchanged();
  }
  function result(outcome, action) {
    // Usage is plan-wide. A later sibling's valid calls must not change this candidate's identity.
    const proof = digest([attempt, generation, candidate, author?.proof, test?.proof, review?.proof,
      full?.proof, commit, remote, e2e?.proof, outcome === "pass" ? null : usage, level, outcome, action]);
    return { level, outcome, action, proof, generation, attempt, candidate, guard, usage };
  }
  try {
    requireProof(ctx.check(job, "validate") === true && job.id === step.id && job.plan === ctx.plan &&
      job.binding === ctx.binding && job.policy === ctx.policy && job.repo === process.cwd() &&
      ["closed", "accepted", "removed"].includes(job.state) && job.proof === author.proof && author.task.id === job.id &&
      job.worker && job.worker === author.task.worker &&
      author.task.attempt === attempt && author.task.generation === job.generation && author.task.sandbox === "workspace-write" &&
      isDeepStrictEqual(author.task.workspace, job.workspace));
    checkTemplate(ctx, step, "developer", author.task);
    turn(author, job, commit);
    level = 1;
    view = candidateView(job, commit);
    requireProof(view.hash === candidate && view.files.every(f => step.files.includes(f.path)));
    if (seen.intervention === "replan") return result("escalate", "replan");
    if (!cleanDiff(view.files) || step.artifacts?.some(file =>
      !view.files.some(entry => entry.path === file && entry.after !== null))) return result("fail", "repair");
    if (!test) return result("pass", "test");
    if (!tested(job, step, "test", test)) return result("fail", "repair");
    level = 2;
    if (!review) return result("pass", "review");
    checkTemplate(ctx, step, "reviewer", review.task);
    const verdict = audit(job, author, review, commit, ctx.agents?.[step.reviewer]);
    if (verdict === "changes") return result("fail", "repair");
    requireProof(verdict === "pass");
    if (!full) return result("pass", "full");
    if (!tested(job, step, "full", full)) return result("fail", "repair");
    if (!commit) return result("pass", "commit");
    requireProof(ctx.check(job, "commit") === true);
    if (!remote) return result("pass", "push");
    requireProof(commit === remote && ctx.check(job, "push") === true);
    level = 3;
    if (!e2e) return result("pass", "end-to-end");
    if (!tested(job, step, "end-to-end", e2e)) return result("blocked", null);
    const pair = [author, review].map(({ progress: { accepted: a } }) => digest([a.id, a.turn ?? a.pid]));
    const required = seen.required ?? { workers: pair, wakes: [] };
    if (!pair.every(id => required.workers.includes(id)) || !usageCovered(usage, required))
      return result("inconclusive", "supplement");
    requireProof(usage.coordinator.calls <= ctx.calls && cleanCallbacks(usage));
    guard();
    return result("pass", null);
  } catch {
    return result("blocked", null);
  }
}
