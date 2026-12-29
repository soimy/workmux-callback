import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inbox, log, run, uuid } from "./runtime.mjs";
import { sensitive } from "./prompt.mjs";

export const lock = join(inbox, "listener.pid");

// Keep the coordinator's reply path writable in a workspace-only Codex sandbox.
function checkDirectory(create) {
  for (const dir of [".local", inbox]) {
    if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (dir === inbox && stat.mode & 0o077)) {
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

export function acquire() {
  checkDirectory(true);
  if (run("git", ["ls-files", "--", inbox]))
    throw new Error("Callback directory contains tracked files.");
  const ignore = join(inbox, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
  if (!lstatSync(ignore).isFile() || readFileSync(ignore, "utf8").trim() !== "*") {
    throw new Error("Expected the callback directory's .gitignore to contain only *.");
  }
  if (running()) throw new Error("Listener already running. Stop it with Ctrl+C before rebinding.");
  if (existsSync(lock)) rmSync(lock);
  writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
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
    ticket.thread !== process.env.CODEX_THREAD_ID ||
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
  const ack = join(inbox, id + ".ack");
  for (let i = 0; i < 80; i++) {
    await delay(100);
    if (existsSync(ack)) {
      log(readFileSync(ack, "utf8"));
      rmSync(ack, { force: true });
      return;
    }
  }
  throw new Error("Delivery unconfirmed or question closed. Do not retry a keypress.");
}
