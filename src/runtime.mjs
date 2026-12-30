import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerFailure } from "./worker-failure.mjs";

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
export const entry = fileURLToPath(new URL("../bin/workmux-callback.mjs", import.meta.url));
export const cli = [process.execPath, entry].map(quote).join(" ");

export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const log = (text) => process.stderr.write(`${new Date().toISOString()} ${text}\n`);
export const state = join(
  process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
  "workmux/agents",
);
export const inbox = ".local/workmux-callback";
export function run(file, args) {
  return execFileSync(file, args, {
    encoding: "utf8",
    timeout: 8000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function queue(thread, message) {
  if (!uuid.test(thread)) return "failed";
  const result = spawnSync(
    "codex",
    ["queue", "--thread", thread, "--resume", "--message", message],
    {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error || result.status !== 0) return "failed";
  // Codex can accept the message and report a failed resume only on stderr.
  return /could not resume|failed to resume/i.test(result.stderr) ? "unconfirmed" : "queued";
}

export function useRepository(path) {
  if (path) process.chdir(path);
  const root = run("git", ["rev-parse", "--show-toplevel"]).trimEnd();
  process.chdir(root);
  if (worktrees()[0] !== root)
    throw new Error("Run in the primary checkout, not a linked worktree.");
  return root;
}

function worktrees() {
  return run("git", ["worktree", "list", "--porcelain", "-z"])
    .split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice(9));
}

export function resolveSession(target) {
  if (!target) throw new Error("Pass --session NAME or --session ID.");
  const { session_id } = JSON.parse(
    run("rex", ["--autostart=false", "session", "inspect", target, "--json"]),
  );
  if (!session_id?.startsWith("session:") || !uuid.test(session_id.slice(8))) {
    throw new Error("Rex did not return a stable session ID.");
  }
  return session_id;
}

export function scopedAgents(snapshot, blocks, repo, linked, readers = new Set(), include = []) {
  if (
    snapshot.context?.backend !== "rex" ||
    snapshot.scope?.repository !== repo ||
    snapshot.state_files_invalid_matching_context > 0
  ) {
    throw new Error("Invalid Workmux snapshot");
  }
  return snapshot.agents.filter(
    (a) =>
      (a.agent_kind === "codex" ||
        (include.includes("agy") && ["agy", "antigravity"].includes(a.agent_kind))) &&
      blocks.has(a.pane_id) &&
      a.project_path === repo &&
      /^block:[a-f0-9-]{36}$/.test(a.pane_id) &&
      /^[\w][\w.-]{0,119}$/.test(a.worktree) &&
      (a.workdir === repo
        ? a.agent_kind === "codex" && (readers.has(a.pane_id) || readers.has(a.window_name))
        : linked.has(a.workdir)),
  );
}

export function block(agent, method, args = {}) {
  return JSON.parse(
    run("rex", [
      "--autostart=false",
      "block",
      "call",
      "-s",
      agent.session,
      "-b",
      agent.pane_id,
      method,
      JSON.stringify(args),
    ]),
  );
}

export function agents(session, readers, include = []) {
  const ids = run("rex", [
    "--autostart=false",
    "block",
    "ls",
    "-s",
    session,
    "--quiet",
    "--short=false",
  ]);
  const snapshot = JSON.parse(run("workmux", ["status", "--json"]));
  const blocks = new Set(
    ids
      .trim()
      .split("\n")
      .filter((id) => id.startsWith("block:") && uuid.test(id.slice(6))),
  );
  const repo = process.cwd();
  const linked = new Set(worktrees().slice(1));
  const scoped = scopedAgents(snapshot, blocks, repo, linked, readers, include);
  const result = scoped.filter((agent) => {
    if (agent.agent_kind === "codex") return true;
    try {
      const fg = block({ ...agent, session }, "process").foreground;
      return (
        fg?.name === "agy" && fg.cwd === agent.workdir && Number.isSafeInteger(fg.pid) && fg.pid > 0
      );
    } catch {
      return false;
    }
  });
  // dst has no Workmux hook. Require a linked checkout and a matching Rex status owner.
  if (include.includes("dst")) {
    for (const pane_id of blocks) {
      if (scoped.some((a) => a.pane_id === pane_id)) continue;
      const target = { session, pane_id };
      try {
        const fg = block(target, "process").foreground;
        if (
          !fg ||
          !linked.has(fg.cwd) ||
          !Number.isSafeInteger(fg.pid) ||
          fg.pid < 1 ||
          !["node", "dsh", "dst", "dsh-tui"].includes(fg.name)
        )
          continue;
        const worktree = basename(fg.cwd);
        if (!/^[\w][\w.-]{0,119}$/.test(worktree)) continue;
        const record = block(target, "program_status").records.find(
          (r) => !r.id && r.app === "dsh-tui" && r.owner?.pid === fg.pid,
        );
        if (record && ["working", "blocked", "error", "idle", "done"].includes(record.state))
          result.push({
            ...target,
            agent_kind: "dst",
            workdir: fg.cwd,
            worktree,
            status: record.state,
            record,
          });
      } catch {
        // The pane disappeared or its program cannot be verified.
      }
    }
  }
  return result.map((a) => ({ ...a, session, instance: snapshot.context.instance }));
}

export function notify(name, body) {
  try {
    run("/usr/bin/osascript", [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      "--",
      `Workmux · ${name}`,
      body,
    ]);
    return true;
  } catch {
    log("macOS notification failed");
    return false;
  }
}

export function background(session, label, cwd, command, engine = "codex") {
  // Preserve CLI locations without persisting the caller's full environment in Rex.
  const search = process.env.PATH.split(":").filter(isAbsolute);
  const paths = new Set([dirname(process.execPath)]);
  for (const name of ["rex", "workmux", engine, "git"]) {
    const dir = search.find((p) => existsSync(join(p, name)));
    if (!dir && name === engine) throw new WorkerFailure("engine-launch");
    if (!dir) throw new Error("Missing executable: " + name);
    paths.add(dir);
  }
  const env = ["REX_SERVER", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "CODEX_HOME", "DSH_HOME"]
    .filter((key) => process.env[key])
    .flatMap((key) => ["--env", key]);
  return JSON.parse(
    run("rex", [
      "--autostart=false",
      "window",
      "new",
      "-s",
      session,
      label,
      "--focus=false",
      "--json",
      "-c",
      cwd,
      "--shell=none",
      "--env",
      "PATH=" +
        [...search.filter((dir) => paths.has(dir)), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(
          ":",
        ),
      ...env,
      "--",
      ...command,
    ]),
  );
}
