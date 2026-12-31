import { run } from "./runtime.mjs";
import { digest } from "./local-policy.mjs";
import { candidateSnapshot } from "./worker-candidate.mjs";
import { dependenciesCurrent, processEvent, reconcileEffect, workflowState } from "./workflow-events.mjs";
import { acceptJob, enqueue, reconcileJob, resource, returnJob, startJob } from "./workflow-resources.mjs";
import { reviewPacket, runCheck, validateGoal } from "./workflow-validation.mjs";
import { resolveTeam } from "./workflow-config.mjs";

function verified(ok) {
  if (!ok) throw new Error("Workflow executor requires local reconciliation.");
}

const auditId = job => "audit-" + digest([job.id, job.attempt]).slice(0, 18);

function original(db, ctx, job) {
  const raw = ctx.round(job);
  const row = db.prepare("SELECT * FROM rounds WHERE repo=? AND id=? AND attempt=?")
    .get(job.repo, job.id, job.attempt);
  verified(row && row.generation === job.generation && row.worker === job.worker &&
    row.candidate === job.candidate && row.proof === job.proof && raw.proof === job.proof &&
    raw.task.attempt === job.attempt && raw.task.generation === job.generation && raw.task.id === job.id && raw.task.worker === job.worker &&
    ["id", "pane", "window", "promptHash"].every(k => raw.task[k] && raw.task[k] === job.handle[k]));
  return raw;
}

function readChecks(db, job) {
  const rows = db.prepare("SELECT kind,receipt FROM flow_checks WHERE attempt=?").all(job.attempt);
  return Object.fromEntries(rows.map(row => [row.kind, JSON.parse(row.receipt)]));
}

function inspect(db, ctx, step, job) {
  const data = readChecks(db, job);
  const peer = resource(db, auditId(job));
  verified(peer || (!data.full && !data.commit && !data.remote && job.state !== "accepted"));
  const author = original(db, ctx, job);
  const review = peer?.state === "closed" && original(db, ctx, peer);
  if (data.remote) verified(ctx.remote(job) === data.remote);
  const intervention = ctx.intervention?.(job);
  const usage = data.e2e && ctx.usage();
  return validateGoal(ctx, step, { ...data, job, author, review, usage, intervention });
}

function packet(db, ctx, job) {
  return reviewPacket(job, original(db, ctx, job));
}

// Recover only an already applied, reviewed commit. No Git write is retried.
export function recoverDelivery(db, ctx, id) {
  reconcileEffect(db, ctx, id, intent => {
    const { action, attempt, task } = intent;
    const job = resource(db, task);
    const { spec } = workflowState(db, ctx);
    const step = spec.steps.find(s => s.id === task);
    verified(["commit", "push"].includes(action) && job.attempt === attempt &&
      job.generation === intent.generation && job.candidate === intent.candidate &&
      ctx.check(job, "reconcile") === true && ctx.check(job, action) === true);
    const sha = run("git", ["-C", job.workspace.path, "rev-parse", "HEAD"]).trim();
    const view = candidateSnapshot(job, sha);
    verified(view.hash === job.candidate);
    const author = original(db, ctx, job);
    const review = original(db, ctx, resource(db, auditId(job)));
    const data = readChecks(db, job);
    const check = validateGoal({ ...ctx, agents: spec.agents }, step, { ...data, job, author, review, commit: sha, remote: null });
    verified(check.action === "push");
    if (action === "push") verified(data.commit === sha && ctx.remote(job) === sha);
    check.guard();
    view.unchanged();
    const kind = action === "push" ? "remote" : "commit";
    db.prepare("INSERT OR IGNORE INTO flow_checks VALUES(?,?,?)").run(attempt, kind, JSON.stringify(sha));
    return { id, confirmed: true, sha };
  });
}

