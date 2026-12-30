import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, join } from "node:path";
import { validateEdits } from "./development.mjs";
import { digest } from "./local-policy.mjs";
import { parseEvent } from "./headless.mjs";
import { sensitive } from "./prompt.mjs";
import { block, run, scopedAgents, state, uuid } from "./runtime.mjs";
import { WorkerFailure } from "./worker-failure.mjs";
import { bindingID, local, read, worker, workerDecision } from "./worker-state.mjs";
import { rexSession, workerWindow } from "./worker-label.mjs";
import { checkWorkspace, checkWorkspaceLocation } from "./workspace.mjs";

const model = "gemini-4-neon-high";
const permissionTimeout = 5 * 60 * 1000;
const deny = ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
const root = join(homedir(), ".gemini/antigravity-cli");
const hash = (value) => createHash("sha256").update(value).digest("hex");

export function agyOptions(o, github) {
  if (!o.interactive && o.model === undefined && o.effort === undefined) return {};
  if (
    github || !o.interactive || o.agent !== "agy" || !o["read-only"] ||
    o.edit !== undefined || o["test-file"] !== undefined || o.model !== model ||
    (o.effort !== undefined && o.effort !== "high")
  )
    throw new Error("Use local --interactive --agent agy --model " + model +
      " [--effort high] with --read-only or --edit FILE [--edit FILE ...] --test-file test/NAME.test.mjs.");
  return { interactive: true, model, effort: "high" };
}

export function agyCommand(t, message) {
  return [
    // agy 1.6.6 rejects an independent --effort for this named model variant.
    "agy", "--no-server", "--sandbox", "--mode", "plan", "--model", t.model,
    "--settings", JSON.stringify({ toolPermission: "request-review", permissions: { deny } }),
    "--prompt-interactive", message,
  ];
}

function requireEvidence(condition, code = "receipt-mismatch") {
  if (!condition) throw new WorkerFailure(code);
}

function unique(values, code) {
  requireEvidence(values.length === 1, code);
  return values[0];
}

// No directory scan for an agy session. Only inspect files held by this foreground PID.
function owned(st) {
  return st.uid === process.getuid() && !(st.mode & 0o022);
}

function fileInfo(path, started) {
  const st = lstatSync(path);
  requireEvidence(
    realpathSync(path) === path && st.isFile() && st.nlink === 1 && owned(st) &&
    (!started || (st.birthtimeMs >= started && st.mtimeMs >= started)),
    "record-unreadable",
  );
  if (started) {
    for (let dir = dirname(path); dir !== homedir(); dir = dirname(dir)) {
      requireEvidence(dir.startsWith(homedir() + "/") && owned(lstatSync(dir)), "record-unreadable");
    }
  }
  return st;
}

function bounded(path, st, limit) {
  requireEvidence(st.size > 0 && st.size <= limit, "record-incomplete");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const same = () => {
      const now = fstatSync(fd);
      return now.dev === st.dev && now.ino === st.ino && now.ctimeMs === st.ctimeMs &&
        now.size === st.size;
    };
    const buffer = Buffer.alloc(st.size);
    requireEvidence(same() && readSync(fd, buffer) === st.size && same(), "record-incomplete");
    return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } finally {
    closeSync(fd);
  }
}

function foregroundPID(t) {
  const target = { session: t.session, pane_id: t.pane };
  const { child, foreground } = block(target, "process");
  const pid = foreground?.pid;
  requireEvidence(Number.isSafeInteger(pid) && pid > 1 &&
    [child, foreground].every((p) => p?.name === "agy" && p.pid === pid &&
      p.cwd === t.workspace.path && p.user_id === process.getuid()));
  return pid;
}

// The permission prompt can precede the hook, log and conversation. Pin the
// process independently of those later receipts, including across PID reuse.
function processIdentity(t, pid) {
  const started = run("ps", ["-p", String(pid), "-o", "lstart="]).trim();
  requireEvidence(started && !started.includes("\n") && foregroundPID(t) === pid);
  return digest([t, pid, started]);
}

function programStatus(t, pid) {
  const target = { session: t.session, pane_id: t.pane };
  const osc = unique(block(target, "program_status").records.filter((r) => !r.id && r.app === "antigravity"));
  requireEvidence(osc.owner?.pid === pid);
  return osc;
}

