import {
  accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { validateEdits } from "./development.mjs";
import { hash, preset, provider, readPath, sameInput, sameRequest } from "./dst-guard.mjs";
import { parseEvent } from "./headless.mjs";
import { block, run, uuid } from "./runtime.mjs";
import { rexSession, workerWindow } from "./worker-label.mjs";
import { checkWorkspace, checkWorkspaceLocation } from "./workspace.mjs";
import { bindingID, read, worker, workerDecision } from "./worker-state.mjs";
import { WorkerFailure } from "./worker-failure.mjs";

const tui = "@deepseek-harness-tui/dsh-tui";
const base = "@deepseek-ai/dsh-base";
const profileManifest = JSON.stringify({
  private: true, name: "dsh-profile-dsh-tui", dependencies: { [tui]: "0.22.2" },
  dsh: { profile: { bundles: [base, tui] } },
});
const entry = fileURLToPath(import.meta.url);
const guard = new URL("./dst-guard.mjs", import.meta.url);
const homeFor = (t) => join(homedir(), ".workmux-callback", "dst-" + t.attempt);
const sandbox = "/usr/bin/sandbox-exec";
const protectLogin = '(version 1)(allow default)(deny file-write* (subpath (param "ROOT")))';

function requireFact(ok, code = "receipt-mismatch") {
  if (!ok) throw new WorkerFailure(code);
}

export function dstOptions(options, github) {
  if (!options.interactive && options.model === undefined && options.effort === undefined) return;
  if (github || !options.interactive || options.agent !== "dst" || !options["read-only"] ||
      options.edit !== undefined || options["test-file"] !== undefined)
    throw new Error("Use --interactive --agent dst --read-only for a local interactive Worker.");
  if (options.brief.trimEnd() !== options.brief || /[@\x00-\x08\x0b-\x1f\x7f]/.test(options.brief))
    throw new Error("Interactive dst cannot accept file mentions, control characters or trailing whitespace.");
  const { model = "deepseek-flash", effort = "max" } = options;
  if (!["deepseek-flash", "deepseek-v4-pro"].includes(model) ||
      !["off", "low", "high", "max"].includes(effort))
    throw new Error("Unsupported dst model or effort.");
  return { interactive: true, model, effort };
}

function installed(command) {
  const dir = process.env.PATH.split(":").find((p) => isAbsolute(p) && existsSync(join(p, command)));
  requireFact(dir, "engine-launch");
  return realpathSync(join(dir, command));
}

function packageFile(path) {
  const stat = lstatSync(path);
  requireFact(realpathSync(path) === path && stat.isFile() && stat.nlink === 1 &&
    [0, process.getuid()].includes(stat.uid) && !(stat.mode & 0o022), "engine-launch");
  return path;
}

function distribution(file, command, name, version, bin) {
  const root = dirname(dirname(file));
  requireFact(!file.startsWith(process.cwd() + sep) && file === join(root, bin), "engine-launch");
  accessSync(packageFile(file), constants.X_OK);
  const pkg = JSON.parse(readFileSync(packageFile(join(root, "package.json")), "utf8"));
  requireFact(pkg.name === name && pkg.version === version && join(root, pkg.bin[command]) === file,
    "engine-launch");
  return root;
}

function checkInstallation(dstFile, dshFile) {
  const launcher = distribution(dstFile, "dst", tui, "0.22.2", "bin/dsh-tui.js");
  const dsh = distribution(dshFile, "dsh", "@deepseek-ai/dsh", "0.4.0-rc.2", "lib/bin.js");
  // npm's global dst is a launcher. The executable bundle lives in the installed profile.
  const bundle = join(dshRoot(), "profiles/dsh-tui/node_modules", tui);
  checkBundle(bundle, tui, "0.22.2");
  checkBundle(join(dsh, "node_modules", base), base, "0.4.0-rc.2");
  return { launcher, dsh, bundle };
}

function checkBundle(root, name, version) {
  const pkg = JSON.parse(readFileSync(packageFile(join(root, "package.json")), "utf8"));
  requireFact(pkg.name === name && pkg.version === version &&
    isDeepStrictEqual(pkg.dsh?.bundle, { patch: "./cordis.patch.yml" }), "engine-launch");
  packageFile(join(root, "cordis.patch.yml"));
  if (name === tui) {
    requireFact(pkg.main === "lib/bundle/index.js" && pkg.exports?.["."]?.import === "./lib/bundle/index.js" &&
      pkg.bin?.dst === "./bin/dsh-tui.js", "engine-launch");
    packageFile(join(root, pkg.main));
    packageFile(join(root, pkg.bin.dst));
  }
}

function dshRoot() {
  const root = join(homedir(), ".dsh");
  requireFact(isAbsolute(root) && root !== process.cwd() && !root.startsWith(process.cwd() + sep),
    "unsafe-mode");
  privateDir(root);
  return root;
}

function credentials() {
  const path = join(dshRoot(), ".credentials.yaml");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  requireFact(process.platform === "darwin" && stat.isFile() && stat.nlink === 1 &&
    stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600, "unsafe-mode");
  accessSync(sandbox, constants.X_OK);
  return { id: "credentials", disabled: false, config: { path, watch: false } };
}

function overlay(t, home) {
  const { model, effort, promptHash } = t;
  const workspace = t.workspace.path;
  const plugin = pathToFileURL(join(home, "guard.mjs")).href;
  const permission = { sandbox: "read-only", approval: "never" };
  // Empty built-in presets prevent the launcher adding tools, including a persistent shell.
  const presets = [preset, "standard", "chat", "ptc", "minimal", "cordis"].map((id) => ({
    id: "preset-" + id, name: "@deepseek-ai/dsh-agent-preset",
    config: { id, plugins: id === preset
      ? [{ id: "workmux-reader", name: plugin, inject: ["tools", "workmuxDst"], config: { scoped: true } }] : [] },
  }));
  const login = credentials();
  return [
    ...(login ? [login] : []),
    ...[
      "hmr", "plugin-manager", "tool-plugin-manager", "agent-instructions", "skill-filesystem",
      "tool-bash", "tool-pwsh", "tool-fs", "tool-fs-search", "tool-jobs", "tool-skill",
      "tool-subagent", "tool-subagent-control", "tool-subagent-fork", "tool-agent-team",
      "tool-todo", "tool-goal", "tool-web", "mcp-resources", "session-environment",
      "session-log-deepseek", "session-title-llm", "dsh-tui-webserver", "dsh-tui-cordis-host-runner",
      "dsh-tui-agent-presets", "dsh-tui-agent-preset-registry",
    ].map((id) => ({ id, disabled: true })),
    { id: "sandbox-policy", config: { mode: "read-only", workspaceRoot: workspace } },
    { id: "approval", config: { policy: "never" } },
    { id: "permission", config: { defaultPreset: "read-only", presets: { "read-only": permission } } },
    { id: "tool-registry-native", config: { allow: ["read"] } },
    { id: "agent-preset-registry", disabled: false, config: { default: preset } },
    { id: "session-persistence-jsonl", config: { root: join(home, "sessions"), compression: "none" } },
    { id: "agent-default-model", config: { provider, model, reasoningEffort: effort } },
    { id: "llm-deepseek", config: {
      apiKeyEnv: "DEEPSEEK_API_KEY", reasoningEffort: effort, thinking: effort === "off" ? "disabled" : "enabled",
    } },
    { insert: [{ id: "workmux-guard", name: plugin, config: { scoped: false, promptHash, model, effort } }, ...presets] },
    { id: "dsh-tui", inject: [
      "workspaceRegistry", "agents", "tuiWorkspaces", "tuiScenes", "tuiPanels", "tuiDialogs",
      "tuiStatus", "tuiShortcuts", "tuiRenderers", "tuiThemes", "agentPresets", "permissionPresets",
      "workmuxDst",
    ], config: {
      backend: "dsh", provider, model, effort, workspace, preset, fullscreen: true,
      modes: [{ id: "default", plan: false, ...permission }], upstreamRetry: false,
    } },
  ];
}

function privateDir(path) {
  const stat = lstatSync(path);
  requireFact(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077) &&
    realpathSync(path) === path, "unsafe-mode");
}

