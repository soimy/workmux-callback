import { execFileSync, spawn as spawnChild } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseEvent } from "../headless.mjs";
import { digest } from "../local-policy.mjs";
import { receiptFormat } from "../workflow-config.mjs";
import { buildRolePrompt, roleSkill } from "../workflow-skill.mjs";
import * as codex from "./codex.mjs";
import * as agy from "./agy.mjs";
import * as dst from "./dst.mjs";

export const ADAPTER_HARNESSES = Object.freeze(["codex", "agy", "dst"]);
const adapters = { codex, agy, dst };
const turns = new WeakMap();

export function getAdapter(harness) {
  if (!ADAPTER_HARNESSES.includes(harness)) throw new Error("Unknown workflow harness. Expected codex, agy or dst.");
  const { program, probe } = adapters[harness];
  function turn(handle) {
    if (!turns.has(handle) || handle.harness !== harness) throw new Error("Invalid adapter handle.");
    return turns.get(handle);
  }
  return {
    harness, program, probe,
    launch: (spec, options) => launch(harness, spec, options),
    observe: handle => turn(handle).observe(),
    stop: (handle, options) => turn(handle).stop(options),
    verifyReceipt: (spec, transcript) => verifyReceipt(harness, spec, transcript),
  };
}

export function probeCli(harness, { execFile = execFileSync, env = process.env, timeoutMs = 15000 }, check) {
  const { program } = adapters[harness];
  const result = {
    harness, program, available: false, version: null, modes: [], permissions: [],
    resume: false, jsonStream: false, models: [], reason: "probe-failed",
  };
  const run = (args, stderr = "pipe") => execFile(program, args, {
    env, timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", stderr], shell: false,
  }).toString().trim();
  try {
    result.version = run(["--version"]) || null;
    if (!result.version) return result;
    if (!check(run)) return { ...result, reason: "missing-flags" };
    return {
      ...result, available: true, modes: ["headless"], permissions: ["intent", "workspace-write", "proposal", "read-only"],
      resume: true, jsonStream: true, models: "any", reason: null,
    };
  } catch (error) {
    if (error.code === "ENOENT") result.reason = "binary-missing";
    return result;
  }
}

export function hasOptions(help, required) {
  // Read the names column, excluding argument placeholders, examples and wrapped prose.
  const missing = new Set(required);
  for (const line of help.split("\n")) {
    const declaration = line.trim().replace(/^(?:commands|options|flags):\s*/i, "");
    const [column] = declaration.split(/\s{2,}|\s+(?:<|\[|[A-Z])|=/, 1);
    const names = column.split(/[\s,]+/);
    if (names.every(name => name.startsWith("-") || required.includes(name)))
      for (const name of names) missing.delete(name);
  }
  return missing.size === 0;
}

export function probeAdapters(harnesses = ADAPTER_HARNESSES, options = {}) {
  return Object.fromEntries(harnesses.map(getAdapter).map(({ harness, probe }) => [harness, probe(options)]));
}

export function capabilitiesFor(probes, agents) {
  const byHarness = Array.isArray(probes) ? Object.fromEntries(probes.map(p => [p.harness, p])) : probes;
  const capabilities = [];
  for (const { harness, model, role, permission } of Object.values(agents)) {
    const probe = byHarness[harness];
    if (probe?.available !== true || probe.harness !== harness ||
      !Array.isArray(probe.permissions) || !probe.permissions.includes(permission)) continue;
    if (role === "coordinator" && (probe.resume !== true || probe.jsonStream !== true)) continue;
    const { models } = probe;
    if (models !== "any" && !(Array.isArray(models) && models.length &&
      models.values().every(name => typeof name === "string" && name.trim()) &&
      (model === "default" || models.includes(model)))) continue;
    capabilities.push({ harness, model, role, permission });
  }
  return capabilities;
}

const lineLimit = 1024 * 1024;
const byteLimit = 8 * lineLimit;
const lineCount = 8192;
const sessionPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/;
const safeOption = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function checkTurn(harness, spec) {
  try {
    receiptFormat(spec);
  } catch {
    throw new Error("Invalid workflow role or permission.");
  }
  if (spec.harness !== undefined && spec.harness !== harness) throw new Error("Wrong turn harness.");
  const { cwd, resume, model, effort } = spec;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) throw new Error("Invalid workflow cwd.");
  if (resume !== undefined && (typeof resume !== "string" || !(adapters[harness].sessionPattern ?? sessionPattern).test(resume)))
    throw new Error("Invalid resume session.");
  for (const value of [model, effort])
    if (value !== undefined && (typeof value !== "string" || !safeOption.test(value)))
      throw new Error("Invalid model or effort.");
}

