import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { getAdapter } from "./adapters/index.mjs";
import { parseEvent } from "./headless.mjs";
import { digest } from "./local-policy.mjs";
import { removedSnapshot } from "./worker-candidate.mjs";
import { evidence, hash, parseReport, retirementReceipt, reviewReport, runnerRecord } from "./worker-receipt.mjs";
import { snapshot } from "./development.mjs";
import { checkInbox } from "./tickets.mjs";
import { cleanCallbacks, usageCovered } from "./workflow-usage.mjs";
import { repoOf } from "./workflow-events.mjs";
import { checkSnapshot, checkSnapshotAsync, repoOperations, workflowSnapshot } from "./workflow-resources.mjs";
import { packetReceipt } from "./workflow-review.mjs";

function requireProof(ok) {
  if (!ok) throw new Error("Workflow proof not confirmed.");
}

function proposalReceipt(task, progress, proof, job, commit) {
  checkInbox();
  const runner = runnerRecord(task, progress.accepted);
  requireProof(runner && digest(runner) === proof && runner.check?.exit === 0 &&
    runner.check.hash === (job.state === "removed" ? removedSnapshot(job, commit).proposal(task) : snapshot(task, commit)));
  requireProof(evidence(task, progress));
}

const inRepo = repoOperations(import.meta, proposalReceipt);

function turn({ task, progress, proof, transcript }, job, commit, packet, template) {
  const thread = task.thread.includes(":") ? task.thread.slice(task.thread.indexOf(":") + 1) : task.thread;
  requireProof(task.binding === job.binding && task.plan === job.plan && task.policy === job.policy &&
    task.workflow === 1 && Number.isSafeInteger(task.generation) && task.generation > 0 &&
    progress.accepted.id.toLowerCase() !== thread.toLowerCase() &&
    task.chain?.includes(task.id) && progress.report?.checked === true && proof);
  if (task.receipt === "adapter-v1") {
    const role = packet ? "reviewer" : "developer";
    const permission = packet ? "read-only" : template?.permission ?? task.sandbox;
    const { id, pid } = progress.accepted;
    if (task.reviewDir !== undefined) requireProof(packet && typeof task.reviewDir === "string" &&
      isAbsolute(task.reviewDir) && resolve(task.reviewDir) !== resolve(job.workspace.path));
    requireProof(permission === (packet ? "read-only" : "workspace-write") && task.sandbox === permission &&
      Number.isSafeInteger(pid) && progress.accepted.turn === undefined && progress.attempt === task.attempt &&
      progress.state === "pending-review" && !progress.failure && progress.proof === proof);
    const verified = getAdapter(task.agent).verifyReceipt({
      role, permission, cwd: task.reviewDir ?? task.workspace.path, model: task.model ?? "default",
      promptHash: task.promptHash, skillDigest: task.skillDigest, pid, proof,
    }, transcript);
    requireProof(verified.session === id && verified.proof === proof && id.toLowerCase() !== task.thread.toLowerCase() &&
      !task.excludedViewers?.includes(digest(id.toLowerCase())));
    const report = packet ? reviewReport(verified.answer, packet.pin) : parseReport(verified.answer, true);
    requireProof(report.passed === true && isDeepStrictEqual(report, progress.report));
    if (!packet) requireProof(Object.keys(parseEvent(verified.answer)).length === 3 &&
      report.result.isWellFormed() && report.tests.isWellFormed());
    return;
  }
  // Older rounds retain their original rollout, packet and proposal evidence.
  if (task.agent === "codex") requireProof(retirementReceipt(task, progress) === proof);
  else if (packet) {
    requireProof(["agy", "dst"].includes(task.agent) && !task.interactive && !task.edit && !task.edits);
    const raw = packetReceipt(task, template, packet, transcript);
    return requireProof(raw.proof === proof && isDeepStrictEqual(raw.progress, progress));
  } else {
    requireProof(["agy", "dst"].includes(task.agent) && !task.interactive && task.model === "default" &&
      task.edit && task.testFile && task.sandbox === "workspace-write" && progress.proof === proof &&
      progress.accepted.turn === undefined);
    return inRepo(job.repo, proposalReceipt, task, progress, proof, job, commit);
  }
  requireProof(evidence(task, progress));
}

export function checkTemplate(ctx, step, role, task) {
  if (ctx.owner) requireProof(ctx.owner === task.thread);
  const adapter = task.receipt === "adapter-v1";
  if (!ctx.agents || !step[role]) return requireProof(adapter ? !ctx.agents : task.agent === "codex");
  const agent = ctx.agents[step[role]];
  const model = adapter ? task.model ?? "default" : task.model;
  requireProof(agent.role === role && task.agent === agent.harness && model === agent.model &&
    task.templateHash === digest(agent));
  if (adapter) return requireProof(agent.permission === task.sandbox);
  if (agent.permission === "proposal") requireProof(isDeepStrictEqual(step.files, [task.edit]) &&
    isDeepStrictEqual(step.tests, [task.testFile]));
}

export function reviewPacket(job, author, commit, testReceipt) {
  requireProof(author.proof === job.proof && author.task.id === job.id &&
    author.task.attempt === job.attempt && author.task.generation === job.generation && author.task.worker === job.worker);
  turn(author, job, commit);
  const view = workflowSnapshot(job, commit);
  requireProof(view.hash === job.candidate);
  const pin = { id: job.id, attempt: job.attempt, base: job.base, generation: job.generation,
    candidate: digest([view.hash, job.proof, job.attempt, job.generation]) };
  const packet = { pin, files: view.files, tests: author.progress.report.tests };
  if (testReceipt !== undefined) {
    const { exit, tests, passed, skipped, output, proof } = testReceipt;
    packet.localTest = { exit, tests, passed, skipped, output, proof };
  }
  return packet;
}