function checkProject(path) {
  requireFact(isAbsolute(path) && realpathSync(path) === path &&
    !lstatSync(join(path, ".env"), { throwIfNoEntry: false }), "unsafe-mode");
}

export function dstRuntimeSupported() {
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  return typeof process.execve === "function" && (
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
  );
}

export function dstCommand(t, message) {
  try {
    requireFact(dstRuntimeSupported(), "engine-launch");
    const { launcher, dsh, bundle } = checkInstallation(installed("dst"), installed("dsh"));
    checkProject(t.workspace.path);
    const home = homeFor(t);
    const profile = join(home, "profiles/dsh-tui");
    const modules = join(profile, "node_modules");
    const patchPath = join(home, "readonly.json");
    requireFact(!home.startsWith(process.cwd() + sep), "unsafe-mode");
    mkdirSync(dirname(home), { recursive: true, mode: 0o700 });
    privateDir(dirname(home));
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(join(home, "sessions"), { mode: 0o700 });
    mkdirSync(join(home, "bin"), { mode: 0o700 });
    mkdirSync(join(modules, dirname(tui)), { recursive: true, mode: 0o700 });
    symlinkSync(process.execPath, join(home, "bin/node"));
    symlinkSync(join(dsh, "lib/bin.js"), join(home, "bin/dsh"));
    symlinkSync(bundle, join(modules, tui));
    const write = (file, data) => writeFileSync(file, data, { mode: 0o600, flag: "wx" });
    write(join(profile, "package.json"), profileManifest);
    write(join(home, "guard.mjs"), readFileSync(guard));
    const patchText = JSON.stringify(overlay(t, home));
    write(patchPath, patchText);
    return [
      "/usr/bin/env", "-u", "NODE_OPTIONS", "-u", "NODE_PATH", "-u", "NODE_COMPILE_CACHE",
      process.execPath, entry, hash(patchText), dsh, join(launcher, "bin/dsh-tui.js"),
      "--patch", patchPath, "--backend", "dsh", t.workspace.path, "--", message,
    ];
  } catch (error) {
    if (error instanceof WorkerFailure) throw error;
    throw new WorkerFailure("engine-launch");
  }
}

