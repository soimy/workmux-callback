import { isDeepStrictEqual as same } from "node:util";
import { parseEvent, program, validSession } from "./headless.mjs";
import { digest } from "./local-policy.mjs";
import { sensitive } from "./prompt.mjs";
import { uuid } from "./runtime.mjs";
import { checkTitle } from "./worker-label.mjs";
import { parsePlan } from "./worker-plan.mjs";
import { local } from "./worker-state.mjs";

function requireConfig(ok) {
  if (!ok) throw new Error("Invalid or unauthorized workflow configuration.");
}

function keys(value, names) {
  requireConfig(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)));
}

function entries(table) {
  requireConfig(table && typeof table === "object" && !Array.isArray(table));
  const list = Object.entries(table);
  requireConfig(list.length > 0 && list.length <= 32);
  for (const [name] of list) {
    checkTitle(name);
    requireConfig(local.test(name) && !["constructor", "prototype"].includes(name));
  }
  return list;
}

export function boundedText(value, max = 1200) {
  return typeof value === "string" && value.trim().length > 0 && value.trim() === value &&
    value.isWellFormed() && value.length <= max && !sensitive.test(value);
}

// Backend parity: role and permission rules never depend on harness name.
// Model availability is checked against runtime capabilities in selectAgent().
function agentTemplate(agent) {
  keys(agent, ["harness", "model", "role", "permission", "prompt", "concurrency"]);
  const { harness, model, role, permission, prompt, concurrency } = agent;
  program(harness);
  requireConfig(boundedText(prompt, 1200) &&
    Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 64 &&
    typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(model) && !sensitive.test(model));
  requireConfig((role === "coordinator" && permission === "intent" && concurrency === 1) ||
    (role === "reviewer" && permission === "read-only") ||
    (role === "developer" && ["workspace-write", "proposal"].includes(permission)));
}

function paths(list, tests = false, optional = false) {
  requireConfig(Array.isArray(list) && (optional || list.length) && list.length <= 128);
  const seen = new Set();
  for (const file of list) {
    requireConfig(typeof file === "string" && file.length <= 200 && !sensitive.test(file) &&
      file.split("/").every(part => /^\w[\w.-]*$/.test(part)) &&
      (!tests || /^test\/(?:[\w-]+\/)*[\w.-]+\.test\.mjs$/.test(file)) && !seen.has(file.toLowerCase()));
    seen.add(file.toLowerCase());
  }
  return seen;
}

function pathRules(list) {
  requireConfig(Array.isArray(list) && list.length > 0 && list.length <= 128);
  const seen = new Set();
  for (const rule of list) {
    requireConfig(typeof rule === "string" && rule.length > 0 && rule.length <= 200 && !sensitive.test(rule));
    const trimmed = rule.endsWith("/") ? rule.slice(0, -1) : rule;
    requireConfig(trimmed.length > 0 && trimmed.split("/").every(part => /^\w[\w.-]*$/.test(part)) &&
      !seen.has(rule.toLowerCase()));
    seen.add(rule.toLowerCase());
  }
  return list;
}

function matchesRules(file, rules) {
  return rules.some(rule => (rule.endsWith("/") ? file.startsWith(rule) : file === rule));
}

function ceilings(values, allowed, fields, min) {
  keys(values, fields);
  for (const field of fields) requireConfig(Number.isSafeInteger(values[field]) &&
    Number.isSafeInteger(allowed[field]) && values[field] >= min && values[field] <= allowed[field]);
}

function validateAgentsAndValidators(agents, validators, coordinator) {
  for (const [, agent] of entries(agents)) {
    agentTemplate(agent);
    requireConfig(coordinator !== undefined || agent.role !== "coordinator");
  }
  requireConfig(coordinator === undefined || (typeof coordinator === "string" &&
    Object.hasOwn(agents, coordinator) && agents[coordinator].role === "coordinator"));
  for (const [, v] of entries(validators)) {
    keys(v, ["tests", "artifacts", "e2e"]);
    paths(v.tests, true);
    paths(v.e2e, true);
    paths(v.artifacts, false, true);
  }
}

export function isBoundaryGrant(grant) {
  return Boolean(grant?.workflow && grant.workflow.steps === undefined &&
    Array.isArray(grant.workflow.allowedFiles));
}

// Validate a private local grant file (either pinned-steps or boundary grant).
export function validateGrant(text, started = Date.now()) {
  requireConfig(typeof text === "string" && Buffer.byteLength(text) <= 65536);
  const grant = parseEvent(text);
  if (!isBoundaryGrant(grant)) {
    const spec = compileWorkflow(text, grant, started);
    return { config: grant, name: spec.name, coordinator: spec.coordinator, agents: spec.agents };
  }
  keys(grant, ["agents", "workflow", "validators", "resources", "policy"]);
  const { agents, workflow, validators, resources, policy } = grant;
  const { name, coordinator, allowedFiles, maxSteps } = workflow;
  const expected = ["name", "allowedFiles"];
  if (coordinator !== undefined) expected.push("coordinator");
  if (maxSteps !== undefined) expected.push("maxSteps");
  keys(workflow, expected);
  requireConfig(typeof name === "string" && local.test(name) &&
    (maxSteps === undefined || (Number.isSafeInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 32)));
  checkTitle(name);
  pathRules(allowedFiles);
  validateAgentsAndValidators(agents, validators, coordinator);
  ceilings(resources, resources, ["developer", "reviewer", "windows", "trees"], 1);
  ceilings(policy, policy, ["minutes", "repairs", "supplements", "calls"], 0);
  requireConfig(policy.minutes >= 1 && policy.minutes <= 1440);
  return { config: grant, name, coordinator, agents };
}

