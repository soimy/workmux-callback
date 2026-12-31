import { isDeepStrictEqual as same } from "node:util";
import { agyOptions } from "./agy-interactive.mjs";
import { dstOptions } from "./dst-interactive.mjs";
import { parseEvent, program } from "./headless.mjs";
import { digest } from "./local-policy.mjs";
import { sensitive } from "./prompt.mjs";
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

function agentTemplate(agent) {
  keys(agent, ["harness", "model", "role", "permission", "prompt", "concurrency"]);
  const { harness, model, role, permission, prompt, concurrency } = agent;
  program(harness);
  requireConfig(typeof prompt === "string" && prompt.trim() && prompt.trim() === prompt &&
    prompt.isWellFormed() && prompt.length <= 1200 && !sensitive.test(prompt) &&
    Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 64 &&
    typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(model) && !sensitive.test(model));
  requireConfig(role === "reviewer" ? permission === "read-only" :
    role === "developer" && permission === (harness === "codex" ? "workspace-write" : "proposal"));
  if (harness !== "codex" && model !== "default") {
    const options = { agent: harness, model, interactive: true, "read-only": true, brief: prompt };
    (harness === "agy" ? agyOptions : dstOptions)(options);
  }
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

function ceilings(values, allowed, fields, min) {
  keys(values, fields);
  for (const field of fields) requireConfig(Number.isSafeInteger(values[field]) &&
    Number.isSafeInteger(allowed[field]) && values[field] >= min && values[field] <= allowed[field]);
}

export function compileWorkflow(text, grant, started, version = 1) {
  requireConfig(typeof text === "string" && Buffer.byteLength(text) <= 65536 &&
    Number.isSafeInteger(started) && started >= 0 && Number.isSafeInteger(version) && version > 0);
  const config = parseEvent(text);
  keys(config, ["agents", "workflow", "validators", "resources", "policy"]);
  const { agents, workflow, validators, resources, policy } = config;
  keys(workflow, ["name", "steps"]);
  const { name, steps } = workflow;
  requireConfig(name === grant.workflow.name && Array.isArray(steps) && steps.length === grant.workflow.steps.length &&
    same(agents, grant.agents) && same(validators, grant.validators));
  for (const [, agent] of entries(agents)) agentTemplate(agent);
  for (const [, v] of entries(validators)) {
    keys(v, ["tests", "artifacts", "e2e"]);
    paths(v.tests, true);
    paths(v.e2e, true);
    paths(v.artifacts, false, true);
  }
  ceilings(resources, grant.resources, ["developer", "reviewer", "windows", "trees"], 1);
  ceilings(policy, grant.policy, ["minutes", "repairs", "supplements", "calls"], 0);
  const normalized = steps.map((step, i) => {
    keys(step, ["id", "needs", "developer", "reviewer", "files", "validator"]);
    const { id, needs, developer, reviewer, files, validator } = step;
    const allowed = grant.workflow.steps[i];
    requireConfig(typeof id === "string" && Array.isArray(needs) && needs.every(n => typeof n === "string") &&
      id === allowed.id && allowed.needs.every(n => needs.includes(n)) && same(files, allowed.files) &&
      validator === allowed.validator && typeof validator === "string" && Object.hasOwn(validators, validator) &&
      [developer, reviewer].every(k => typeof k === "string" && Object.hasOwn(agents, k)) &&
      agents[developer].role === "developer" && agents[reviewer].role === "reviewer" &&
      (agents[developer].permission !== "workspace-write" || agents[allowed.developer].permission === "workspace-write"));
    const { tests, e2e, artifacts } = validators[validator];
    const writable = paths(files);
    requireConfig(artifacts.every(path => files.includes(path)) &&
      [...tests, ...e2e].every(file => !writable.has(file.toLowerCase())));
    return { id, needs, developer, reviewer, files, tests, artifacts, e2e, version,
      validators: ["turn-1", digest([files, tests, artifacts]), "review-1", digest(e2e)] };
  });
  const topology = steps.map(s => s.id + (s.needs.length ? ":" + s.needs.join("+") : "")).join(",");
  const parsed = parsePlan(name, { steps: topology, minutes: String(policy.minutes), parallel: "1" }, started);
  requireConfig(same(parsed.steps, steps.map(({ id, needs }) => ({ id, needs }))));
  return { name, version, started, deadline: parsed.deadline, ...policy, steps: normalized, agents, resources };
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
  // R7 native reviews cannot prove a pinned inspect. One-shot proposals use the engine default.
  if (reviewer.harness !== "codex" || (developer.permission === "proposal" &&
      (developer.model !== "default" || step.files.length !== 1 || step.tests.length !== 1)))
    throw new Error("Requested workflow lacks verifiable round or inspection receipts.");
  return { developer, reviewer };
}