function audit(job, author, review, commit, template, test) {
  const a = author.task;
  const r = review.task;
  const packet = reviewPacket(job, author, commit, test);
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

function runPin(job, step, kind, args = command(step, kind)) {
  return digest([job.attempt, job.generation, job.candidate, step.validators, args, kind]);
}

// The host must already isolate the checkout. An empty HOME alone cannot sandbox repository code.
function prepareCheck(ctx, job, step, kind) {
  const args = command(step, kind);
  const pin = runPin(job, step, kind, args);
  const cwd = job.workspace.path, repo = repoOf(ctx);
  function authorize() {
    requireProof(ctx.isolated === true && repoOf(job) === repo && repoOf(ctx) === repo &&
      job.workspace.path === cwd && pin === runPin(job, step, kind) && ctx.check(job, kind) === true);
  }
  authorize();
  const options = home => ({
    cwd, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"], timeout: 600000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
  });
  function receipt({ status, stdout, error }) {
    authorize();
    requireProof(!error && Number.isInteger(status));
    // Node reports fresh wall times even when every test and diagnostic is identical.
    const tap = stdout.toString("utf8").replace(/^((?: +duration_ms:|# duration_ms) )\d+(?:\.\d+)?$/gm, "$1<time>");
    const count = name => Number(tap.match(new RegExp("^# " + name + " ([0-9]+)$", "m"))?.[1]);
    const record = { pin, exit: status, output: hash(tap),
      tests: count("tests"), passed: count("pass"), skipped: count("skipped") };
    return { ...record, proof: digest(record) };
  }
  return { args, options, authorize, receipt };
}

export function runCheck(ctx, job, step, kind) {
  const { args, options, authorize, receipt } = prepareCheck(ctx, job, step, kind);
  const view = checkSnapshot(job, kind);
  using home = mkdtempDisposableSync(join(tmpdir(), "workflow-check-"));
  authorize();
  view.unchanged();
  const result = spawnSync(process.execPath, args, options(home.path));
  view.unchanged();
  return receipt(result);
}

function spawnCheck(args, options) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, options);
    const chunks = [];
    let bytes = 0, error, settled = false;
    function finish(status) {
      if (settled) return;
      settled = true;
      resolve({ status, stdout: Buffer.concat(chunks), error });
    }
    function stop(cause) {
      if (settled || error) return;
      error = cause;
      child.kill(options.killSignal);
    }
    child.on("error", cause => {
      if (settled) return;
      error ??= cause;
      if (!child.pid) finish(null);
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("error", stop);
      stream.on("data", chunk => {
        if (settled || error) return;
        bytes += chunk.length;
        if (bytes > options.maxBuffer) return stop(new Error("Workflow check output limit exceeded."));
        if (stream === child.stdout) chunks.push(chunk);
      });
    }
    child.once("close", finish);
  });
}

export async function runCheckAsync(ctx, job, step, kind) {
  const { args, options, authorize, receipt } = prepareCheck(ctx, job, step, kind);
  const view = await checkSnapshotAsync(job, kind);
  await using home = await mkdtempDisposable(join(tmpdir(), "workflow-check-"));
  authorize();
  await view.unchanged();
  ctx.signal?.throwIfAborted();
  const result = await spawnCheck(args, { ...options(home.path), signal: ctx.signal });
  ctx.signal?.throwIfAborted();
  await view.unchanged();
  return receipt(result);
}

export function tested(job, step, kind, receipt) {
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
    requireProof(ctx.check(job, "validate") === true && job.repo === repoOf(ctx) && job.worker === author.task.worker);
    checkTemplate(ctx, step, "developer", author.task);
    turn(author, job, commit, undefined, ctx.agents?.[step.developer]);
    if (review) checkTemplate(ctx, step, "reviewer", review.task);
    if (review) audit(job, author, review, commit, ctx.agents?.[step.reviewer], test);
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
      job.binding === ctx.binding && job.policy === ctx.policy && job.repo === repoOf(ctx) &&
      ["closed", "accepted", "removed"].includes(job.state) && job.proof === author.proof && author.task.id === job.id &&
      job.worker && job.worker === author.task.worker &&
      author.task.attempt === attempt && author.task.generation === job.generation && author.task.sandbox === "workspace-write" &&
      isDeepStrictEqual(author.task.workspace, job.workspace));
    checkTemplate(ctx, step, "developer", author.task);
    turn(author, job, commit, undefined, ctx.agents?.[step.developer]);
    level = 1;
    view = workflowSnapshot(job, commit);
    requireProof(view.hash === candidate && view.files.every(f => step.files.includes(f.path)));
    if (seen.intervention === "replan") return result("escalate", "replan");
    if (!cleanDiff(view.files) || step.artifacts?.some(file =>
      !view.files.some(entry => entry.path === file && entry.after !== null))) return result("fail", "repair");
    if (!test) return result("pass", "test");
    if (!tested(job, step, "test", test)) return result("fail", "repair");
    level = 2;
    if (!review) return result("pass", "review");
    checkTemplate(ctx, step, "reviewer", review.task);
    const verdict = audit(job, author, review, commit, ctx.agents?.[step.reviewer], test);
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
