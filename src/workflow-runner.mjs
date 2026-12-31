import { isDeepStrictEqual as same } from "node:util";
import { run, uuid } from "./runtime.mjs";
import { digest, loadPolicy } from "./local-policy.mjs";
import { requireCoordinator } from "./tickets.mjs";
import { bindingID, read, workerDecision } from "./worker-state.mjs";
import { activeReceipt } from "./worker-receipt.mjs";
import { planBlocked } from "./worker-cleanup.mjs";
import { dependenciesCurrent, processEvent, reconcileEffect, repoOf, workflowState } from "./workflow-events.mjs";
import { acceptJob, enqueue, reconcileJob, repoOperations, resource, returnJob, startJob,
  workflowSnapshot } from "./workflow-resources.mjs";
import { checkTemplate, reviewPacket, runCheck, validateGoal } from "./workflow-validation.mjs";
import { coordinatorSession, resolveTeam, selectAgent } from "./workflow-config.mjs";
import { cleanCallbacks, usageCovered } from "./workflow-usage.mjs";

function verified(ok) {
  if (!ok) throw new Error("Workflow executor requires local reconciliation.");
}

const auditId = job => "audit-" + digest([job.id, job.attempt]).slice(0, 18);

function localGrant(plan, owner, policy, binding) {
  const grant = loadPolicy(".workflow-" + plan);
  if (grant?.thread === requireCoordinator(owner) && grant.id === policy &&
    grant.binding === binding && bindingID() === binding && grant.grants.includes("show")) return grant.config;
}

function available(task) {
  return !workerDecision(task) && !planBlocked(task);
}

const inRepo = repoOperations(import.meta, requireCoordinator, localGrant, read, available);

function executionContext(host, spec) {
  const ctx = { ...host, agents: spec.agents, version: spec.version };
  if (!spec.coordinator) return ctx;
  const owner = inRepo(repoOf(ctx), requireCoordinator);
  coordinatorSession(spec, owner);
  verified(!host.owner || host.owner === owner);
  ctx.owner = owner;
  ctx.check = (target, action) => {
    if (host.check(target, action) !== true) return false;
    const config = inRepo(repoOf(ctx), localGrant, host.plan, owner, host.policy, host.binding);
    return config?.workflow.coordinator === spec.coordinator && same(config.agents, spec.agents);
  };
  return ctx;
}

// The active handle changes on repair. Exclude every opposite-role session, even across generations.
function excludedViewers(db, job) {
  const source = job.source ?? job.id;
  return db.prepare(`SELECT c.receipt FROM rounds r
    JOIN allocations a ON a.repo=r.repo AND a.id=r.id
    LEFT JOIN flow_checks c ON c.attempt=r.attempt AND c.kind='viewer'
    WHERE r.repo=? AND (r.id=? OR json_extract(a.data,'$.source')=?)
    AND json_extract(a.data,'$.role')<>?`).all(job.repo, source, source, job.role).map(row => {
      const viewer = JSON.parse(row.receipt);
      verified(/^[a-f0-9]{64}$/.test(viewer));
      return viewer;
    });
}