// Replace this bootstrap in-place so the Rex child remains the real launcher.
// Never copy the coordinator's environment, credentials or argv into the profile.
if (process.argv[1] === entry) {
  try {
    const [expected, dsh, launcher, ...args] = process.argv.slice(2);
    const home = dirname(args[1]);
    privateDir(dirname(home));
    checkProject(process.cwd());
    const { bundle } = checkInstallation(launcher, join(dsh, "lib/bin.js"));
    const profile = join(home, "profiles/dsh-tui");
    // Check all loader inputs again in the new pane, before any DSH import.
    // Neither a home overlay nor a package shadowing an installed plugin is safe.
    for (const [dir, names] of [
      [home, ["bin", "guard.mjs", "profiles", "readonly.json", "sessions"]],
      [join(home, "sessions"), []],
      [join(home, "bin"), ["dsh", "node"]],
      [join(home, "profiles"), ["dsh-tui"]],
      [profile, ["node_modules", "package.json"]],
      [join(profile, "node_modules"), [dirname(tui)]],
      [join(profile, "node_modules", dirname(tui)), ["dsh-tui"]],
    ]) {
      privateDir(dir);
      requireFact(isDeepStrictEqual(readdirSync(dir).sort(), names));
    }
    const patchText = privateFile(args[1], 32768);
    const login = credentials();
    requireFact(args[4] === process.cwd() && hash(patchText) === expected &&
      isDeepStrictEqual(JSON.parse(patchText).find((row) => row.id === "credentials"), login) &&
      realpathSync(join(home, "bin/dsh")) === join(dsh, "lib/bin.js") &&
      realpathSync(join(home, "bin/node")) === process.execPath &&
      privateFile(join(profile, "package.json")) === profileManifest &&
      privateFile(join(home, "guard.mjs"), 32768) === readFileSync(guard, "utf8") &&
      realpathSync(join(profile, "node_modules", tui)) === bundle);
    process.umask(0o077);
    // DSH may migrate a legacy login on load. The restriction follows the launcher and its children.
    const command = [process.execPath, launcher, ...args];
    if (login) command.unshift(sandbox, "-D", "ROOT=" + dirname(login.config.path), "-p", protectLogin);
    process.execve(command[0], command, {
      PATH: join(home, "bin") + ":/usr/bin:/bin", HOME: home, DSH_HOME: home,
      LANG: "en_US.UTF-8", TERM: "xterm-256color", DSH_TUI_PROGRAM_STATUS: "1",
      DSH_PERMISSION_MODE: "read-only", DSH_TUI_PRESET: preset, DSH_TELEMETRY_DISABLED: "1",
      DSH_TUI_SESSION_ROOT: join(home, "sessions"), DSH_TUI_HOST_ENTRY: "0",
      DSH_TUI_UPDATE_ENGINE: "0", DSH_TUI_UPDATE_LAUNCHER: "0",
      ...(!login && process.env.DEEPSEEK_API_KEY ? { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY } : {}),
    });
  } catch {
    process.stderr.write("Unconfirmed dst launch. Preserve this Worker.\n");
    process.exitCode = 1;
  }
}

