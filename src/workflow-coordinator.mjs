import { headless, parseEvent } from "./headless.mjs";
import { digest, loadPolicy } from "./local-policy.mjs";
import { atomic } from "./private-db.mjs";
import { checkInbox, requireCoordinator } from "./tickets.mjs";
import { bindingID, local } from "./worker-state.mjs";
import { uuid } from "./runtime.mjs";
import { authorizeIntent } from "./workflow-contract.mjs";
import { boundedText, compileWorkflow, coordinatorSession, isBoundaryGrant, resolveTeam, selectAgent, validateGrant } from "./workflow-config.mjs";
import { checkNewPlan, createFlow, reviseFlow, workflowState } from "./workflow-events.mjs";
import { requiredUsage } from "./workflow-runner.mjs";
import { buildRolePrompt } from "./workflow-skill.mjs";
import { workflowStore } from "./workflow-store.mjs";
import { cleanCallbacks, usageCovered } from "./workflow-usage.mjs";

function confirm(ok) {
  if (!ok) throw new Error("Workflow coordinator unconfirmed. Reconcile before continuing.");
}

// CLI coordinator() currently authenticates Codex via CODEX_THREAD_ID (M3 expands CLI to all three backends).
// coordinateWorkflow() authenticates agy/dst via namespaced local bindings.
function coordinatorAccess(plan, action, thread) {
  confirm(typeof plan === "string" && local.test(plan) && ["show", "submit", "revise"].includes(action));
  const kind = ".workflow-" + plan;
  const grant = loadPolicy(kind);
  confirm(thread && grant?.thread === requireCoordinator(thread) &&
    grant.binding === bindingID() && uuid.test(grant.id));
  const check = (flow, verb) => {
    checkInbox();
    coordinatorSession(flow.spec, thread);
    confirm([action, "show", "record"].includes(verb) && grant.binding === bindingID() &&
      grant.thread === requireCoordinator(thread) && digest(loadPolicy(kind)) === digest(grant));
    const pin = { plan, binding: grant.binding, policy: grant.id, generation: flow.spec.version,
      attempt: grant.id, candidate: null };
    authorizeIntent({ role: "coordinator", id: thread }, verb === "record" ? action : verb, pin,
      { ...pin, coordinator: grant.thread, grants: grant.grants });
    return true;
  };
  return { ctx: { plan, binding: grant.binding, policy: grant.id, now: Date.now, check }, config: grant.config };
}

export function coordinator(plan, action) {
  const thread = process.env.CODEX_THREAD_ID;
  confirm(uuid.test(thread));
  return coordinatorAccess(plan, action, thread);
}

function promptFor(agent, config, spec, flow, goal) {
  const boundary = isBoundaryGrant(config);
  const choices = Object.entries(config.agents).filter(([, a]) => a.role !== "coordinator")
    .map(([name, { role, harness, model, permission }]) => ({ name, role, harness, model, permission }));
  const steps = spec?.steps.map(({ id, brief, developer, reviewer, needs, files, validator }) => (
    boundary
      ? { id, ...(brief !== undefined && { brief }), developer, reviewer, needs, files, validator }
      : { id, developer, reviewer, needs }
  ));
  const status = flow && spec && Object.fromEntries(spec.steps.map(({ id }) => [id, flow.tasks[id].status]));
  const instruction = boundary
    ? "仅返回含 steps 的 JSON。可在授权文件范围内拆解或修订未开始步骤，每步含 id、brief、needs、files、developer、reviewer、validator。禁止调用工具。"
    : "仅返回含 steps 的 JSON。按原顺序保留全部步骤和字段。只能为未开始步骤增加前置依赖、选同职责模板。禁止调用工具。";
  const payload = boundary
    ? { plan: config.workflow.name, version: flow?.spec.version ?? 0, ...(goal && { goal }),
        allowedFiles: config.workflow.allowedFiles, validators: Object.keys(config.validators),
        ...(status && { status }), choices, ...(steps && { steps }) }
    : { plan: spec.name, version: flow?.spec.version ?? 0, status, choices, steps };
  return buildRolePrompt({
    role: "coordinator",
    templatePrompt: agent.prompt,
    body: [instruction, JSON.stringify(payload)],
  }).prompt;
}

function proposal(config, answer) {
  const intent = parseEvent(answer);
  if (isBoundaryGrant(config)) {
    confirm(Object.keys(intent).length === 1 && Array.isArray(intent.steps) && intent.steps.length > 0);
    const { name, coordinator: lead } = config.workflow;
    return JSON.stringify({ ...config, workflow: { name, ...(lead && { coordinator: lead }), steps: intent.steps } });
  }
  const steps = config.workflow.steps;
  confirm(Object.keys(intent).length === 1 && Array.isArray(intent.steps) && intent.steps.length === steps.length);
  const next = intent.steps.map((step, i) => {
    confirm(step?.id === steps[i].id && Object.keys(step).length === 4 &&
      ["developer", "reviewer", "needs"].every(k => Object.hasOwn(step, k)));
    return { ...steps[i], ...step };
  });
  return JSON.stringify({ ...config, workflow: { ...config.workflow, steps: next } });
}

