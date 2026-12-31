import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { once } from "node:events";
import { uuid } from "./runtime.mjs";
import { WorkerFailure } from "./worker-failure.mjs";

export const agyModel = "gemini-4-neon-high";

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
  { resume, accepted, signal, cwd = process.cwd(), model = "default", transcript } = {},
) {
  if (!["agy", "dst"].includes(agent) || (resume !== undefined && !validSession(agent, resume)))
    throw new Error("Invalid headless target.");
  const agy = agent === "agy";
  if (model !== "default" && (!agy || model !== agyModel))
    throw new Error("Unsupported headless model.");
  const args = agy
    ? [
        "--no-server",
        "--sandbox",
        "--mode",
        "plan",
        ...(model === "default" ? [] : ["--model", model]),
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
  const stream = eventStream(agent, cwd, resume, id => accepted?.(id, child.pid), model, !!transcript);
  let bytes = 0;
  if (transcript) Object.assign(transcript, { pid: child.pid, cwd, lines: [],
    promptHash: createHash("sha256").update(prompt).digest("hex") });
  function consume(line) {
    if (!line.trim()) return;
    if (transcript) {
      bytes += Buffer.byteLength(line);
      if (bytes > 4 * 1024 * 1024 || transcript.lines.length >= 4096) throw new WorkerFailure("event-limit");
      transcript.lines.push(line);
    }
    stream.event(line);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  function decode(chunk) {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new WorkerFailure("event-invalid");
    }
  }
  let buffer = "";
  try {
    for await (const chunk of child.stdout) {
      buffer += decode(chunk);
      if (buffer.length > 1024 * 1024) throw new WorkerFailure("event-limit");
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) consume(line);
    }
    buffer += decode();
    consume(buffer);
    const [exit] = await exited;
    if (signal?.aborted) throw new WorkerFailure("engine-aborted");
    if (!child.pid) throw new WorkerFailure("engine-launch");
    if (exit !== 0) throw new WorkerFailure("engine-exit");
    if (inputFailed) throw new WorkerFailure("engine-input");
    const answer = stream.finish();
    if (transcript) transcript.exit = exit;
    return answer;
  } catch (error) {
    child.kill("SIGKILL");
    if (signal?.aborted) throw new WorkerFailure("engine-aborted");
    if (!child.pid) throw new WorkerFailure("engine-launch");
    throw error instanceof WorkerFailure ? error : new WorkerFailure("unconfirmed");
  }
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value, ...keys) {
  return record(value) && Object.keys(value).every((key) => keys.includes(key));
}

export function parseEvent(line) {
  // JSON.parse keeps only the last duplicate. Count member separators outside
  // strings and compare with the surviving keys, including nested controls.
  try {
    let members = 0;
    const row = JSON.parse(line, (_, value) => {
      if (record(value)) members += Object.keys(value).length;
      return value;
    });
    for (const [token] of line.matchAll(/"(?:[^"\\]|\\.)*"|:/g))
      if (token === ":") members--;
    if (record(row) && members === 0) return row;
  } catch {
    // Do not expose parser messages containing fragments of engine output.
  }
  throw new WorkerFailure("event-invalid");
}

const stringLimit = 8 * 1024;
const lineLimit = 32 * 1024;

function dshString(value) {
  if (typeof value !== "string" || !value.isWellFormed()) return false;
  if (Buffer.byteLength(value) > stringLimit) throw new WorkerFailure("event-limit");
  return true;
}

// DSH grep accepts one positive glob, including brace alternation.
function dshInclude(value) {
  if (!dshString(value) || (value && !value.trim()) || value.startsWith("!")) return false;
  let depth = 0;
  for (const char of value) {
    if (char === "," && !depth) return false;
    if (char === "{") depth++;
    if (char === "}" && depth) depth--;
  }
  return true;
}