function fileID(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

function fileVersion(stat) {
  return [fileID(stat), stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function privateRecord(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    requireFact(stat.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.getuid()) &&
      !(stat.mode & 0o077n), "unsafe-mode");
    requireFact(stat.size > 0n && stat.size <= limit, "record-incomplete");
    const bytes = Buffer.alloc(Number(stat.size));
    const version = fileVersion(stat);
    requireFact(readSync(fd, bytes) === bytes.length &&
      fileVersion(fstatSync(fd, { bigint: true })) === version &&
      fileVersion(lstatSync(file, { bigint: true })) === version, "record-incomplete");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text, file, identity: fileID(stat), version };
  } finally {
    closeSync(fd);
  }
}

function privateFile(file, limit = 4096) {
  return privateRecord(file, limit).text;
}

// DSH v4 stores an unprefixed UUID below a bounded, escaped project key.
function projectKey(path) {
  const slug = path.replace(/[/:\\]+/g, "-").replace(/[^a-zA-Z0-9._-]/g,
    (c) => "~" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")).replace(/^-+/, "");
  return "--" + (slug || "root").slice(0, 251) + "--";
}

function location(t, identity) {
  const target = { session: t.session, pane_id: t.pane };
  const rex = (...args) => run("rex", ["--autostart=false", "block", ...args]);
  requireFact(rex("ls", "-s", t.session, "--quiet", "--short=false").trim().split("\n").includes(t.pane));
  const info = JSON.parse(rex("inspect", "-s", t.session, t.pane, "--json"));
  requireFact(info.block.window_id === t.window);
  const { foreground, child } = block(target, "process");
  const records = block(target, "program_status").records.filter((r) => !r.id);
  const record = records[0];
  const pair = [identity.launcher, identity.pid];
  requireFact(pair.every((pid) => Number.isSafeInteger(pid) && pid > 1) && pair[0] !== pair[1] &&
    [foreground, child].every((p) => p?.user_id === process.getuid() &&
      p.cwd === t.workspace.path && ["node", "dsh", "dst", "dsh-tui"].includes(p.name)) &&
    child.pid === identity.launcher && pair.includes(foreground.pid) &&
    records.length === 1 && record.app === "dsh-tui" && pair.includes(record.owner?.pid) &&
    ["working", "done"].includes(record.state), "runner-unconfirmed");
  // A foreground process group may be reported by its leader. Recheck
  // the recorded dsh PID's live parent without collecting argv or tty text.
  const parent = run("ps", ["-p", String(identity.pid), "-o", "ppid=,uid="]).trim().split(/\s+/);
  requireFact(isDeepStrictEqual(parent, [String(child.pid), String(process.getuid())]), "runner-unconfirmed");
  return { state: record.state, foreground: foreground.pid, owner: record.owner.pid };
}

function sessionLog(t, home, id) {
  const root = join(home, "sessions");
  const key = projectKey(t.workspace.path);
  const project = join(root, key);
  const dir = join(project, id);
  for (const path of [root, project, dir]) privateDir(path);
  requireFact(isDeepStrictEqual(readdirSync(root), [key]) && isDeepStrictEqual(readdirSync(project), [id]) &&
    readdirSync(dir).every((name) => name === "session.v4.jsonl" || name === "session.lock"),
  "turn-changed");
  const record = privateRecord(join(dir, "session.v4.jsonl"), 4 * 1024 * 1024);
  requireFact(record.text.endsWith("\n"), "record-incomplete");
  return record;
}

function reply(t, data) {
  const { message, stream } = data;
  requireFact(!data.interrupted && message.role === "assistant" && message.source.kind === "model" &&
    message.source.provider === provider && message.source.model === t.model &&
    Array.isArray(message.content) && message.content.length && Array.isArray(stream), "invalid-final");
  const blocks = [];
  const started = new Map();
  for (const part of stream) {
    if (part.type === "chunk") {
      const chunk = part.chunk;
      if (chunk.type === "block-start") {
        requireFact(Number.isSafeInteger(chunk.index) && chunk.index >= 0 &&
          chunk.index < message.content.length && !started.has(chunk.index), "invalid-final");
        started.set(chunk.index, { type: chunk.blockType, parts: [] });
      } else if (chunk.type === "block-end") {
        const current = started.get(chunk.index);
        const block = chunk.block;
        const value = block.type === "tool-call" ? block.arguments : block.text;
        requireFact(current && current.type === block.type && !blocks[chunk.index] &&
          current.parts.join("") === value, "invalid-final");
        blocks[chunk.index] = block;
      } else if (chunk.type === "finish") requireFact(part === stream.at(-1), "invalid-final");
      else requireFact(chunk.type === "usage", "invalid-final");
    } else {
      const current = started.get(part.index);
      requireFact(current && !blocks[part.index] && part.type === current.type + "-chunks", "invalid-final");
      const tool = current.type === "tool-call";
      if (tool) {
        const call = message.content[part.index];
        requireFact(part.id === call.id && (part.name === undefined || part.name === call.name), "tool-mismatch");
      }
      const pieces = tool ? part.args : part.texts;
      requireFact(Array.isArray(pieces) && pieces.length && pieces.every((s) => typeof s === "string") &&
        Array.isArray(part.dt) && part.dt.length === pieces.length - 1, "invalid-final");
      current.parts.push(pieces.join(""));
    }
  }
  requireFact(isDeepStrictEqual(blocks, message.content), "invalid-final");
  const calls = blocks.filter((b) => b.type === "tool-call");
  const finish = stream.at(-1)?.chunk;
  requireFact(finish?.type === "finish" && finish.reason.kind === (calls.length ? "tool-calls" : "stop") &&
    blocks.every((b) => b.type === "tool-call" ||
      (["text", "reasoning"].includes(b.type) && typeof b.text === "string")), "invalid-final");
  return { calls, text: blocks.filter((b) => b.type === "text").map((b) => b.text).join("") };
}

// The enqueue and claim precede the admitted user message. Later steps can
// reuse the first request header, but a changed route or tool set cannot.
export function dstTurn(t, id, text, originals) {
  const [meta, ...events] = text.slice(0, -1).split("\n").map(parseEvent);
  const now = Date.now();
  requireFact(meta.type === "session" && meta.version === 4 && meta.id === id &&
    Number.isSafeInteger(meta.createdAt) && meta.createdAt >= t.started && meta.createdAt <= now &&
    meta.cwd === t.workspace.path && meta.isSeeded === false && meta.delegationDepth === 0 &&
    meta.parentSession === undefined && meta.origin === undefined && meta.agentPreset === preset);
  let input, target, claimed, started, admitted, header, context, answer, done;
  let step = 0, open = false, snapshot = false;
  const pending = new Map();
  const seen = new Set();
  const unread = new Set(t.edits);
  const permission = new Map([
    ["permission/preset", { preset: "read-only" }],
    ["sandbox/mode", { mode: "read-only" }],
    ["approval/policy", { policy: "never" }],
  ]);
  for (const [index, event] of events.entries()) {
    const { type, data, time, seq, surfaceOp } = event;
    requireFact(!done && seq === index && Number.isSafeInteger(time) && time >= meta.createdAt &&
      time <= now && data && typeof data === "object", "turn-changed");
    if (data.turn !== undefined) requireFact(data.turn === 1, "turn-changed");
    if (permission.has(type)) {
      requireFact(!started && isDeepStrictEqual(data, permission.get(type)), "unsafe-mode");
      permission.delete(type);
      continue;
    }
    const active = open && data.turn === 1 && data.step === step;
    switch (type) {
      case "model/selection":
        requireFact(!header && data.provider === provider && data.model === t.model &&
          (data.reasoningEffort === undefined || data.reasoningEffort === t.effort));
        break;
      case "session/title":
        break;
      case "agent/inbox/spliced":
        requireFact(!step && data.start === 0 && data.outcome === undefined, "turn-changed");
        if (!input) {
          requireFact(!started && ["next-turn", "next-step"].includes(data.target) &&
            data.removedCount === undefined && data.inserted.length === 1 && sameInput(t, data.inserted[0]));
          target = data.target;
          input = data.inserted[0];
        } else {
          requireFact(started && !claimed && data.target === target && data.removedCount === 1 &&
            data.inserted.length === 0, "turn-changed");
          claimed = true;
        }
        break;
      case "turn/start":
        requireFact(!started && data.turn === 1 && input && !permission.size, "missing-start");
        started = true;
        break;
      case "step/start":
        requireFact(started && claimed && !open && data.turn === 1 && data.step === step + 1 &&
          (!step || answer?.calls.length), "turn-changed");
        step++;
        open = true;
        snapshot = false;
        answer = undefined;
        break;
      case "system/message":
        requireFact(active && !answer && surfaceOp === "append" && data.message.role === "system");
        break;
      case "user/message":
        requireFact(open && !answer && surfaceOp === "append" && data.role === "user", "turn-changed");
        if (data.source.kind === "runtime-context") {
          requireFact(!snapshot && data.source.form === "snapshot" && Array.isArray(data.source.sections) &&
            data.content.length === 1 && data.content[0].type === "text" &&
            data.content[0].text.startsWith("<system-reminder>") &&
            data.content[0].text.endsWith("</system-reminder>"), "turn-changed");
          snapshot = true;
          break;
        }
        requireFact(step === 1 && !admitted && !header && isDeepStrictEqual(data, input) &&
          sameInput(t, data), "turn-changed");
        admitted = true;
        break;
      case "request/header":
        requireFact(open && !answer && admitted &&
          sameRequest(t, data.header?.config, data.header?.tools), "unsafe-mode");
        if (header) {
          // DSH can promote the resolved effort to an explicit selection after a tool step.
          const { adapterDefaults, ...expected } = header;
          const { reasoningEffort, ...remaining } = adapterDefaults ?? {};
          requireFact(step > 1 && context && reasoningEffort === true, "unsafe-mode");
          if (Object.keys(remaining).length) expected.adapterDefaults = remaining;
          requireFact(isDeepStrictEqual(data, { reason: "change", header: expected }), "unsafe-mode");
        } else requireFact(step === 1 && data.reason === "initial", "unsafe-mode");
        header = data.header;
        break;
      case "request/context":
        requireFact(header && !context && open && !answer && data.provider === provider &&
          data.model === t.model);
        context = true;
        break;
      case "assistant/message":
        requireFact(active && context && !answer && surfaceOp === "append", "invalid-final");
        answer = reply(t, data);
        for (const call of answer.calls) {
          requireFact(call.name === "read" && typeof call.id === "string" && call.id &&
            !seen.has(call.id) && typeof call.arguments === "string", "tool-denied");
          const path = readPath(parseEvent(call.arguments));
          seen.add(call.id);
          pending.set(call.id, { call, path });
        }
        break;
      case "tool/call": {
        const item = pending.get(data.callId);
        requireFact(active && item && item.seq === undefined && data.name === item.call.name &&
          data.arguments === item.call.arguments, "tool-mismatch");
        item.seq = seq;
        break;
      }
      case "tool/result": {
        const m = data.message;
        const item = pending.get(m.toolCallId);
        requireFact(active && item?.seq !== undefined && surfaceOp === "append" &&
          isDeepStrictEqual(event.sourceEventSeqs, [item.seq]) && m.role === "tool" &&
          m.source.kind === "tool" && m.source.callId === m.toolCallId, "tool-mismatch");
        requireFact(!m.isError && !data.error && m.content?.length === 1 &&
          m.content[0].type === "text" && typeof m.content[0].text === "string", "tool-failed");
        if (originals?.has(item.path))
          requireFact(originals.get(item.path) === m.content[0].text, "tool-mismatch");
        unread.delete(item.path);
        pending.delete(m.toolCallId);
        break;
      }
      case "step/end":
        requireFact(active && answer && !pending.size, "tool-incomplete");
        open = false;
        break;
      case "turn/end":
        requireFact(!open && data.turn === 1 && data.reason.kind === "completed" &&
          answer?.calls.length === 0 && answer.text, "missing-final");
        requireFact(!unread.size, "tool-incomplete");
        done = true;
        break;
      default:
        throw new WorkerFailure("unexpected-event");
    }
  }
  requireFact(context, "receipt-missing");
  return done ? answer.text : undefined;
}

export function dstReceipt(t, progress, applied = false) {
  if (t.edits !== undefined) validateEdits(t.edits, t.testFile);
  requireFact(applied === false || (applied === true && t.edits && progress.accepted));
  requireFact(t.interactive === true && t.agent === "dst" && t.sandbox === "read-only" &&
    !t.edit && !t.prReview && (t.edits || t.testFile === undefined) &&
    t.workspace.name === "wm-" + t.id && uuid.test(t.attempt) &&
    /^window:[a-f0-9-]{36}$/.test(t.window) && /^block:[a-f0-9-]{36}$/.test(t.pane) &&
    /^session:[a-f0-9-]{36}$/.test(t.session) && t.stage === "registration");
  const home = homeFor(t);
  privateDir(dirname(home));
  privateDir(home);
  requireFact(privateFile(join(home, "profiles/dsh-tui/package.json")) === profileManifest &&
    privateFile(join(home, "readonly.json"), 32768) === JSON.stringify(overlay(t, home)) &&
    privateFile(join(home, "guard.mjs"), 32768) === readFileSync(guard, "utf8"), "unsafe-mode");
  const marker = join(home, "request.json");
  requireFact(lstatSync(marker, { throwIfNoEntry: false }), "receipt-missing");
  const { id, pid, launcher, promptHash } = JSON.parse(privateFile(marker));
  const identity = { id, pid, launcher, promptHash };
  requireFact(typeof identity.id === "string" && uuid.test(identity.id) && identity.promptHash === t.promptHash);
  // The read tool decodes UTF-8 without the BOM. Compare against dispatch bytes even after edits.
  const originals = new Map(t.edits?.map((file) => [
    file, run("git", ["cat-file", "blob", t.workspace.sha + ":" + file]).replace(/^\uFEFF/, ""),
  ]));
  // Finish Git checks before rechecking the live process and input.
  requireFact(run("git", ["rev-parse", "HEAD"]).trim() === t.workspace.sha, "workspace-changed");
  // The local executor checks exact applied changes and the test file with interactiveSnapshot.
  if (applied) checkWorkspaceLocation(t);
  else checkWorkspace(t, t.workspace.sha);
  checkProject(t.workspace.path);
  const { state, ...processes } = location(t, identity);
  requireFact(workerWindow(t, rexSession(t.session)) === t.window);
  const { text, file, identity: logID, version } = sessionLog(t, home, identity.id);
  const message = dstTurn(t, identity.id, text, originals);
  const accepted = { ...identity, ...processes, turn: 1, pane: t.pane, window: t.window };
  if (t.edits) accepted.scope = hash(JSON.stringify([t.workspace, t.edits, t.testFile, logID]));
  if (progress.accepted) {
    const { length, prefix, ...previous } = progress.accepted;
    requireFact(isDeepStrictEqual(previous, accepted) && text.length >= length &&
      hash(text.slice(0, length)) === prefix, "turn-changed");
  }
  // Running prefixes may grow in place. A proposal also pins the final file version,
  // so restoring the old bytes and mtime cannot authorize application after another input.
  const prefix = hash(text);
  const proof = t.edits ? hash(prefix + ":" + version) : prefix;
  if (applied) requireFact(state === "done" && message && proof === progress.proof, "turn-changed");
  // A repeated dispatch adds only a transient recheck timestamp to its in-memory reservation.
  const reservation = Object.fromEntries(Object.entries(t).filter(([key, value]) =>
    key !== "recheck" && value !== undefined));
  requireFact(isDeepStrictEqual(worker(t.id), reservation) && bindingID() === t.binding &&
    !read(t.id + ".intent") && !workerDecision(t), "inactive");
  requireFact(fileVersion(lstatSync(file, { bigint: true })) === version, "turn-changed");
  return {
    accepted: { ...accepted, length: text.length, prefix }, proof, state,
    message: state === "done" ? message : undefined,
  };
}
