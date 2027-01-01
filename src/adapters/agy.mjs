import { closeSync, mkdtempDisposableSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasOptions, matchesCwd, probeCli, tokenUsage } from "./index.mjs";

export const program = "agy";

export function probe(options = {}) {
  return probeCli("agy", options, run => {
    // agy writes help to stderr even on success. execFileSync only returns stdout.
    using dir = mkdtempDisposableSync(join(tmpdir(), "agy-help-"));
    const path = join(dir.path, "stderr");
    const fd = openSync(path, "wx", 0o600);
    try {
      const help = [run(["--help"], fd), readFileSync(path, "utf8")].filter(Boolean).join("\n");
      return hasOptions(help, ["--sandbox", "--mode", "--input-format", "--output-format",
        "--conversation", "--model", "--settings"]);
    } finally {
      closeSync(fd);
    }
  });
}

export function prepare({ permission, model, effort, resume }, prompt) {
  const write = permission === "workspace-write";
  const deny = ["unsandboxed(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
  if (!write) deny.unshift("write_file(*)", "command(*)");
  if (permission === "intent") deny.push("read_file(*)");
  const toolPermission = write ? "always-proceed" : "request-review";
  const args = ["--no-server", "--sandbox", "--mode", write ? "auto" : "plan",
    "--disable-slash-commands", "--settings", JSON.stringify({ toolPermission, permissions: { deny } }),
    "--input-format", "stream-json", "--output-format", "stream-json"];
  if (model && model !== "default") args.push("--model", model);
  if (effort) args.push("--effort", effort);
  if (resume) args.push("--conversation", resume);
  return { args, input: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" };
}

const reads = ["view_file", "read_file", "list_dir", "grep_search", "find_by_name"];
const nestedFields = ["cwd", "step_type", "tool_name", "tool_info", "tool", "subagent_info", "status", "response"];

export function readEvent(row, turn, { permission, cwd, model }) {
  const nested = row[row.event];
  if (nested !== undefined) {
    if (typeof nested !== "object" || nested === null || Array.isArray(nested)) throw new Error("Invalid nested agy event.");
    if (nestedFields.some(key => Object.hasOwn(row, key))) throw new Error("Conflicting agy event fields.");
  }
  const event = nested ?? row;
  if (row.event === "init") {
    if (turn.session) throw new Error("Duplicate agy session.");
    turn.session = row.conversation_id ?? event.conversation_id;
    if (event.cwd !== undefined && !matchesCwd(cwd, event.cwd)) throw new Error("Wrong agy cwd.");
    const actual = event.model ?? row.model;
    if ((row.model !== undefined && row.model !== actual) || (model && model !== "default" && actual !== model) ||
        (actual !== undefined && (typeof actual !== "string" || !actual.trim())))
      throw new Error("Invalid agy model.");
    turn.model = actual ?? turn.model;
  } else if (row.event === "step_update") {
    const { step_type: type, tool_name: name, tool_info: info } = event;
    const tool = name ?? info?.name ?? event.tool;
    if (type === "tool" || type === "tool_call" || tool !== undefined || info !== undefined || event.subagent_info !== undefined) {
      if (permission === "intent" || event.subagent_info !== undefined || typeof tool !== "string" || !tool.trim() ||
          (info?.name !== undefined && info.name !== tool) || (event.tool !== undefined && event.tool !== tool) ||
          ["unsandboxed", "read_url", "execute_url"].includes(tool) || /^mcp(?:$|:|__)/i.test(tool) ||
          (permission !== "workspace-write" && !reads.includes(tool))) throw new Error("Denied agy tool.");
    }
    if (event.state === "DONE" && event.usage) turn.usage = tokenUsage(event.usage, turn.usage, { separateCache: true });
  } else if (row.event === "result") {
    if (event.status !== "SUCCESS" || (event.conversation_id ?? row.conversation_id) !== turn.session)
      throw new Error("Invalid agy result or session.");
    turn.answer = event.response;
    turn.usage = tokenUsage(event.usage ?? row.usage, undefined, { separateCache: true }) ?? turn.usage;
    turn.complete = true;
  } else throw new Error("Invalid agy event.");
  for (const id of [row.conversation_id, event.conversation_id])
    if (id !== undefined && id !== turn.session) throw new Error("Conflicting agy session.");
}