function original(db, ctx, job) {
  const raw = ctx.round(job);
  const { accepted } = raw.progress;
  const { handle } = job;
  verified(accepted.id && handle.viewer === accepted.id &&
    !excludedViewers(db, job).includes(digest(accepted.id.toLowerCase())) &&
    (raw.task.receipt !== "adapter-v1" && raw.task.agent === "codex" ? uuid.test(accepted.turn) && handle.turn === accepted.turn :
      accepted.turn === undefined && handle.turn === undefined &&
      Number.isSafeInteger(accepted.pid) && handle.pid === accepted.pid) &&
    (job.role !== "reviewer" || (handle.inspection && handle.inspection === raw.task.inspection &&
      ctx.check(job, "inspect") === true)));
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

// Repairs replace the active handle. Include the original developer and every rejected review.
export function requiredUsage(db, ctx, pending) {
  const { repo, scope, policy, binding, spec, callsFloor = 0 } = workflowState(db, ctx);
  const workers = db.prepare(`SELECT c.receipt FROM rounds r
    JOIN allocations a ON a.repo=r.repo AND a.id=r.id
    LEFT JOIN flow_checks c ON c.attempt=r.attempt AND c.kind='turn'
    WHERE r.repo=? AND json_extract(a.data,'$.plan')=? AND json_extract(a.data,'$.policy')=?
    AND json_extract(a.data,'$.binding')=?`).all(repo, spec.name, policy, binding).map(r => JSON.parse(r.receipt));
  const running = db.prepare("SELECT data FROM allocations WHERE repo=? AND json_extract(data,'$.state')='running'")
    .all(repo).map(r => JSON.parse(r.data))
    .filter(j => j.plan === spec.name && j.policy === policy && j.binding === binding)
    .map(({ handle }) => digest([handle.viewer, handle.turn ?? handle.pid]));
  const wakes = db.prepare("SELECT id FROM effects WHERE scope=? AND json_extract(intent,'$.action')='replan'")
    .all(scope).filter(r => r.id !== pending).map(r => digest(r.id));
  return { workers, running, wakes, floor: callsFloor - Number(!!pending) };
}

function inspect(db, ctx, step, job, pendingWake) {
  const data = readChecks(db, job);
  const peer = resource(db, auditId(job), repoOf(ctx));
  verified(peer || (!data.full && !data.commit && !data.remote && job.state !== "accepted"));
  const author = original(db, ctx, job);
  const review = peer?.state === "closed" && original(db, ctx, peer);
  if (data.remote) verified(ctx.remote(job) === data.remote);
  const intervention = ctx.intervention?.(job);
  const usage = data.e2e && ctx.usage();
  const required = data.e2e && requiredUsage(db, ctx, pendingWake);
  return validateGoal(ctx, step, { ...data, job, author, review, usage, required, intervention });
}

function packet(db, ctx, job, step) {
  const author = original(db, ctx, job);
  checkTemplate(ctx, step, "developer", author.task);
  const result = reviewPacket(job, author);
  verified(result.files.every(file => step.files.includes(file.path)));
  return result;
}

// A review may only see the packet pinned by its authorized launch in the private ledger.
export function inspectWorkflow(db, id, repo = repoOf()) {
  const peer = resource(db, id, repo);
  const caller = process.env.CODEX_THREAD_ID;
  verified(peer?.role === "reviewer" && peer.state === "running" && peer.source &&
    uuid.test(caller) && peer.handle.viewer === caller && uuid.test(peer.handle.turn));
  const job = resource(db, peer.source, repo);
  // Separate records keep the legacy listener and Worker commands out of R8 rounds.
  const round = slot => inRepo(repo, read, slot.attempt + ".workflow-round");
  const { task: t, progress: p } = round(peer);
  const { task: author, progress } = round(job);
  const ctx = { ...peer, check: () => !!inRepo(repo, localGrant, peer.plan, t.thread, peer.policy, peer.binding),
    round: () => ({ task: author, progress, proof: job.proof }) };
  function active() {
    const flow = workflowState(db, ctx);
    const step = flow.spec.steps.find(s => s.id === job.id);
    verified(flow.spec.agents && step && job.role === "developer" && job.repo === repoOf(ctx) &&
      peer.repo === job.repo && peer.base === job.base && t.workspace.sha === job.base &&
      author.sandbox === "workspace-write" && same(author.workspace, job.workspace) &&
      ["id", "worker", "attempt", "pane", "window"].every(k => author[k] && t[k] && author[k] !== t[k]));
    const owner = coordinatorSession(flow.spec, t.thread);
    verified(!excludedViewers(db, peer).includes(digest(caller.toLowerCase())));
    checkTemplate(flow.spec, step, "developer", author);
    checkTemplate(flow.spec, step, "reviewer", t);
    verified(flow.status === "active" && flow.tasks[job.id].status === "waiting-result" &&
      job.state === "closed" && auditId(job) === id && job.plan === peer.plan && job.policy === peer.policy &&
      job.binding === peer.binding && step.reviewer === peer.template && step.developer === job.template &&
      caller.toLowerCase() !== owner.toLowerCase() && caller.toLowerCase() !== progress.accepted.id.toLowerCase() &&
      t.thread === author.thread &&
      t.workflow === 1 && t.agent === "codex" && t.sandbox === "read-only" && t.workspace.path === repoOf(ctx) &&
      t.binding === peer.binding && t.policy === peer.policy && t.plan === peer.plan &&
      t.attempt === peer.attempt && t.generation === peer.generation && t.worker === peer.worker &&
      ["id", "promptHash", "window", "pane", "inspection"].every(k => t[k] && peer.handle[k] === t[k]) &&
      p.state === "running" && p.attempt === peer.attempt && p.accepted.id === caller &&
      p.accepted.turn === peer.handle.turn && activeReceipt(t, p.accepted) &&
      [[t, p], [author, progress]].every(([task, record]) => same(round(task), { task, progress: record }) &&
        inRepo(repo, available, task)) &&
      same(resource(db, id, repo), peer) && same(resource(db, job.id, repo), job) &&
      same(workflowState(db, ctx), flow) && Date.now() < flow.spec.deadline);
  }
  active();
  const spec = workflowState(db, ctx).spec;
  const result = packet(db, { ...ctx, agents: spec.agents }, job, spec.steps.find(s => s.id === job.id));
  verified(same(t.pin, result.pin) && digest(result) === t.inspection);
  const view = workflowSnapshot(job);
  verified(view.hash === job.candidate);
  active();
  view.unchanged();
  return result;
}

// Recover only an already applied, reviewed commit. No Git write is retried.
export function recoverDelivery(db, ctx, id) {
  ctx = executionContext(ctx, workflowState(db, ctx).spec);
  reconcileEffect(db, ctx, id, intent => {
    const { action, attempt, task } = intent;
    const job = resource(db, task, repoOf(ctx));
    const { spec } = workflowState(db, ctx);
    const step = spec.steps.find(s => s.id === task);
    verified(["commit", "push"].includes(action) && job.attempt === attempt &&
      job.generation === intent.generation && job.candidate === intent.candidate &&
      ctx.check(job, "reconcile") === true && ctx.check(job, action) === true);
    const sha = run("git", ["-C", job.workspace.path, "rev-parse", "HEAD"]).trim();
    const view = workflowSnapshot(job, sha);
    verified(view.hash === job.candidate);
    const author = original(db, ctx, job);
    const review = original(db, ctx, resource(db, auditId(job), repoOf(ctx)));
    const data = readChecks(db, job);
    const check = validateGoal(ctx, step, { ...data, job, author, review, commit: sha, remote: null });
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
  ctx = executionContext(ctx, spec);
  verified(ctx.deadline === spec.deadline && ctx.repairs === spec.repairs && ctx.calls === spec.calls);
  const team = step => spec.agents && resolveTeam(spec, step, ctx.capabilities());
  let poll;
  function evaluate(step, task) {
    const job = resource(db, step.id, repoOf(ctx));
    const blocked = { level: 0, outcome: "blocked", action: null, candidate: job?.candidate ?? null,
      generation: job?.generation ?? 1, attempt: job?.attempt ?? task.revision, proof: digest(["missing", step.id]) };
    if (!job) {
      if (task.started) return { ...blocked, reason: "record" };
      team(step);
      return { ...blocked, outcome: "pass", action: "develop", proof: digest([step.id, task.revision]) };
    }
    verified(job.plan === ctx.plan && job.binding === ctx.binding && job.policy === ctx.policy);
    const peer = resource(db, auditId(job), repoOf(ctx));
    const pending = [job, peer].find(j => j && !["closed", "accepted", "removed"].includes(j.state));
    if (pending) {
      poll = { step, pending, job };
      return;
    }
    let result;
    try {
      result = inspect(db, ctx, step, job);
    } catch {
      // Readback failure must invalidate an earlier pass, even after completion.
      return { ...blocked, reason: "readback" };
    }
    if (job.state === "removed" && result.action && result.action !== "supplement")
      return { ...blocked, reason: "readback" };
    if (result.outcome === "pass" && !result.action && job.state === "closed") result.action = "accept";
    if (result.action && ctx.check(job, result.action) !== true)
      return { ...result, outcome: "blocked", action: null, reason: "permission" };
    return result;
  }
  function execute(intent) {
    const step = spec.steps.find(s => s.id === intent.task);
    const job = resource(db, step.id, repoOf(ctx));
    const { action } = intent;
    let sha;
    function authorize() {
      // Only this newly reserved wake has no response yet. Recheck the budget after the parents.
      const pending = action === "replan" ? intent.id : undefined;
      verified(dependenciesCurrent(workflowState(db, ctx), step, parent => checkDelivery(parent, pending)));
      const calls = pending && callsUsed(pending);
      const current = workflowState(db, ctx);
      if (pending) verified(calls < spec.calls && calls + 1 === current.callsFloor);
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
      enqueue(db, ctx, { id: dev ? step.id : auditId(job), role, template: step[role], worker: step[role],
        source: dev ? undefined : step.id });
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
        const view = workflowSnapshot(job, commit);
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
        verified(sha && workflowSnapshot(job, sha).hash === job.candidate);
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
      else if (action === "replan") {
        const coordinator = spec.coordinator && selectAgent(spec, spec.coordinator, ctx.capabilities());
        if (coordinator) authorize();
        verified(ctx.wake(intent, coordinator) === true);
      } else throw new Error("Unsupported workflow action.");
    }
    return { id: intent.id, confirmed: true, sha };
  }
  function checkDelivery(step, pendingWake) {
    const job = resource(db, step.id, repoOf(ctx));
    const result = inspect(db, ctx, step, job, pendingWake);
    return ["accepted", "removed"].includes(job.state) && result.outcome === "pass" && result.level === 3 && !result.action;
  }
  const recheck = step => checkDelivery(step);
  const callsUsed = pending => {
    const usage = ctx.usage();
    if (usageCovered(usage, requiredUsage(db, ctx, pending)) && cleanCallbacks(usage))
      return usage.coordinator.calls;
  };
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
      const candidate = slot.role === "reviewer" ? packet(db, ctx, job, poll.step) : undefined;
      const selected = team(poll.step)?.[slot.role];
      ready();
      verified(ctx.check(slot, "launch") === true && (!candidate || ctx.check(slot, "inspect") === true));
      const handle = ctx.launch({ ...slot, excludedViewers: excludedViewers(db, slot) }, candidate, selected, poll.step);
      return candidate ? { ...handle, inspection: digest(candidate) } : handle;
    };
    startJob(db, { ...ctx, limits, launch }, pending.id, pending.attempt);
  } else if (["running", "idle", "closing"].includes(pending.state) && ctx.observe(pending)?.ended)
    reconcileJob(db, ctx, pending);
}
