import { spawn } from "node:child_process";
import { join } from "node:path";
import { once } from "node:events";
import { uuid } from "./runtime.mjs";
import { WorkerFailure } from "./worker-failure.mjs";

export function program(agent) {
  if (agent === "dst") return "dsh";
  if (agent === "agy" || agent === "codex") return agent;
  throw new Error("Expected codex, agy or dst.");
}

export function validSession(agent, id) {
  return (
    typeof id === "string" &&
    (agent === "dst"
      ? id.startsWith("session-") && uuid.test(id.slice(8))
      : agent === "agy" && uuid.test(id))
  );
}

// Both transports start a single read-only turn. Never fall back to the latest session.
export async function headless(
  agent,
  prompt,
  { resume, accepted, signal, cwd = process.cwd() } = {},
) {
  if (!["agy", "dst"].includes(agent) || (resume !== undefined && !validSession(agent, resume)))
    throw new Error("Invalid headless target.");
  const agy = agent === "agy";
  const args = agy
    ? [
        "--no-server",
        "--sandbox",
        "--mode",
        "plan",
        "--disable-slash-commands",
        "--settings",
        JSON.stringify({
          permissions: {
            deny: [
              "write_file(*)",
              "command(*)",
              "unsandboxed(*)",
              "read_url(*)",
              "execute_url(*)",
              "mcp(*)",
              ...(resume ? ["read_file(*)"] : []),
            ],
          },
        }),
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        ...(resume ? ["--conversation", resume] : []),
      ]
    : [
        "--profile",
        "headless",
        "--patch",
        join(import.meta.dirname, "dsh-read-only.json"),
        ...(resume ? ["--patch", join(import.meta.dirname, "dsh-advice.json")] : []),
        "--permission-mode",
        "read-only",
        "--approval-policy",
        "never",
        "--json",
        ...(resume ? ["--session-id", resume] : []),
        "-",
      ];
  const env = { ...process.env, DSH_PERMISSION_MODE: "read-only" };
  for (const key of Object.keys(env))
    if (/^(REX_|CODEX_|GIT_|WORKMUX_|GH_|GITHUB_)/.test(key)) delete env[key];
  let child;
  try {
    child = spawn(program(agent), args, {
      env,
      cwd,
      signal,
      killSignal: "SIGKILL",
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    throw new WorkerFailure("engine-launch");
  }
  const exited = once(child, "close").catch(() => [null]);
  let inputFailed = false;
  child.stdin.on("error", () => {
    inputFailed = true;
  });
  child.stdin.end(
    agy ? JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" : prompt,
  );
  let session,
    started = false,
    answer,
    buffer = "";
  const calls = new Set();
  function event(line) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new WorkerFailure("event-invalid");
    }
    if (!row || typeof row !== "object") throw new WorkerFailure("event-invalid");
    if (answer !== undefined) throw new WorkerFailure("unexpected-event");
    if (row.truncated) throw new WorkerFailure("event-truncated");
    if (row.type === "error") throw new WorkerFailure("event-error");
    if (!session) {
      const id = agy ? row.conversation_id : row.sessionId;
      if (agy ? row.event !== "init" : row.type !== "session")
        throw new WorkerFailure("invalid-init");
      if (!validSession(agent, id) || (resume && id !== resume))
        throw new WorkerFailure("wrong-session");
      if ((agy ? row.init?.cwd : row.cwd) !== cwd) throw new WorkerFailure("wrong-directory");
      if (agy && row.init.permission_mode !== "request-review") throw new WorkerFailure("unsafe-mode");
      session = id;
      return;
    }
    if (agy && row.event === "step_update") {
      const step = row.step_update;
      if (!step) throw new WorkerFailure("event-invalid");
      if (step.conversation_id !== session) throw new WorkerFailure("wrong-session");
      if (!["ACTIVE", "DONE"].includes(step.state)) throw new WorkerFailure("unexpected-event");
      if (step.subagent_info) throw new WorkerFailure("tool-denied");
      if (step.tool_info?.error) throw new WorkerFailure("tool-failed");
      if (step.step_type === "tool") {
        if (
          resume ||
          !started ||
          !Number.isSafeInteger(step.step_index) ||
          !["view_file", "list_dir", "grep_search", "find_by_name", "read_file"].includes(
            step.tool_name,
          )
        )
          throw new WorkerFailure("tool-denied");
        if (step.state === "ACTIVE") calls.add(step.step_index);
        else {
          if (step.tool_info?.name !== step.tool_name) throw new WorkerFailure("tool-mismatch");
          calls.delete(step.step_index);
        }
        return;
      }
      if (!["user_input", "agent_response", "checkpoint"].includes(step.step_type))
        throw new WorkerFailure("unexpected-event");
      if (step.step_type !== "user_input" || step.state !== "DONE") return;
    } else if (!agy && row.type === "status" && row.phase === "turn_start") {
      if (started) return; // DSH can run descendant settlement turns.
    } else if (started && (agy ? row.event === "result" : row.type === "final")) {
      if ((agy ? row.result?.conversation_id : row.sessionId) !== session)
        throw new WorkerFailure("wrong-session");
      if (agy ? row.result.status !== "SUCCESS" : row.reason?.kind !== "completed")
        throw new WorkerFailure("invalid-final");
      answer = agy ? row.result.response : row.text;
      if (typeof answer !== "string" || !answer.trim()) throw new WorkerFailure("invalid-final");
      return;
    } else if (
      !agy &&
      ["status", "text", "thinking", "tool_call", "tool_result"].includes(row.type)
    ) {
      if (row.type === "tool_call") {
        if (
          resume ||
          !started ||
          !["read", "glob", "grep"].includes(row.tool)
        )
          throw new WorkerFailure("tool-denied");
        if (typeof row.callId !== "string" || !row.callId || calls.has(row.callId))
          throw new WorkerFailure("tool-mismatch");
        calls.add(row.callId);
      }
      if (row.type === "tool_result") {
        if (row.status !== "completed" || row.error) throw new WorkerFailure("tool-failed");
        if (!calls.delete(row.callId)) throw new WorkerFailure("tool-mismatch");
      }
      if (row.phase === "turn_end" && row.reason?.kind !== "completed")
        throw new WorkerFailure("invalid-final");
      return;
    } else throw new WorkerFailure("unexpected-event");
    if (started) throw new WorkerFailure("unexpected-event");
    started = true;
    accepted?.(session);
  }
  try {
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) throw new WorkerFailure("event-limit");
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line.trim()) event(line);
    }
    if (buffer.trim()) event(buffer);
    const [exit] = await exited;
    if (signal?.aborted) throw new WorkerFailure("engine-aborted");
    if (!child.pid) throw new WorkerFailure("engine-launch");
    if (exit !== 0) throw new WorkerFailure("engine-exit");
    if (inputFailed) throw new WorkerFailure("engine-input");
    if (!session) throw new WorkerFailure("missing-init");
    if (!started) throw new WorkerFailure("missing-start");
    if (calls.size) throw new WorkerFailure("tool-incomplete");
    if (!answer) throw new WorkerFailure("missing-final");
    return answer.trim();
  } catch (error) {
    child.kill("SIGKILL");
    if (signal?.aborted) throw new WorkerFailure("engine-aborted");
    if (!child.pid) throw new WorkerFailure("engine-launch");
    throw error instanceof WorkerFailure ? error : new WorkerFailure("unconfirmed");
  }
}