function locate(t, applied, initial, wait) {
  requireEvidence(
    t.interactive === true && t.agent === "agy" && t.model === model && t.effort === "high" &&
    local.test(t.id) && t.sandbox === "read-only" && !t.edit &&
    (t.edits !== undefined || t.testFile === undefined) &&
    t.workspace.name === "wm-" + t.id && Number.isSafeInteger(t.started) && t.started > 0 &&
    t.session.startsWith("session:") && uuid.test(t.session.slice(8)) &&
    t.window?.startsWith("window:") && uuid.test(t.window.slice(7)) &&
    t.pane?.startsWith("block:") && uuid.test(t.pane.slice(6)),
  );
  const { sha } = t.workspace;
  try {
    requireEvidence(run("git", ["rev-parse", "HEAD"]).trim() === sha);
    // The caller checks the applied bytes and delivery commit with interactiveSnapshot.
    if (applied) checkWorkspaceLocation(t);
    else checkWorkspace(t, sha);
  } catch {
    throw new WorkerFailure("workspace-changed");
  }
  const rex = (...args) => run("rex", ["--autostart=false", "block", ...args]);
  const ids = rex("ls", "-s", t.session, "--quiet", "--short=false").trim().split("\n");
  const info = JSON.parse(rex("inspect", "-s", t.session, t.pane, "--json"));
  requireEvidence(ids.includes(t.pane) && info.block.window_id === t.window);

  const pid = foregroundPID(t);
  let osc = programStatus(t, pid);
  if (initial && (wait || (osc.state === "blocked" && osc.kind === "permission"))) {
    requireEvidence(workerWindow(t, rexSession(t.session)) === t.window);
    const identity = processIdentity(t, pid);
    requireEvidence(!wait || (wait.identity === identity && !wait.endedAt &&
      Number.isSafeInteger(wait.since) && wait.since >= t.started && wait.since <= Date.now() &&
      wait.deadline === wait.since + permissionTimeout));
    osc = programStatus(t, pid);
    const permission = osc.state === "blocked" && osc.kind === "permission";
    requireEvidence(permission || ["working", "done"].includes(osc.state));
    // Never read a late transcript as a first receipt, even after a restart.
    if (permission || (wait && Date.now() >= wait.deadline)) return { permission: identity };
  }
  return { pid, osc };
}

function live(t, applied, initial = false, wait) {
  let source;
  try {
    source = locate(t, applied, initial, wait);
  } catch (error) {
    if (wait) throw new WorkerFailure("permission-interrupted");
    throw error;
  }
  if (source.permission) return source;
  const { pid, osc } = source;
  const { path, name } = t.workspace;

  const snapshot = JSON.parse(run("workmux", ["status", "--json"]));
  const matches = snapshot.agents.filter((a) => a.pane_id === t.pane);
  const a = unique(scopedAgents(snapshot, new Set([t.pane]), process.cwd(), new Set([path]),
    new Set(), ["agy"]));
  requireEvidence(matches.length === 1 && a.agent_kind === "agy" && a.workdir === path &&
    a.worktree === name && a.branch === name && ["working", "done"].includes(a.status) && osc.state === a.status);

  const record = join(state, unique(readdirSync(state).filter(
    (f) => f.endsWith("__" + encodeURIComponent(t.pane) + ".json"),
  )));
  const hook = JSON.parse(bounded(record, fileInfo(record), 64 * 1024));
  const instance = hook.pane_key?.instance;
  requireEvidence(hook.pane_key?.backend === "rex" && hook.pane_key.pane_id === t.pane &&
    instance && instance === snapshot.context.instance && hook.agent_kind === "agy" &&
    hook.workdir === path && hook.owner?.pid === pid &&
    typeof hook.owner.started === "string" && /^\d{10}\.(?:\d{3}|\d{6})$/.test(hook.owner.started));
  const started = Number(hook.owner.started.slice(0, 14).replace(".", ""));
  requireEvidence(started >= t.started && started <= Date.now());
  return { pid, instance, started: hook.owner.started, status: a.status, sessions: [hook.agent_session_id, a.agent_session_id] };
}

