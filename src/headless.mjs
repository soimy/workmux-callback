import { spawn } from "node:child_process";
import { join } from "node:path";
import { once } from "node:events";
import { uuid } from "./runtime.mjs";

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
  const child = spawn(program(agent), args, {
    env,
    cwd,
    signal,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "ignore"],
  });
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
  function event(row) {
    if (answer !== undefined || row.truncated || row.type === "error") throw new Error();
    if (!session) {
      const id = agy ? row.conversation_id : row.sessionId;
      if (
        !validSession(agent, id) ||
        (resume && id !== resume) ||
        (agy
          ? row.event !== "init" ||
            row.init?.cwd !== cwd ||
            row.init.permission_mode !== "request-review"
          : row.type !== "session" || row.cwd !== cwd)
      )
        throw new Error();
      session = id;
      return;
    }
    if (agy && row.event === "step_update") {
      const step = row.step_update;
      if (
        step.conversation_id !== session ||
        !["ACTIVE", "DONE"].includes(step.state) ||
        step.subagent_info ||
        step.tool_info?.error
      )
        throw new Error();
      if (step.step_type === "tool") {
        if (
          resume ||
          !started ||
          !Number.isSafeInteger(step.step_index) ||
          !["view_file", "list_dir", "grep_search", "find_by_name", "read_file"].includes(
            step.tool_name,
          )
        )
          throw new Error();
        if (step.state === "ACTIVE") calls.add(step.step_index);
        else {
          if (step.tool_info?.name !== step.tool_name) throw new Error();
          calls.delete(step.step_index);
        }
        return;
      }
      if (!["user_input", "agent_response", "checkpoint"].includes(step.step_type))
        throw new Error();
      if (step.step_type !== "user_input" || step.state !== "DONE") return;
    } else if (!agy && row.type === "status" && row.phase === "turn_start") {
      if (started) return; // DSH can run descendant settlement turns.
    } else if (started && (agy ? row.event === "result" : row.type === "final")) {
      if (
        agy
          ? row.result?.conversation_id !== session || row.result.status !== "SUCCESS"
          : row.sessionId !== session || row.reason?.kind !== "completed"
      )
        throw new Error();
      answer = agy ? row.result.response : row.text;
      if (typeof answer !== "string" || !answer.trim()) throw new Error();
      return;
    } else if (
      !agy &&
      ["status", "text", "thinking", "tool_call", "tool_result"].includes(row.type)
    ) {
      if (row.type === "tool_call") {
        if (
          resume ||
          !started ||
          !["read", "glob", "grep"].includes(row.tool) ||
          typeof row.callId !== "string" ||
          !row.callId ||
          calls.has(row.callId)
        )
          throw new Error();
        calls.add(row.callId);
      }
      if (
        row.type === "tool_result" &&
        (row.status !== "completed" || row.error || !calls.delete(row.callId))
      )
        throw new Error();
      if (row.phase === "turn_end" && row.reason?.kind !== "completed") throw new Error();
      return;
    } else throw new Error();
    if (started) throw new Error();
    started = true;
    accepted?.(session);
  }
  try {
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) throw new Error();
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line.trim()) event(JSON.parse(line));
    }
    if (buffer.trim()) event(JSON.parse(buffer));
    if ((await exited)[0] !== 0 || signal?.aborted || inputFailed || calls.size || !answer)
      throw new Error();
    return answer.trim();
  } catch {
    child.kill("SIGKILL");
    throw new Error("Headless turn unconfirmed. Inspect locally before retrying.");
  }
}