// Called by the isolated host for a separately authorized initial turn or an already reserved wake.
// The model never supplies a session, grant, action, executable, version, path or budget.
export async function coordinateWorkflow(host, wake) {
  const { plan, policy, binding } = host;
  const initial = wake === undefined;
  const action = initial ? "submit" : "revise";
  confirm(host.isolated === true && local.test(plan) && (initial || /^[a-f0-9]{64}$/.test(wake)));
  checkInbox();
  const thread = requireCoordinator();
  const { ctx, config } = coordinatorAccess(plan, action, thread);
  confirm(ctx.binding === binding && ctx.policy === policy && config.workflow.coordinator);
  const boundary = isBoundaryGrant(config);
  confirm(host.goal === undefined || boundedText(host.goal, 1200));
  const db = workflowStore();
  try {
    const flow = initial ? undefined : workflowState(db, ctx);
    const started = flow?.spec.started ?? Date.now();
    if (boundary) validateGrant(JSON.stringify(config), started);
    const spec = flow?.spec ?? (boundary
      ? { name: config.workflow.name, version: 1, started, deadline: started + config.policy.minutes * 60000,
          ...config.policy, agents: config.agents, resources: config.resources,
          coordinator: config.workflow.coordinator, steps: [] }
      : compileWorkflow(JSON.stringify(config), config, started));
    const agent = selectAgent(spec, spec.coordinator, host.capabilities());
    const resume = coordinatorSession(spec, thread);
    confirm(spec.name === plan && ["agy", "dst"].includes(agent.harness));
    const id = wake ?? policy;
    const owner = digest(thread);
    const original = () => db.prepare("SELECT intent FROM effects WHERE scope=? AND id=? AND confirmed IS NOT NULL")
      .get(flow.scope, id)?.intent;
    const receipt = !initial && original();
    const intent = receipt && JSON.parse(receipt);
    confirm(initial || (intent?.action === "replan" && intent.id === id && Number.isSafeInteger(intent.expires)));
    const expires = Math.min(spec.deadline, Date.now() + 120000, initial ? Infinity : intent.expires);
    const request = { plan, policy, binding, thread, id, action };
    const active = () => {
      confirm(host.check(request, "coordinate") === true);
      ctx.check({ spec }, action);
      if (initial) checkNewPlan(db, spec);
      else {
        const current = workflowState(db, ctx);
        const task = current.tasks[intent.task];
        confirm(current.status === "active" && current.spec.version === spec.version && original() === receipt &&
          task?.status === "escalate" && task.revision === intent.revision &&
          !Object.values(current.tasks).some(other => other.pending));
      }
      confirm(Date.now() < expires);
    };
    const used = before => {
      const usage = host.usage();
      const required = initial ? { workers: [], wakes: [] } : requiredUsage(db, ctx, before ? id : undefined);
      confirm(usageCovered(usage, required) && cleanCallbacks(usage));
      return usage.coordinator.calls;
    };
    const prompt = promptFor(agent, config, flow?.spec ?? (boundary ? undefined : spec), flow, host.goal);
    const before = atomic(db, () => {
      active();
      const calls = used(true);
      confirm(calls < spec.calls && (initial || calls + 1 === flow.callsFloor));
      db.prepare("INSERT INTO flow_coordinates(id,owner) VALUES(?,?)").run(id, owner);
      return calls;
    });
    const transcript = {};
    try {
      selectAgent(spec, spec.coordinator, host.capabilities());
      confirm(used(true) === before);
      active();
    } catch (error) {
      // No command has been issued yet. Once launched, only reconciliation may free this slot.
      db.prepare("DELETE FROM flow_coordinates WHERE id=? AND owner=? AND proof IS NULL").run(id, owner);
      throw error;
    }
    const answer = await headless(agent.harness, prompt, { resume, model: agent.model, transcript,
      signal: AbortSignal.timeout(Math.max(1, expires - Date.now())), accepted: active });
    active();
    const calls = used(false);
    confirm(calls > before && calls <= spec.calls);
    const text = proposal(config, answer);
    const version = (flow?.spec.version ?? 0) + 1;
    const next = compileWorkflow(text, config, spec.started, version);
    const capabilities = host.capabilities();
    for (const step of next.steps) resolveTeam(next, step, capabilities);
    active();
    ctx.coordination = { id, owner, proof: digest([request, prompt, transcript, text]), verify() {
      active();
      const final = used(false);
      active();
      confirm(final >= calls);
      return final;
    } };
    if (initial) createFlow(db, ctx, next);
    else reviseFlow(db, ctx, text, config, spec.version);
    return { plan, version };
  } finally {
    db.close();
  }
}