function files(pid, started) {
  const lines = run("lsof", ["-p", String(pid), "-Fn"]).replace(/\n$/, "").split("\n");
  requireEvidence(lines.shift() === "p" + pid &&
    lines.every((v) => v.startsWith("n") || /^f(?:cwd|txt|rtd|\d+)$/.test(v)));
  const paths = [...new Set(lines.filter((v) => v.startsWith("n")).map((v) => v.slice(1)))];
  const log = unique(paths.filter((p) => p.startsWith(root + "/log/") && p.endsWith(".log")));
  // agy closes SQLite when idle but keeps the per-conversation directory open.
  const ids = new Set();
  for (const p of paths) {
    if (p.startsWith(root + "/conversations/") && p.endsWith(".db")) {
      requireEvidence(dirname(p) === join(root, "conversations"));
      ids.add(basename(p, ".db"));
    }
    if (dirname(p) === join(root, "brain") && uuid.test(basename(p))) ids.add(basename(p));
  }
  const id = unique([...ids], "wrong-session");
  const db = join(root, "conversations", id + ".db");
  requireEvidence(uuid.test(id) &&
    dirname(log) === join(root, "log") &&
    /^cli-\d{4}-?\d{2}-?\d{2}_\d{2}[-:]?\d{2}[-:]?\d{2}(?:\.\d+)?\.log$/.test(basename(log)),
    "wrong-session");
  const database = fileInfo(db, started);
  const info = fileInfo(log, started);
  return { id, database, log, info };
}

function initialization(text, cwd, id) {
  requireEvidence(text.endsWith("\n"), "record-incomplete");
  const lines = text.split(/\r?\n/);
  const single = (key, code) => {
    const line = unique(lines.filter((line) => line.includes(key)), code);
    requireEvidence(line.indexOf(key) === line.lastIndexOf(key), code);
    return line;
  };
  const backend = single("Creating CLI server backend:", "wrong-directory");
  requireEvidence(backend.endsWith("Creating CLI server backend: product=antigravity workspaceDirs=[" +
    cwd + "] appDataDir=" + root + " languageServer=true codeAssist=true") &&
    single("workspaceDirs", "wrong-directory") === backend &&
    single("appDataDir=", "wrong-directory") === backend, "wrong-directory");
  const settings = single("CLI settings initialized:", "unsafe-mode");
  const actual = settings.match(/CLI settings initialized: permissions=&\{Allow:\[\] Deny:\[([^\]]+)\] Ask:\[\] V2Migrated:false\}, toolPermission=request-review$/);
  requireEvidence(actual && actual[1].split(" ").sort().join(" ") === [...deny].sort().join(" ") &&
    single("toolPermission", "unsafe-mode") === settings &&
    single("permissions=", "unsafe-mode") === settings &&
    single("--sandbox:", "unsafe-mode").endsWith("--sandbox: enabling terminal sandbox for this session"),
    "unsafe-mode");
  const grants = lines.filter((line) => line.includes("ApplyProjectPermissionGrants:"));
  requireEvidence(grants.length && grants.every((line) => line.endsWith(
    'ApplyProjectPermissionGrants: no grants for project "CLI Project", cleared project permissions',
  )), "unsafe-mode");
  const selected = "Propagating selected model override to backend:";
  requireEvidence(lines.every((line) => !line.includes(selected) ||
    line.endsWith(selected + ' label="Gemini Neon (High)"')) &&
    lines.findLastIndex((line) => line.includes(selected)) >
      lines.findLastIndex((line) => line.includes("failed to apply model override")) &&
    !/effort["']?\s*(?:[=:]\s*|\s+)["']?(?!high\b)\w/i.test(text), "unsafe-mode");
  requireEvidence(single("Created conversation ", "wrong-session").endsWith(
    "Created conversation " + id + " (backend=BACKEND_TYPE_UNSPECIFIED)"), "wrong-session");
}

function exact(value, keys) {
  return value && keys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).length === keys.length;
}

