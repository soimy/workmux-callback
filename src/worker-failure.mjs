// The code determines the stage. Neither field is copied from engine output or exceptions.
const stages = new Map();
for (const [stage, codes] of Object.entries({
  receipt: [
    "receipt-missing", "receipt-mismatch", "record-unreadable", "record-incomplete",
    "missing-completion", "turn-changed", "runner-unconfirmed",
  ],
  report: ["invalid-json", "invalid-fields", "too-long", "sensitive-content", "reported-failure"],
  command: ["command-failed", "command-directory", "command-incomplete"],
  engine: ["engine-launch", "engine-exit", "engine-input", "engine-aborted"],
  init: [
    "invalid-init", "wrong-directory", "wrong-session", "unsafe-mode", "missing-init",
    "permission-required", "permission-timeout", "permission-interrupted",
  ],
  tool: ["tool-denied", "tool-failed", "tool-mismatch", "tool-incomplete"],
  protocol: [
    "event-invalid", "event-truncated", "event-error", "event-limit", "unexpected-event",
    "missing-start", "missing-final", "invalid-final",
  ],
  proposal: ["proposal-json", "proposal-fields"],
  replacement: [
    "replacement-not-unique", "replacement-invalid", "replacement-changed", "replacement-write",
  ],
  test: ["test-launch", "test-failed", "test-unconfirmed", "test-changed"],
  worker: ["inactive", "workspace-changed", "unconfirmed"],
})) {
  for (const code of codes) stages.set(code, stage);
}

export function failure(code) {
  if (!stages.has(code)) code = "unconfirmed";
  return { stage: stages.get(code), code };
}

// Project records again at every trust boundary, including worker status on old state.
export function safeFailure(value) {
  if (value === undefined) return;
  const result = failure(value?.code);
  return result.stage === value?.stage ? result : failure("unconfirmed");
}

export class WorkerFailure extends Error {
  constructor(code) {
    super("Worker turn unconfirmed. Inspect the original task locally. Do not retry automatically.");
    this.failure = failure(code);
  }
}

export function diagnose(error) {
  return error instanceof WorkerFailure ? safeFailure(error.failure) : failure("unconfirmed");
}