function dshInput(tool, input) {
  if (tool === "read")
    return fields(input, "file_path", "offset", "limit") && dshString(input.file_path) &&
      input.file_path.trim().length > 0 && [input.offset, input.limit].every((n) =>
        n === undefined || (Number.isSafeInteger(n) && n > 0));
  return fields(input, "path", "pattern", "include") && dshString(input.pattern) &&
    (tool === "grep" ? input.pattern : input.pattern.trim()).length > 0 &&
    (input.path === undefined || (dshString(input.path) && input.path.trim().length > 0)) &&
    (input.include === undefined || (tool === "grep" && dshInclude(input.include)));
}

function dshResult(row) {
  if (row.truncated && !Object.hasOwn(row, "callId")) throw new WorkerFailure("event-truncated");
  if (row.status !== "completed" || Object.hasOwn(row, "error"))
    throw new WorkerFailure("tool-failed");
  const known = fields(row, "type", "callId", "status", "result", "truncated");
  if (!row.truncated) {
    if (!known || !dshString(row.result)) throw new WorkerFailure("event-invalid");
    return;
  }

  // DSH 0.4.0-rc.2 json-stream.ts drops up to three bytes of a split UTF-8
  // character. A callId in that same range could itself have been cut.
  // Session rejects structured errors unless isError (projected status "error").
  const min = stringLimit - 3;
  const size = typeof row.result === "string" && row.result.isWellFormed()
    ? Buffer.byteLength(row.result) : 0;
  if (!known || size < min || size > stringLimit ||
      typeof row.callId !== "string" || Buffer.byteLength(row.callId) >= min)
    throw new WorkerFailure("event-truncated");
}

function completed(reason) {
  return fields(reason, "kind") && reason.kind === "completed";
}