function readTool(call, cwd) {
  requireEvidence(exact(call, ["name", "args"]) && call.name === "read_file" &&
    exact(call.args, ["Path"]) && typeof call.args.Path === "string", "tool-denied");
  try {
    const path = call.args.Path.startsWith('"') ? JSON.parse(call.args.Path) : call.args.Path;
    requireEvidence(typeof path === "string" && path.startsWith(cwd + "/"));
    const relative = path.slice(cwd.length + 1);
    requireEvidence(!sensitive.test(relative) && !relative.includes("\n") &&
      !relative.split("/").some((p) => !p || p === "." || p === ".." || /^\.(git|env)(\.|$)/i.test(p)) &&
      realpathSync(path) === path);
    return relative;
  } catch {
    throw new WorkerFailure("tool-denied");
  }
}

function readResult(workspace, file, content, requested, time, applied) {
  const result = content.match(/^Created At: (\S+)\nCompleted At: (\S+)\nShowing lines 1-([1-9]\d*) of \3\n([\s\S]*)$/);
  requireEvidence(result, "tool-failed");
  const [, start, end, lines, body] = result;
  requireEvidence([start, end].every((value) =>
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(value)), "tool-mismatch");
  const created = Date.parse(start);
  const completed = Date.parse(end);
  requireEvidence(requested <= created && created <= completed && created <= time &&
    completed <= Date.now() && body.split("\n").length === Number(lines), "tool-mismatch");
  const path = join(workspace.path, file);
  const info = fileInfo(path);
  const source = applied
    ? run("git", ["cat-file", "blob", workspace.sha + ":" + file])
    : bounded(path, info, Buffer.byteLength(body) + 1);
  requireEvidence(source.replace(/\n$/, "") === body, "tool-mismatch");
  return completed;
}

function transcript(t, text, done, applied) {
  requireEvidence(text.endsWith("\n"), "record-incomplete");
  const lines = text.slice(0, -1).split("\n");
  requireEvidence(lines.length <= 1024, "event-limit");
  let rows;
  try {
    rows = lines.map(parseEvent);
  } catch {
    throw new WorkerFailure("record-unreadable");
  }
  const first = rows[0];
  const input = first?.content?.match(/^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>\n<ADDITIONAL_METADATA>(?:\n|$)/);
  requireEvidence(first.type === "USER_INPUT" && first.source === "USER_EXPLICIT" && input &&
    input[1].startsWith("[Workmux Worker " + t.id + " / " + t.attempt + "] read-only\n") &&
    hash(input[1]) === t.promptHash && !first.content.slice(input[0].length).includes("<USER_REQUEST>"));
  // agy writes timestamps to the second and omits tool IDs. Pair results in call order.
  let last = Math.floor(t.started / 1000) * 1000;
  const base = ["step_index", "source", "type", "status", "created_at"];
  const counters = ["input_tokens", "cache_read_tokens", "output_tokens"];
  const responses = new Set();
  const missing = new Set(t.edits);
  const pending = [];
  let completed = 0;
  let requested;
  let message;
  requireEvidence(!rows.slice(1).some((row) => row?.source === "USER_EXPLICIT" ||
    row?.type === "USER_INPUT"), "turn-changed");
  for (const [i, row] of rows.entries()) {
    const time = Date.parse(row.created_at);
    requireEvidence(row.step_index === i && row.status === "DONE" &&
      typeof row.created_at === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(row.created_at) &&
      time >= last && time <= Date.now(),
      "record-incomplete");
    last = time;
    if (row.type !== "PLANNER_RESPONSE")
      requireEvidence(exact(row, [...base, "content"]) && typeof row.content === "string", "unexpected-event");
    if (i === 0) continue;
    requireEvidence(message === undefined && row.source === "MODEL", "unexpected-event");
    if (row.type === "GENERIC") {
      requireEvidence(pending.length, "tool-mismatch");
      const file = pending.shift();
      completed = Math.max(completed, readResult(t.workspace, file, row.content, requested, time, applied));
      missing.delete(file);
      continue;
    }
    const calls = row.tool_calls;
    const keys = [...base, "model", ...counters, "response_id", calls ? "tool_calls" : "content"];
    if (typeof row.thinking === "string" && row.thinking.length > 0) keys.push("thinking");
    requireEvidence(row.type === "PLANNER_RESPONSE" && !pending.length && time >= completed &&
      exact(row, keys) &&
      row.model === t.model && counters.every((k) => Number.isSafeInteger(row[k]) && row[k] >= 0) &&
      typeof row.response_id === "string" && row.response_id.trim() && !responses.has(row.response_id),
      "unexpected-event");
    responses.add(row.response_id);
    if (calls) {
      requireEvidence(Array.isArray(calls) && calls.length > 0 && calls.length <= 128, "event-limit");
      for (const call of calls) pending.push(readTool(call, t.workspace.path));
      requested = time;
      try {
        run("git", ["-C", t.workspace.path, "--literal-pathspecs", "ls-files", "--error-unmatch",
          "-z", "--", ...pending]);
      } catch {
        throw new WorkerFailure("tool-denied");
      }
    } else {
      requireEvidence(completed && typeof row.content === "string" && row.content.trim(), "missing-final");
      message = row.content;
    }
  }
  // Wait for the first model-bearing step. A prompt alone cannot confirm the model.
  requireEvidence(rows.length > 1, "missing-start");
  if (done) {
    requireEvidence(!pending.length && message !== undefined, "missing-completion");
    requireEvidence(!missing.size, "tool-incomplete");
  }
  return done ? message : undefined;
}