export function compileWorkflow(text, grant, started, version = 1) {
  requireConfig(typeof text === "string" && Buffer.byteLength(text) <= 65536 &&
    Number.isSafeInteger(started) && started >= 0 && Number.isSafeInteger(version) && version > 0);
  const config = parseEvent(text);
  keys(config, ["agents", "workflow", "validators", "resources", "policy"]);
  const { agents, workflow, validators, resources, policy } = config;
  const { name, steps, coordinator } = workflow;
  keys(workflow, coordinator === undefined ? ["name", "steps"] : ["name", "steps", "coordinator"]);
  const boundary = isBoundaryGrant(grant);
  const rules = boundary ? pathRules(grant.workflow.allowedFiles) : null;
  const maxSteps = boundary ? (grant.workflow.maxSteps ?? 32) : grant.workflow.steps.length;
  validateAgentsAndValidators(agents, validators, coordinator);
  requireConfig(name === grant.workflow.name && coordinator === grant.workflow.coordinator &&
    Array.isArray(steps) && steps.length > 0 &&
    (boundary ? steps.length <= maxSteps : steps.length === grant.workflow.steps.length) &&
    same(agents, grant.agents) && same(validators, grant.validators));
  ceilings(resources, grant.resources, ["developer", "reviewer", "windows", "trees"], 1);
  ceilings(policy, grant.policy, ["minutes", "repairs", "supplements", "calls"], 0);
  const normalized = steps.map((step, i) => {
    const stepKeys = ["id", "needs", "developer", "reviewer", "files", "validator"];
    if (Object.hasOwn(step ?? {}, "brief")) stepKeys.push("brief");
    keys(step, stepKeys);
    const { id, needs, developer, reviewer, files, validator, brief } = step;
    requireConfig(typeof id === "string" && Array.isArray(needs) && needs.every(n => typeof n === "string") &&
      typeof validator === "string" && Object.hasOwn(validators, validator) &&
      [developer, reviewer].every(k => typeof k === "string" && Object.hasOwn(agents, k)) &&
      agents[developer].role === "developer" && agents[reviewer].role === "reviewer" &&
      (brief === undefined || boundedText(brief, 1200)));
    const writable = paths(files);
    if (boundary) {
      requireConfig(files.every(file => matchesRules(file, rules)));
    } else {
      const allowed = grant.workflow.steps[i];
      requireConfig(id === allowed.id && allowed.needs.every(n => needs.includes(n)) &&
        same(files, allowed.files) && validator === allowed.validator &&
        brief === allowed.brief &&
        (agents[developer].permission !== "workspace-write" || agents[allowed.developer].permission === "workspace-write"));
    }
    const { tests, e2e, artifacts } = validators[validator];
    requireConfig(artifacts.every(path => files.includes(path)) &&
      [...tests, ...e2e].every(file => !writable.has(file.toLowerCase())));
    return { id, ...(brief !== undefined && { brief }), needs, developer, reviewer, files, validator,
      tests, artifacts, e2e, version,
      validators: ["turn-1", digest([files, tests, artifacts]), "review-1", digest(e2e)] };
  });
  const topology = steps.map(s => s.id + (s.needs.length ? ":" + s.needs.join("+") : "")).join(",");
  const parsed = parsePlan(name, { steps: topology, minutes: String(policy.minutes), parallel: "1" }, started);
  requireConfig(same(parsed.steps, steps.map(({ id, needs }) => ({ id, needs }))));
  return { name, version, started, deadline: parsed.deadline, ...policy, steps: normalized, agents, resources,
    ...(coordinator && { coordinator }) };
}

// Derive receipt contract purely from role and permission, never from backend name.
export function receiptFormat(agent) {
  const { role, permission } = agent;
  if (role === "coordinator" && permission === "intent") return "intent";
  if (role === "developer" && ["workspace-write", "proposal"].includes(permission)) return permission;
  if (role === "reviewer" && permission === "read-only") return "read-only";
  requireConfig(false);
}

// Session ID syntax per CLI: Codex uses bare UUIDs; agy/dst use "<harness>:<session>".
export function coordinatorSession(spec, thread) {
  requireConfig(typeof thread === "string");
  const agent = spec.coordinator && spec.agents[spec.coordinator];
  if (!spec.coordinator || agent.harness === "codex") {
    requireConfig(uuid.test(thread));
    return thread;
  }
  const { harness } = agent;
  const session = thread.slice(harness.length + 1);
  requireConfig(thread.startsWith(harness + ":") && validSession(harness, session));
  return session;
}

export function selectAgent(spec, name, capabilities) {
  const agent = spec.agents[name];
  if (!Object.hasOwn(spec.agents, name) || !Array.isArray(capabilities) || !capabilities.some(c =>
    ["harness", "model", "role", "permission"].every(k => agent[k] === c[k])))
    throw new Error("Requested workflow engine capability is unavailable.");
  return agent;
}

export function resolveTeam(spec, step, capabilities) {
  const developer = selectAgent(spec, step.developer, capabilities);
  const reviewer = selectAgent(spec, step.reviewer, capabilities);
  const coordinator = spec.coordinator && selectAgent(spec, spec.coordinator, capabilities);
  receiptFormat(developer);
  receiptFormat(reviewer);
  if (coordinator) receiptFormat(coordinator);
  return { developer, reviewer, ...(coordinator && { coordinator }) };
}
