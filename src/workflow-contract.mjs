import { isDeepStrictEqual } from "node:util";

const actions = {
  user: ["authorize", "revoke", "stop", "takeover", "transfer"],
  coordinator: ["submit", "revise", "show"],
  executor: ["reserve", "launch", "release", "retire", "commit", "push"],
  developer: ["develop"],
  reviewer: ["inspect", "review"],
  validator: ["validate"],
};

// Actor and current are resolved locally. Only the pin and the requested verb cross the boundary.
export function authorizeIntent({ role, id }, action, pin, current) {
  const { binding, policy, plan, generation, attempt, candidate, author, reviewer } = current;
  const identity = { user: "operator", executor: "local", validator: "local",
    coordinator: current.coordinator, developer: author, reviewer }[role];
  const text = value => typeof value === "string" && value.length > 0 && value.trim() === value;
  if (typeof role !== "string" || !Object.hasOwn(actions, role) || !actions[role].includes(action) || !text(id) || id !== identity ||
      ![binding, policy, plan, current.coordinator].every(text) || current.takenOver ||
      (candidate !== null && !text(candidate)) ||
      !Array.isArray(current.grants) || !current.grants.includes(action) ||
      !isDeepStrictEqual(pin, { binding, policy, plan, generation, attempt, candidate }) ||
      !Number.isSafeInteger(generation) || generation < 1 || !text(attempt) ||
      (["reviewer", "developer"].includes(role) && id === current.coordinator) ||
      (role === "reviewer" && (!text(author) || id === author)) ||
      (["inspect", "review", "commit", "push"].includes(action) && !text(candidate)))
    throw new Error("Workflow intent denied.");
}