// Re-read the same PID's original files. The caller validates the message before publishing.
export function agyReceipt(t, accepted, applied = false, wait) {
  if (t.edits !== undefined) validateEdits(t.edits, t.testFile);
  requireEvidence(applied === false || (applied === true && accepted && t.edits));
  requireEvidence(!wait || !accepted, "permission-interrupted");
  const source = live(t, applied, !accepted, wait);
  if (source.permission) {
    const since = wait?.since ?? Date.now();
    return { permissionWait: wait ?? { identity: source.permission, since, deadline: since + permissionTimeout } };
  }
  const { status, sessions, ...owner } = source;
  requireEvidence(!applied || status === "done", "turn-changed");
  requireEvidence(!accepted || owner.pid === accepted.pid);
  const { id, database, log, info } = files(owner.pid, t.started);
  requireEvidence(sessions.every((value) => value === undefined || value === id) &&
    (!accepted || accepted.id === id), "wrong-session");
  requireEvidence(foregroundPID(t) === owner.pid);
  initialization(bounded(log, info, 1024 * 1024), t.workspace.path, id);
  const path = join(root, "brain", id, ".system_generated/logs/transcript_full.jsonl");
  const st = fileInfo(path, t.started);
  const fingerprint = ({ id, log, database, info }) => digest([owner, t.pane, t.window, t.workspace,
    ...(t.edits ? [t.edits, t.testFile] : []),
    id, log, ...[database, info, st].map((s) => [s.dev, s.ino, s.birthtimeMs])]);
  const identity = fingerprint({ id, log, database, info });
  requireEvidence(!accepted || accepted.identity === identity);
  const text = bounded(path, st, 4 * 1024 * 1024);
  if (accepted)
    requireEvidence(Number.isSafeInteger(accepted.length) && accepted.length > 0 &&
      accepted.length <= text.length && accepted.prefix === hash(text.slice(0, accepted.length)),
      "turn-changed");
  const message = transcript(t, text, status === "done", applied);
  // File reads and Git queries can span a takeover or a new permission grant.
  if (status === "done") {
    requireEvidence(isDeepStrictEqual(live(t, applied), { ...owner, status, sessions }));
    requireEvidence(fingerprint(files(owner.pid, t.started)) === identity && foregroundPID(t) === owner.pid);
  }
  if (wait) requireEvidence(processIdentity(t, owner.pid) === wait.identity, "permission-interrupted");
  requireEvidence(workerWindow(t, rexSession(t.session)) === t.window,
    wait ? "permission-interrupted" : "receipt-mismatch");
  requireEvidence(lstatSync(log).ctimeMs === info.ctimeMs && lstatSync(path).ctimeMs === st.ctimeMs,
    "record-incomplete");
  const original = Object.fromEntries(Object.entries(t).filter(([key, value]) =>
    key !== "recheck" && value !== undefined));
  requireEvidence(isDeepStrictEqual(worker(t.id), original) && bindingID() === t.binding &&
    !read(t.id + ".intent") && !workerDecision(t), "inactive");
  const proof = hash(text);
  return {
    accepted: { id, pid: owner.pid, identity, prefix: proof, length: text.length },
    // Restoring the same bytes after an extra user turn still changes ctime.
    proof: digest([proof, st.ctimeMs, st.mtimeMs]),
    message,
  };
}