// Events carry no commands. The trusted host owns launch, terminal observations, Git and usage readback.
export function driveWorkflow(db, ctx, event) {
  const flow = workflowState(db, ctx);
  const { spec } = flow;
  ctx = { ...ctx, agents: spec.agents, version: spec.version };
  verified(ctx.deadline === spec.deadline && ctx.repairs === spec.repairs && ctx.calls === spec.calls);
  const team = step => spec.agents && resolveTeam(spec, step, ctx.capabilities());
  let poll;
  function evaluate(step, task) {
    const job = resource(db, step.id);
    const blocked = { level: 0, outcome: "blocked", action: null, candidate: job?.candidate ?? null,
      generation: job?.generation ?? 1, attempt: job?.attempt ?? task.revision, proof: digest(["missing", step.id]) };
    if (!job) {
      if (task.started) return blocked;
      team(step);
      return { ...blocked, outcome: "pass", action: "develop", proof: digest([step.id, task.revision]) };
    }
    verified(job.plan === ctx.plan && job.binding === ctx.binding && job.policy === ctx.policy);
    const peer = resource(db, auditId(job));
    const pending = [job, peer].find(j => j && !["closed", "accepted"].includes(j.state));
    if (pending) {
      poll = { step, pending, job };
      return;
    }
    let result;
    try {
      result = inspect(db, ctx, step, job);
    } catch {
      // Readback failure must invalidate an earlier pass, even after completion.
      return blocked;
    }
    if (result.outcome === "pass" && !result.action && job.state === "closed") result.action = "accept";
    if (result.action && ctx.check(job, result.action) !== true)
      return { ...result, outcome: "blocked", action: null };
    return result;
  }
  function execute(intent) {
    const step = spec.steps.find(s => s.id === intent.task);
    const job = resource(db, step.id);
    const { action } = intent;
    let sha;
    function authorize() {
      verified(dependenciesCurrent(workflowState(db, ctx), step, recheck));
      const current = workflowState(db, ctx);
      const task = current.tasks[step.id];
      verified(current.spec.version === spec.version && current.status === "active" && task.pending === intent.id &&
        task.status === "uncertain" && task.revision === intent.revision &&
        ctx.check(current, action) === true && ctx.check(job ?? step, action) === true &&
        ctx.now() < Math.min(event.expires, current.spec.deadline));
    }
    authorize();
    if (action === "develop" || action === "review") {
      team(step);
      const dev = action === "develop";
      const role = dev ? "developer" : "reviewer";
      enqueue(db, ctx, { id: dev ? step.id : auditId(job), role, template: step[role], worker: step[role] });
    } else {
      verified(job.attempt === intent.attempt && job.generation === intent.generation &&
        job.candidate === intent.candidate);
      const record = (kind, value) => db.prepare("INSERT INTO flow_checks VALUES(?,?,?)")
        .run(job.attempt, kind, JSON.stringify(value));
      const verify = () => {
        const result = inspect(db, ctx, step, job);
        verified(result.proof === intent.proof);
        return { attempt: job.attempt, candidate: job.candidate, commit: readChecks(db, job).commit,
          verdict: result.outcome === "fail" ? "changes" : "pass" };
      };
      function beforeGit(commit) {
        const result = inspect(db, ctx, step, job);
        verified(result.action === action && result.proof === intent.proof);
        const view = candidateSnapshot(job, commit);
        verified(view.hash === job.candidate);
        result.guard();
        authorize();
        view.unchanged();
      }
      if (action === "repair") returnJob(db, { ...ctx, verify }, job);
      else if (action === "accept") acceptJob(db, { ...ctx, verify }, job);
      else if (["test", "full", "end-to-end"].includes(action))
        record(action === "end-to-end" ? "e2e" : action, runCheck(ctx, job, step, action));
      else if (action === "commit") {
        beforeGit();
        sha = ctx.commit(job);
        verified(sha && candidateSnapshot(job, sha).hash === job.candidate);
        record("commit", sha);
      } else if (action === "push") {
        const { commit } = readChecks(db, job);
        const prior = ctx.remote(job);
        verified(prior === null || prior === job.base);
        beforeGit(commit);
        ctx.push(job, commit);
        verified(ctx.remote(job) === commit);
        record("remote", commit);
        sha = commit;
      } else if (action === "supplement") verified(ctx.supplement(job) === true);
      else if (action === "replan") verified(ctx.wake(intent) === true);
      else throw new Error("Unsupported workflow action.");
    }
    return { id: intent.id, confirmed: true, sha };
  }
  const recheck = step => {
    const job = resource(db, step.id);
    const result = inspect(db, ctx, step, job);
    return job.state === "accepted" && result.outcome === "pass" && result.level === 3 && !result.action;
  };
  const callsUsed = () => ctx.usage()?.coordinator?.calls;
  processEvent(db, { ...ctx, execute, recheck, callsUsed }, event, evaluate);
  if (!poll) return;
  const { job, pending } = poll;
  function ready() {
    verified(dependenciesCurrent(workflowState(db, ctx), poll.step, recheck));
    const latest = workflowState(db, ctx);
    verified(latest.spec.version === spec.version && latest.status === "active" &&
      latest.tasks[event.task].revision === event.revision &&
      ctx.check(pending, "reserve") === true && ctx.now() < Math.min(event.expires, ctx.deadline));
    if (pending.state === "queued") {
      const review = pending.role === "reviewer";
      const action = review ? "review" : "develop";
      verified(pending.template === poll.step[pending.role] &&
        [latest, job, pending].every(target => ctx.check(target, action) === true) &&
        ctx.check(latest, "launch") === true && (!review || ctx.check(pending, "inspect") === true));
    }
  }
  ready();
  if (pending.state === "queued") {
    const agent = team(poll.step)?.[pending.role];
    if (agent) ready();
    let { limits } = ctx;
    if (agent) {
      const cap = (host, requested) => Number.isSafeInteger(host) ? Math.min(host, requested) : 0;
      const plan = Object.fromEntries(Object.entries(spec.resources).map(([key, value]) =>
        [key, cap(limits.plan[key], value)]));
      const template = { ...limits.template, [pending.role]: cap(limits.template[pending.role], agent.concurrency) };
      limits = { ...limits, plan, template };
    }
    const launch = slot => {
      const candidate = slot.role === "reviewer" ? packet(db, ctx, job) : undefined;
      const selected = team(poll.step)?.[slot.role];
      ready();
      verified(ctx.check(slot, "launch") === true);
      return ctx.launch(slot, candidate, selected, poll.step);
    };
    startJob(db, { ...ctx, limits, launch }, pending.id, pending.attempt);
  } else if (["running", "idle", "closing"].includes(pending.state) && ctx.observe(pending)?.ended)
    reconcileJob(db, ctx, pending);
}