export function matchesCwd(cwd, reported) {
  if (reported === cwd) return true;
  try {
    return realpathSync(cwd) === reported && statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

const tokenCount = n => Number.isSafeInteger(n) && n >= 0;

export function tokenUsage(raw, previous, { separateCache = false } = {}) {
  if (raw == null) return null;
  let input, cached, output;
  if (separateCache && raw.inputTokens !== undefined) {
    const writes = raw.cacheWriteTokens ?? 0;
    if (!tokenCount(raw.inputTokens) || !tokenCount(writes)) throw new Error("Invalid token usage.");
    cached = raw.cacheReadTokens ?? 0;
    input = raw.inputTokens + writes + cached;
    output = raw.outputTokens;
  } else if (separateCache && raw.input_tokens !== undefined) {
    if (!tokenCount(raw.input_tokens)) throw new Error("Invalid token usage.");
    cached = raw.cache_read_tokens ?? 0;
    input = raw.input_tokens + cached;
    output = raw.output_tokens;
  } else {
    input = raw.input_tokens ?? raw.inputTokens ?? raw.input;
    cached = raw.cached_input_tokens ?? raw.cache_read_tokens ?? raw.cache_read_input_tokens ??
      raw.cachedInputTokens ?? raw.cacheReadTokens ?? raw.cached ?? 0;
    output = raw.output_tokens ?? raw.outputTokens ?? raw.output;
  }
  const usage = { input, cached, uncached: input - cached, output };
  // DSH includes cache reads in its total, while agy excludes them.
  if (separateCache && raw.totalTokens !== undefined &&
      (!tokenCount(raw.totalTokens) || input + output !== raw.totalTokens)) throw new Error("Inconsistent token total.");
  if (separateCache && raw.total_tokens !== undefined &&
      (!tokenCount(raw.total_tokens) || usage.uncached + output !== raw.total_tokens)) throw new Error("Inconsistent token total.");
  for (const key of Object.keys(usage)) {
    if (!tokenCount(usage[key])) throw new Error("Invalid token usage.");
    if (previous) usage[key] += previous[key];
    if (!Number.isSafeInteger(usage[key])) throw new Error("Token usage overflow.");
  }
  return Object.freeze(usage);
}

function readLine(harness, spec, turn, line) {
  if (turn.complete) throw new Error("Unexpected event after final receipt.");
  let row;
  try {
    row = parseEvent(line);
  } catch {
    throw new Error("Invalid JSONL event.");
  }
  if (row.truncated && (harness !== "dst" || row.type !== "tool_result")) throw new Error("Truncated receipt event.");
  const adapter = adapters[harness];
  adapter.readEvent(row, turn, spec);
  if (typeof turn.session !== "string" || !(adapter.sessionPattern ?? sessionPattern).test(turn.session) ||
      (spec.resume !== undefined && spec.resume !== turn.session)) throw new Error("Missing or mismatched session.");
}

function verifyReceipt(harness, spec, transcript) {
  checkTurn(harness, spec);
  const { role, permission, cwd, promptHash, skillDigest } = spec;
  if (transcript?.harness !== harness || transcript.cwd !== cwd) throw new Error("Wrong receipt harness or cwd.");
  if (transcript.exitCode !== 0 || transcript.incomplete) throw new Error("Unsuccessful or incomplete process exit.");
  if (!Number.isSafeInteger(transcript.pid) || transcript.pid <= 0 ||
      (spec.pid !== undefined && spec.pid !== transcript.pid)) throw new Error("Invalid receipt pid.");
  if (typeof promptHash !== "string" || !/^[a-f0-9]{64}$/.test(promptHash) || transcript.promptHash !== promptHash)
    throw new Error("Invalid prompt hash.");
  if (transcript.skillDigest !== skillDigest || skillDigest !== roleSkill(role).digest)
    throw new Error("Invalid role skill digest.");
  const { lines } = transcript;
  if (!Array.isArray(lines) || !lines.length || lines.length > lineCount) throw new Error("Invalid transcript line count.");
  const turn = { session: null, model: spec.model ?? "default", usage: null };
  let bytes = lines.length - 1;
  for (const line of lines) {
    if (typeof line !== "string" || line.includes("\n") || !line.isWellFormed()) throw new Error("Invalid JSONL line.");
    const size = Buffer.byteLength(line);
    bytes += size;
    if (size > lineLimit || bytes > byteLimit) throw new Error("Transcript byte limit exceeded.");
    readLine(harness, spec, turn, line);
  }
  const { session, model, answer, usage } = turn;
  if (!turn.complete || typeof answer !== "string" || !answer.trim() || !answer.isWellFormed())
    throw new Error("Missing completion or final answer.");
  const proof = digest([harness, role, permission, cwd, session, promptHash, skillDigest, answer, lines]);
  if (spec.proof !== undefined && spec.proof !== proof) throw new Error("Receipt proof mismatch.");
  return { harness, session, model, answer, usage, proof };
}

// Enforce byte limits before decoding, including a line split across many chunks.
function capture(consume) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, size = 0, pending = "";
  return chunk => {
    if (chunk === undefined) {
      if (size) consume(pending + decoder.decode());
      return;
    }
    if (typeof chunk === "string") chunk = Buffer.from(chunk);
    bytes += chunk.length;
    if (bytes > byteLimit) throw new Error("Transcript byte limit exceeded.");
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      size += end - start;
      if (size > lineLimit) throw new Error("JSONL line limit exceeded.");
      pending += decoder.decode(chunk.subarray(start, end), { stream: newline < 0 });
      if (newline < 0) break;
      consume(pending);
      pending = "";
      size = 0;
      start = end + 1;
    }
  };
}