// The native error type is generic. Require a canonical, non-hidden local
// path and independent filesystem evidence for both the miss and the retry.
function localRead(cwd, parameters, missing) {
  const path = parameters?.Path;
  if (!fields(parameters, "Path") || typeof path !== "string" || !path.isWellFormed() ||
      !path.startsWith(cwd + "/") ||
      path.slice(cwd.length + 1).split("/").some((part) => !part || part.startsWith(".")))
    return false;
  try {
    if (realpathSync(dirname(path)) !== dirname(path)) return false;
    const file = lstatSync(path);
    if (missing || !file.isFile() || file.nlink !== 1 || !file.size) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch (error) {
    return missing && error.code === "ENOENT" && error.syscall === "lstat" && error.path === path;
  }
}

export function eventStream(agent, cwd, resume, accepted, model, strict) {
  const agy = agent === "agy";
  let session, answer, turn, step;
  let started = false, inStep = false, ended = false;
  let missed, corrected = false;
  const parameters = new Map();
  const pending = new Map();
  const seen = new Set();

  function open(id, name) {
    if (seen.has(id)) throw new WorkerFailure("tool-mismatch");
    seen.add(id);
    pending.set(id, name);
  }

  function close(id, name) {
    if (!pending.has(id) || (name !== undefined && pending.get(id) !== name))
      throw new WorkerFailure("tool-mismatch");
    pending.delete(id);
  }

  function start() {
    started = true;
    accepted?.(session);
  }

  function agyEvent(row) {
    if (row.event === "result") {
      const result = row.result;
      if (!started) throw new WorkerFailure("unexpected-event");
      if (result?.conversation_id !== session) throw new WorkerFailure("wrong-session");
      if (!fields(row, "event", "conversation_id", "result") ||
          !fields(result, "conversation_id", "status", "response", "duration_seconds", "num_turns",
            "usage", "structured_output", "json_schema") || result.status !== "SUCCESS")
        throw new WorkerFailure("invalid-final");
      answer = result.response;
      return;
    }
    if (row.event !== "step_update") throw new WorkerFailure("unexpected-event");
    const update = row.step_update;
    if (!fields(row, "event", "conversation_id", "step_update") ||
        !fields(update, "conversation_id", "state", "step_index", "step_type", "tool_name",
          "tool_info", "text_delta", "usage", "duration_seconds", "subagent_info"))
      throw new WorkerFailure("event-invalid");
    if (update.conversation_id !== session) throw new WorkerFailure("wrong-session");
    const { step_index: id, step_type: type, tool_name: name, tool_info: info, state } = update;
    if (!["ACTIVE", "DONE"].includes(state) && !(state === "ERROR" && type === "tool"))
      throw new WorkerFailure("unexpected-event");
    if (update.subagent_info !== undefined) throw new WorkerFailure("tool-denied");
    if (type === "tool") {
      if (resume || !started || !Number.isSafeInteger(id) || id < 0 ||
          !["view_file", "list_dir", "grep_search", "find_by_name", "read_file"].includes(name))
        throw new WorkerFailure("tool-denied");
      const failed = state === "ERROR";
      if (!failed && info?.error !== undefined) throw new WorkerFailure("tool-failed");
      if (info !== undefined &&
          (!fields(info, "name", "parameters", failed ? "error" : "output") || info.name !== name ||
            (info.output !== undefined && typeof info.output !== "string") ||
            (info.parameters !== undefined && !record(info.parameters))))
        throw new WorkerFailure("tool-mismatch");
      if (state === "ACTIVE") {
        if (info?.output !== undefined) throw new WorkerFailure("tool-mismatch");
        open(id, name);
        parameters.set(id, info?.parameters);
        return;
      }
      if (!info || !isDeepStrictEqual(parameters.get(id), info.parameters))
        throw new WorkerFailure("tool-mismatch");
      close(id, name);
      parameters.delete(id);
      if (failed) {
        if (strict || missed || pending.size || name !== "read_file" ||
            !fields(info.error, "type", "message") || info.error.type !== "TOOL_ERROR" ||
            info.error.message !== "file does not exist" || !localRead(cwd, info.parameters, true))
          throw new WorkerFailure("tool-failed");
        missed = { id, path: info.parameters.Path };
      } else if (missed && !corrected) {
        if (name !== "read_file" || id <= missed.id || !info.output?.trim() || !info.output.isWellFormed() ||
            !localRead(cwd, info.parameters, false) || info.parameters.Path === missed.path)
          throw new WorkerFailure("tool-failed");
        corrected = true;
      }
      return;
    }
    if (info !== undefined || name !== undefined) throw new WorkerFailure("tool-denied");
    if (!Number.isSafeInteger(id) || id < 0) throw new WorkerFailure("unexpected-event");
    if (type === "user_input") {
      if (started || (pending.size && !pending.has(id))) throw new WorkerFailure("unexpected-event");
    } else if (!started || !["agent_response", "checkpoint"].includes(type))
      throw new WorkerFailure("unexpected-event");
    // Non-tool steps can arrive already DONE or stream several text deltas.
    // They still own their index and cannot be reinterpreted as a tool call.
    if (!seen.has(id)) open(id, type);
    if (pending.get(id) !== type) throw new WorkerFailure("unexpected-event");
    if (state === "DONE") {
      close(id, type);
      if (type === "user_input") start();
    }
  }

  function dshStatus(row) {
    if (!fields(row, "type", "phase", "turn", "step", "usage", "reason"))
      throw new WorkerFailure("event-invalid");
    if (row.usage !== undefined && (row.phase !== "step_end" ||
        !fields(row.usage, "inputTokens", "outputTokens", "totalTokens", "cacheReadTokens",
          "cacheWriteTokens", "reasoningTokens") ||
        !Object.values(row.usage).every((n) => Number.isSafeInteger(n) && n >= 0)))
      throw new WorkerFailure("event-invalid");
    if (row.phase === "turn_start") {
      // Descendant settlement may start a new turn after a completed turn.
      if (!Number.isSafeInteger(row.turn) || row.turn < 1 ||
          (started ? strict || !ended || row.turn !== turn + 1 : !resume && row.turn !== 1) ||
          row.step !== undefined || row.reason !== undefined)
        throw new WorkerFailure("unexpected-event");
      turn = row.turn;
      step = 0;
      ended = false;
      if (!started) start();
      return;
    }
    if (!started || ended || row.turn !== turn) throw new WorkerFailure("unexpected-event");
    if (row.phase === "turn_end") {
      if (inStep || !step || row.step !== undefined || !completed(row.reason))
        throw new WorkerFailure("invalid-final");
      ended = true;
      return;
    }
    if (row.reason !== undefined) throw new WorkerFailure("unexpected-event");
    if (row.phase === "step_start" && !inStep && row.step === step + 1) {
      step = row.step;
      inStep = true;
    } else if (row.phase === "step_end" && inStep && row.step === step) {
      if (pending.size) throw new WorkerFailure("tool-incomplete");
      inStep = false;
    } else throw new WorkerFailure("unexpected-event");
  }

  function dshEvent(row) {
    if (row.type === "status") return dshStatus(row);
    if (row.type === "final") {
      if (row.sessionId !== session) throw new WorkerFailure("wrong-session");
      if (!ended || !fields(row, "type", "sessionId", "reason", "text") || !completed(row.reason))
        throw new WorkerFailure("invalid-final");
      answer = row.text;
      return;
    }
    if (!inStep) throw new WorkerFailure("unexpected-event");
    if (row.type === "tool_call") {
      if (resume || !["read", "glob", "grep"].includes(row.tool))
        throw new WorkerFailure("tool-denied");
      if (!dshString(row.callId) || !row.callId.trim()) throw new WorkerFailure("tool-mismatch");
      if (!fields(row, "type", "tool", "callId", "input") || !dshInput(row.tool, row.input))
        throw new WorkerFailure("event-invalid");
      open(row.callId, row.tool);
    } else if (row.type === "tool_result") {
      dshResult(row);
      close(row.callId);
    } else if (["text", "thinking"].includes(row.type)) {
      if (!fields(row, "type", "text") || !dshString(row.text)) throw new WorkerFailure("event-invalid");
    } else throw new WorkerFailure("unexpected-event");
  }

  function event(line) {
    const row = parseEvent(line);
    if (answer !== undefined) throw new WorkerFailure("unexpected-event");
    if (!agy && row.type !== "final" && Buffer.byteLength(line) + 1 > lineLimit)
      throw new WorkerFailure("event-limit");
    if (row.truncated !== undefined && (agy || row.type !== "tool_result" || row.truncated !== true))
      throw new WorkerFailure("event-truncated");
    if (row.type === "error") throw new WorkerFailure("event-error");
    const id = agy ? row.conversation_id : row.sessionId;
    if (!session) {
      if (agy ? row.event !== "init" : row.type !== "session")
        throw new WorkerFailure("invalid-init");
      if (!validSession(agent, id) || (resume && id !== resume))
        throw new WorkerFailure("wrong-session");
      if ((agy ? row.init?.cwd : row.cwd) !== cwd) throw new WorkerFailure("wrong-directory");
      if (agy && row.init.permission_mode !== "request-review") throw new WorkerFailure("unsafe-mode");
      if (model !== "default" && (!agy || row.init.model !== model)) throw new WorkerFailure("invalid-init");
      if (agy ? !fields(row, "event", "conversation_id", "init") ||
          !fields(row.init, "cwd", "model", "agent", "tools", "permission_mode", "json_schema", "expanded_commands")
        : !fields(row, "type", "sessionId", "cwd") || !dshString(cwd))
        throw new WorkerFailure("invalid-init");
      session = id;
      return row;
    }
    if (id !== undefined && id !== session) throw new WorkerFailure("wrong-session");
    if (agy) agyEvent(row);
    else dshEvent(row);
    if ((agy ? row.event === "result" : row.type === "final") &&
        (typeof answer !== "string" || !answer.trim() || !answer.isWellFormed()))
      throw new WorkerFailure("invalid-final");
    return row;
  }

  function finish() {
    if (!session) throw new WorkerFailure("missing-init");
    if (!started) throw new WorkerFailure("missing-start");
    if (pending.size) throw new WorkerFailure("tool-incomplete");
    if (missed && !corrected) throw new WorkerFailure("tool-failed");
    if (!answer) throw new WorkerFailure("missing-final");
    return answer.trim();
  }
  return { event, finish };
}
