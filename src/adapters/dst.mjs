import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasOptions, matchesCwd, probeCli, tokenUsage } from "./index.mjs";

export const program = "dsh";

export function probe(options = {}) {
  return probeCli("dst", options, run =>
    hasOptions(run(["--profile", "headless", "--help"]),
      ["--json", "--permission-mode", "--approval-policy", "--session-id"]) &&
    hasOptions(run(["--help"]), ["--patch"]));
}

const disabled = ["tool-plugin-manager", "tool-skill", "tool-agent-team", "tool-subagent-control",
  "tool-subagent", "tool-subagent-fork", "tool-jobs", "tool-web", "mcp-resources"];

export function prepare({ permission, model, resume }, prompt, resources) {
  const mode = permission === "workspace-write" ? permission : "read-only";
  const patch = [
    { id: "approval", config: { policy: "never" } },
    { id: "permission", config: { defaultPreset: mode, presets: { [mode]: { sandbox: mode, approval: "never" } } } },
    ...disabled.map(id => ({ id, disabled: true })),
  ];
  if (mode === "read-only") {
    patch.push({ id: "tool-bash", disabled: true }, { id: "tool-pwsh", disabled: true });
    if (permission === "intent") patch.push({ id: "tool-fs", disabled: true }, { id: "tool-fs-search", disabled: true });
    else patch.push({ id: "tool-fs", config: { write: false, edit: false, applyPatch: false, readImage: false } });
  }
  if (model && model !== "default") patch.push({ id: "agent-default-model", config: { model } });
  const dir = resources.use(mkdtempDisposableSync(join(tmpdir(), "workflow-dsh-")));
  const file = join(dir.path, "patch.json");
  writeFileSync(file, JSON.stringify(patch), { flag: "wx", mode: 0o400 });
  const args = ["--profile", "headless", "--patch", file, "--permission-mode", mode,
    "--approval-policy", "never", "--json", ...(resume ? ["--session-id", resume] : []), "-"];
  return { args, input: prompt, env: { DSH_PERMISSION_MODE: mode } };
}

export function readEvent(row, turn, { permission, cwd }) {
  if (row.type === "session") {
    if (turn.session || !matchesCwd(cwd, row.cwd)) throw new Error("Invalid DSH session or cwd.");
    turn.session = row.sessionId;
    turn.calls = new Set();
    return;
  }
  if (!turn.session || (row.sessionId !== undefined && row.sessionId !== turn.session))
    throw new Error("Missing or conflicting DSH session.");
  if (row.type === "tool_call") {
    if (permission === "intent" || typeof row.tool !== "string" || !row.tool ||
        (permission !== "workspace-write" && !["read", "glob", "grep"].includes(row.tool)))
      throw new Error("Denied DSH tool.");
    if (row.callId !== undefined) {
      if (typeof row.callId !== "string" || !row.callId.trim() || turn.calls.has(row.callId))
        throw new Error("Invalid DSH tool call.");
      turn.calls.add(row.callId);
    }
  } else if (row.type === "tool_result") {
    // DSH can truncate the JSON projection of a read. The candidate is pinned separately.
    if (permission === "intent" || (row.callId !== undefined && !turn.calls.delete(row.callId)))
      throw new Error("Unmatched DSH tool result.");
  } else if (row.type === "status") {
    if (row.phase === "step_end" && row.usage) turn.usage = tokenUsage(row.usage, turn.usage, { separateCache: true });
    if (row.phase === "turn_end" && row.reason?.kind !== "completed") throw new Error("Failed DSH turn.");
  } else if (row.type === "final") {
    if (turn.calls.size) throw new Error("Missing DSH tool result.");
    if (row.sessionId !== turn.session || row.reason?.kind !== "completed") throw new Error("Invalid DSH final or session.");
    turn.answer = row.text;
    turn.usage = tokenUsage(row.usage, undefined, { separateCache: true }) ?? turn.usage;
    turn.complete = true;
  } else if (!["text", "thinking"].includes(row.type)) throw new Error("Invalid DSH event.");
}
