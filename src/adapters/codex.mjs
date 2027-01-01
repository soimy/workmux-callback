import { uuid } from "../runtime.mjs";
import { hasOptions, probeCli, tokenUsage } from "./index.mjs";

export const program = "codex";
export const sessionPattern = uuid;

export function probe(options = {}) {
  return probeCli("codex", options, run =>
    hasOptions(run(["exec", "--help"]), ["--json", "--sandbox", "--model", "--cd", "--skip-git-repo-check",
      "--ignore-user-config", "--web-search", "resume"]));
}

export function prepare({ cwd, permission, model, effort, resume, skipGitRepoCheck }, prompt) {
  const sandbox = permission === "workspace-write" ? permission : "read-only";
  const args = ["exec", "--ignore-user-config", "--web-search", "disabled", "-s", sandbox, "-C", cwd,
    ...(resume ? ["resume", resume] : []), "--json"];
  if (permission === "read-only" && skipGitRepoCheck === true) args.push("--skip-git-repo-check");
  if (model && model !== "default") args.push("-m", model);
  if (effort) args.push("--effort", effort);
  return { args: [...args, "-"], input: prompt };
}

export function readEvent(row, turn, { permission }) {
  if (row.type === "thread.started") {
    if (turn.session) throw new Error("Duplicate Codex session.");
    turn.session = row.thread_id;
    return;
  }
  if (row.thread_id !== undefined && row.thread_id !== turn.session) throw new Error("Conflicting Codex session.");
  if (row.type === "turn.started") return;
  if (row.type === "turn.completed") {
    turn.usage = tokenUsage(row.usage);
    turn.complete = true;
    return;
  }
  if (!["item.started", "item.updated", "item.completed"].includes(row.type) || !row.item?.type)
    throw new Error("Invalid Codex event.");
  const { type, text } = row.item;
  if (type === "error") {
    if (row.item.severity === "warning") return;
    throw new Error("Codex error item.");
  }
  const exec = type === "command_execution" || (type === "tool_call" && row.item.tool === "exec");
  if (exec && ["read-only", "proposal"].includes(permission)) return;
  if (["mcp_tool_call", "web_search"].includes(type) ||
      (permission !== "workspace-write" && !["agent_message", "reasoning", "todo_list"].includes(type)))
    throw new Error("Denied Codex tool.");
  if (type === "agent_message" && row.type === "item.completed") turn.answer = text;
}
