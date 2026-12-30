// Loaded only by the private dsh profile. No imports from the target checkout.
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

export const preset = "workmux-read-only";
export const provider = "deepseek-official";
export const hash = (text) => createHash("sha256").update(text).digest("hex");

export function sameRequest(task, config, tools) {
  return config?.provider === provider && config.model === task.model &&
    config.reasoningEffort === task.effort &&
    Array.isArray(tools) && tools.length === 1 && tools[0].name === "read";
}

export function sameInput(task, message) {
  return message?.role === "user" && message.source?.kind === "user" &&
    message.content?.length === 1 && message.content[0].type === "text" &&
    typeof message.content[0].text === "string" && hash(message.content[0].text) === task.promptHash;
}

export function readPath(args) {
  const name = args?.file_path;
  if (typeof name !== "string" || isAbsolute(name) || Object.keys(args).length !== 1 ||
      name.split(sep).some((part) => !part || part.startsWith(".")))
    throw new Error("Expected a relative non-hidden file.");
  return name;
}

// The stock DSH filesystem sandbox confines writes only.
function reader(root) {
  return {
    name: "read",
    description: "Read a UTF-8 file (up to 256 KiB) by relative workspace path.",
    parameters: {
      type: "object", additionalProperties: false, required: ["file_path"],
      properties: { file_path: { type: "string" } },
    },
    output: {
      schema: { type: "string" },
      render: (_, text) => [{ type: "text", text }],
    },
    async execute(args) {
      const path = resolve(root, readPath(args));
      if (!path.startsWith(root + sep) || realpathSync(path) !== path || !lstatSync(path).isFile())
        throw new Error("Expected a regular file inside the workspace.");
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024 ||
            realpathSync(path) !== path || lstatSync(path).ino !== stat.ino)
          throw new Error("Unsafe or oversized file.");
        const bytes = Buffer.alloc(stat.size);
        if (readSync(fd, bytes) !== bytes.length || bytes.includes(0))
          throw new Error("Unreadable text file.");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export const inject = ["tools", "sessions"];

export function apply(ctx, config) {
  if (config.scoped) {
    // The Agent inherits both preset registrations and the preset's filter.
    ctx.tools.restrict({ allow: ["read"] });
    return;
  }

  // TUI startup requires this service. A missing guard must leave it pending.
  let session;
  if (config.scoped !== false || process.env.DSH_TUI_PRESET !== preset ||
      process.env.DSH_TUI_BACKEND !== "dsh" || process.env.DSH_TUI_WORKSPACE_TARGET !== process.cwd() ||
      process.env.DSH_TUI_EXTRA_WORKSPACES || process.env.DSH_TUI_RESUME_SESSION ||
      process.env.DSH_TUI_SESSION_ROOT !== join(process.env.DSH_HOME, "sessions"))
    throw new Error("Unsafe dst launcher configuration.");
  const definition = reader(process.cwd());
  ctx.tools.register(definition);
  ctx.tools.guard((call) => {
    if (!session || call.agent?.session !== session || call.name !== "read" ||
        call.definition !== definition || call.parent || call.host !== undefined)
      return "Only the managed session's read tool is available.";
  });
  ctx.on("llm/stream", (request, next) => {
    const current = ctx.sessions.get(request.sessionId);
    if (!current || current.header.cwd !== process.cwd() || current.header.agentPreset !== preset ||
        (session && current !== session) || request.purpose !== undefined ||
        !sameRequest(config, request, request.tools))
      throw new Error("Unconfirmed dst route or capabilities.");
    const events = current.snapshotEvents();
    if (events.some((e) => ["workspace-root/change", "working-directory/change", "environment/change",
      "agent-preset/selected", "approval/asked", "approval/decided"].includes(e.type)))
      throw new Error("Changed dst capability or workspace.");
    for (const [type, key, expected] of [
      ["permission/preset", "preset", "read-only"],
      ["sandbox/mode", "mode", "read-only"],
      ["approval/policy", "policy", "never"],
    ]) {
      const values = events.filter((event) => event.type === type);
      if (values.length !== 1 || values[0].data[key] !== expected)
        throw new Error("Unconfirmed dst permissions.");
    }
    if (!session) {
      const users = events.filter((e) => e.type === "user/message" && e.data.source.kind === "user");
      const inbox = events.filter((e) => e.type === "agent/inbox/spliced");
      const delivered = request.messages.filter((m) => m.role === "user" && m.source?.kind === "user");
      if (users.length !== 1 || !sameInput(config, users[0].data) ||
          delivered.length !== 1 || !sameInput(config, delivered[0]) || inbox.length !== 2 ||
          inbox[0].data.inserted.length !== 1 || !sameInput(config, inbox[0].data.inserted[0]) ||
          inbox[1].data.removedCount !== 1 || inbox[1].data.inserted.length || inbox[1].data.outcome)
        throw new Error("Unconfirmed dst input.");
      writeFileSync(join(process.env.DSH_HOME, "request.json"), JSON.stringify({
        id: current.id, pid: process.pid, launcher: process.ppid, promptHash: config.promptHash,
      }), { mode: 0o600, flag: "wx" });
      session = current;
    }
    return next();
  });
  ctx.provide("workmuxDst", { ready: true });
}
