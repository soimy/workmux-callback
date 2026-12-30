import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inbox, log, run, uuid } from "./runtime.mjs";
import { program, validSession } from "./headless.mjs";
import { sensitive } from "./prompt.mjs";

export const lock = join(inbox, "listener.pid");
const binding = join(inbox, "coordinator.json");
export const codexHome = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));

// Keep the coordinator's reply path writable in a workspace-only Codex sandbox.
function checkDirectory(create) {
  for (const dir of [".local", inbox]) {
    if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (dir === inbox && (stat.uid !== process.getuid() || stat.mode & 0o077))
    ) {
      throw new Error("Expected a private callback directory without symlinks.");
    }
  }
}

export function running() {
  if (!existsSync(lock)) return false;
  checkDirectory(false);
  if (!lstatSync(lock).isFile()) throw new Error("Invalid listener lock.");
  const pid = Number(readFileSync(lock, "utf8"));
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid listener PID.");
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    throw err;
  }
}

export function checkInbox(create = false) {
  checkDirectory(create);
  if (run("git", ["ls-files", "--", inbox]))
    throw new Error("Callback directory contains tracked files.");
  const ignore = join(inbox, ".gitignore");
  if (create && !existsSync(ignore)) writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
  if (!lstatSync(ignore).isFile() || readFileSync(ignore, "utf8").trim() !== "*") {
    throw new Error("Expected the callback directory's .gitignore to contain only *.");
  }
}

export function acquire() {
  checkInbox(true);
  // Serialize stale-PID removal so a contender cannot unlink a fresh listener's lock.
  const guard = lock + ".reclaim";
  writeFileSync(guard, "", { mode: 0o600, flag: "wx" });
  try {
    if (running())
      throw new Error("Listener already running. Stop it with Ctrl+C before rebinding.");
    rmSync(lock, { force: true });
    writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
  } finally {
    rmSync(guard, { force: true });
  }
}

function agentHome(agent) {
  if (agent === "dst") return resolve(process.env.DSH_HOME || join(homedir(), ".dsh"));
  return join(homedir(), ".gemini");
}

export function coordinator() {
  const stat = lstatSync(binding, { throwIfNoEntry: false });
  if (!stat) return;
  checkDirectory(false);
  if (
    !stat.isFile() ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid() ||
    run("git", ["ls-files", "--", inbox])
  )
    throw new Error("Expected a private, untracked coordinator binding.");
  let saved;
  try {
    saved = JSON.parse(readFileSync(binding, "utf8"));
  } catch {
    throw new Error("Invalid coordinator binding.");
  }
  if (saved?.agent !== undefined) {
    if (
      saved.repo !== process.cwd() ||
      saved.home !== agentHome(saved.agent) ||
      !validSession(saved.agent, saved.thread)
    )
      throw new Error("Invalid coordinator binding or different checkout/agent home.");
    return saved.agent + ":" + saved.thread;
  }
  if (
    typeof saved?.thread !== "string" ||
    !uuid.test(saved.thread) ||
    saved.repo !== process.cwd() ||
    saved.codexHome !== codexHome
  )
    throw new Error("Invalid coordinator binding or different checkout/CODEX_HOME.");
  return saved.thread;
}

export function requireCoordinator(expected) {
  const thread = coordinator();
  if (!thread) throw new Error("No coordinator. Run bind from the main Codex conversation first.");
  if (expected !== undefined && expected.toLowerCase() !== thread)
    throw new Error("Wrong coordinator. Stop the listener and use rebind to change it.");
  return thread;
}

export function bind(thread, replace, agent = "codex") {
  program(agent);
  if (
    agent === "codex"
      ? !uuid.test(thread)
      : !validSession(agent, thread) || thread !== thread.toLowerCase()
  )
    throw new Error("Pass --thread UUID (dst uses session-UUID) or bind inside Codex.");
  thread = thread.toLowerCase();
  const identity = agent === "codex" ? thread : agent + ":" + thread;
  const target =
    agent === "codex" ? { codexHome, thread } : { agent, home: agentHome(agent), thread };
  acquire();
  try {
    const previous = coordinator();
    if (previous === identity) return;
    if (previous && !replace)
      throw new Error("Coordinator already bound. Use rebind to change it.");
    if (!previous && replace) throw new Error("No coordinator. Use bind first.");
    const temp = join(inbox, randomUUID() + ".tmp");
    writeFileSync(temp, JSON.stringify({ repo: process.cwd(), ...target }), {
      flag: "wx",
      mode: 0o600,
    });
    try {
      renameSync(temp, binding);
    } finally {
      rmSync(temp, { force: true });
    }
  } finally {
    rmSync(lock, { force: true });
  }
}

export function validAdvice(advice) {
  return (
    typeof advice === "string" &&
    !!advice.trim() &&
    advice.length <= 180 &&
    !/[\r\n]/.test(advice) &&
    !sensitive.test(advice)
  );
}

export async function submit(id, advice, choice) {
  if (!uuid.test(id) || !validAdvice(advice)) {
    throw new Error("Expected a ticket and short, non-sensitive advice.");
  }
  checkDirectory(false);
  const file = join(inbox, id + ".json");
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("Ticket is closed.");
  const ticket = JSON.parse(readFileSync(file, "utf8"));
  if (
    !uuid.test(ticket.thread) ||
    ticket.thread !== process.env.CODEX_THREAD_ID?.toLowerCase() ||
    ticket.kind === "done" ||
    !Number.isFinite(ticket.expires) ||
    Date.now() >= ticket.expires
  ) {
    throw new Error("Expired ticket or wrong coordinator.");
  }
  if (
    choice !== undefined &&
    (!/^[1-9]$/.test(choice) ||
      ticket.kind !== "question" ||
      Number(choice) !== ticket.allowedChoice)
  )
    throw new Error("Option was not offered for this ticket.");
  writeFileSync(join(inbox, id + ".reply"), JSON.stringify({ advice, choice }), {
    mode: 0o600,
    flag: "wx",
  });
  log(await receipt(id));
}

export async function collect(id) {
  if (!uuid.test(id) || !uuid.test(process.env.CODEX_THREAD_ID))
    throw new Error("Expected a batch and coordinator.");
  const thread = requireCoordinator(process.env.CODEX_THREAD_ID);
  const wake = join(inbox, id + ".wake");
  if (
    !lstatSync(lock, { throwIfNoEntry: false })?.isFile() ||
    !lstatSync(wake, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(wake, "utf8") !== `${readFileSync(lock, "utf8")} ${thread}`
  )
    return [];
  const request = join(inbox, id + ".request");
  writeFileSync(request, "", { mode: 0o600, flag: "wx" });
  try {
    const items = JSON.parse(await receipt(id));
    return items.filter((item) => item.expires > Date.now());
  } finally {
    rmSync(request, { force: true });
  }
}

async function receipt(id) {
  const ack = join(inbox, id + ".ack");
  for (let i = 0; i < 80; i++) {
    await delay(100);
    if (lstatSync(ack, { throwIfNoEntry: false })?.isFile()) {
      const result = readFileSync(ack, "utf8");
      rmSync(ack, { force: true });
      return result;
    }
  }
  throw new Error("Delivery unconfirmed or question closed. Do not retry a keypress.");
}