function launch(harness, turnSpec, { spawn = spawnChild, env = process.env, excludedViewers } = {}) {
  const { role, permission, cwd, model = "default", signal, timeoutMs = 600000 } = turnSpec;
  checkTurn(harness, turnSpec);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 ||
      (signal !== undefined && !(signal instanceof AbortSignal))) throw new Error("Invalid timeout or abort signal.");
  const { prompt, promptHash, skillDigest } = buildRolePrompt(turnSpec);
  const spec = { ...turnSpec, promptHash, skillDigest };
  const identity = { harness, role, permission, cwd, model, promptHash, skillDigest, pid: null };
  const lines = [];
  let child, timer, escalation, stopped = false, closed = false;
  let state = "running", exitCode = null, error = null;
  let receipt = { session: null, model, answer: null, usage: null, proof: null };
  // A child can exit zero after SIGTERM even when capture stopped before stdout closed.
  const transcript = () => Object.freeze({ harness, pid: identity.pid, cwd, promptHash, skillDigest, exitCode,
    lines: Object.freeze(lines.slice()), ...(exitCode === 0 && (stopped || error) && { incomplete: true }) });
  const observe = () => Object.freeze({ ...identity, state, ended: state !== "running" && (!identity.pid || closed), exitCode,
    ...receipt, transcript: transcript(), error });
  const output = capture(line => {
    if (lines.length >= lineCount) throw new Error("Transcript line count limit exceeded.");
    lines.push(line);
    if (lines.length === 1) {
      const first = { model };
      readLine(harness, spec, first, line);
      if (role === "reviewer" && excludedViewers?.includes(digest(first.session.toLowerCase())))
        throw new Error("Excluded reviewer session.");
      receipt.session = first.session;
      receipt.model = first.model;
    }
  });

  function kill(signal) {
    try {
      child.kill(signal);
    } catch (err) {
      error ??= err.code ?? "Process stop failed.";
    }
  }

  function terminate(reason, graceMs = 2000) {
    if (!child || closed || stopped || error) return;
    error = reason;
    stopped = !reason;
    escalation = setTimeout(() => kill("SIGKILL"), graceMs);
    kill("SIGTERM");
  }
  const abort = () => terminate(null);

  async function run() {
    using resources = new DisposableStack();
    if (signal?.aborted) {
      stopped = true;
      return;
    }
    const adapter = adapters[harness];
    const command = adapter.prepare(spec, prompt, resources);
    const clean = { ...env, ...command.env };
    for (const key of Object.keys(clean))
      if (/^(?:REX_|CODEX_THREAD_ID$|GIT_|WORKMUX_|GH_|GITHUB_)/.test(key)) delete clean[key];
    clean.WORKMUX_WORKER = "1";
    child = spawn(adapter.program, command.args, { cwd, env: clean, shell: false, stdio: ["pipe", "pipe", "ignore"] });
    identity.pid = child.pid ?? null;
    const { promise, resolve } = Promise.withResolvers();
    child.once("close", (code, reason) => {
      if (closed) return;
      closed = true;
      exitCode = code ?? null;
      if (!stopped && code !== 0) error ??= "Process exit " + (code ?? reason ?? "unknown");
      resolve();
    });
    child.on("error", err => {
      if (closed) return;
      if (child.pid) return terminate(err.code ?? "Process error");
      error = err.code ?? "Process launch failed.";
      closed = true;
      resolve();
    });
    try {
      child.stdout.on("data", chunk => {
        if (closed || error || stopped) return;
        try {
          output(chunk);
        } catch (err) {
          terminate(err.message);
        }
      });
      child.stdout.on("error", () => terminate("Process stdout failed."));
      child.stdin.on("error", () => terminate("Process stdin failed."));
      timer = setTimeout(() => terminate("Process timeout."), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        child.stdin.write(command.input);
        child.stdin.end();
      } catch {
        terminate("Process stdin failed.");
      }
      await promise;
      if (!error && !stopped) {
        output();
        receipt = verifyReceipt(harness, spec, transcript());
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(escalation);
      signal?.removeEventListener("abort", abort);
    }
  }

  const done = run().catch(err => {
    error ||= err?.code || err?.message || "Process failed.";
  }).then(() => {
    state = error ? "failed" : stopped ? "stopped" : "completed";
    return observe();
  });
  const handle = Object.freeze({ ...identity, ...(spec.resume && { resume: spec.resume }), done,
    get transcript() { return transcript(); } });
  turns.set(handle, { observe, stop({ graceMs = 2000 } = {}) {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 2147483647) throw new Error("Invalid stop grace.");
    if (state === "running") terminate(null, graceMs);
    return done;
  } });
  return handle;
}
