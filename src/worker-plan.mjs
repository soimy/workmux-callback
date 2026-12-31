import { types } from "node:util";
import { checkTitle } from "./worker-label.mjs";
import { local } from "./worker-state.mjs";

const maxSteps = 32;

function checkName(name) {
  if (typeof name !== "string" || !local.test(name) ||
    name === "constructor" || name === "prototype")
    throw new Error("Invalid Worker plan or step name.");
  checkTitle(name);
}

function budget(value, max) {
  if (typeof value !== "string" || !/^[1-9]\d{0,3}$/.test(value) || Number(value) > max)
    throw new Error("Invalid Worker plan budget.");
  return Number(value);
}

export function parsePlan(name, options, now = Date.now()) {
  checkName(name);
  if (!options || typeof options !== "object" || types.isProxy(options) ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(options)))
    throw new Error("Invalid Worker plan options.");
  // Accept plain objects and parseArgs values without reading inherited fields or invoking getters.
  const option = (key) => Object.getOwnPropertyDescriptor(options, key)?.value;
  const input = option("steps");
  const minutes = budget(option("minutes"), 1440);
  const parallel = budget(option("parallel"), 8);
  if (!Number.isSafeInteger(now)) throw new Error("Invalid Worker plan clock.");
  const deadline = now + minutes * 60_000;
  if (!Number.isSafeInteger(deadline)) throw new Error("Invalid Worker plan deadline.");
  if (typeof input !== "string") throw new Error("Expected Worker plan steps.");

  const entries = input.split(",", maxSteps + 1);
  if (entries.length > maxSteps) throw new Error("Too many Worker plan steps.");
  const seen = new Set();
  const steps = entries.map((entry) => {
    const [id, dependencies, extra] = entry.split(":", 3);
    checkName(id);
    if (seen.has(id) || extra !== undefined) throw new Error("Invalid Worker plan step.");
    const needs = dependencies === undefined ? [] : dependencies.split("+", maxSteps);
    if (new Set(needs).size !== needs.length || needs.some((need) => !seen.has(need)))
      throw new Error("Expected distinct earlier Worker plan steps as dependencies.");
    seen.add(id);
    return { id, needs };
  });
  const plan = { name, steps, deadline, parallel };
  const audit = option("audit");
  if (audit !== undefined) {
    if (typeof audit !== "string") throw new Error("Invalid Worker audit chain.");
    const original = new Set(seen);
    plan.audits = audit.split(",", maxSteps + 1).map(item => {
      const ids = item.split("+", 5);
      if (![2, 4].includes(ids.length) || !original.delete(ids[0]))
        throw new Error("Expected a development step and an independent reviewer, optionally a repair and recheck.");
      for (const id of ids.slice(1)) {
        checkName(id);
        if (seen.has(id) || seen.size >= maxSteps) throw new Error("Invalid or reused audit step.");
        seen.add(id);
      }
      return ids;
    });
  }
  return plan;
}

export function canStart(plan, id, states, now = Date.now()) {
  if (!types.isMap(states) || states.has(id)) return false;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(plan?.deadline) || now >= plan.deadline)
    return false;
  const step = plan.steps.find((candidate) => candidate.id === id);
  if (!step || !step.needs.every((need) => states.get(need) === "completed")) return false;
  let busy = 0;
  for (const state of states.values()) {
    if (state !== "completed") busy++;
  }
  return busy < plan.parallel;
}
