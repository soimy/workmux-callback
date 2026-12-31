import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { linkSync, rmSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inbox, uuid } from "./runtime.mjs";
import { lock, requireCoordinator, running } from "./tickets.mjs";
import { loadPolicy, operator, writePolicy } from "./local-policy.mjs";

export const local = /^[a-z][a-z0-9-]{0,27}$/;
const file = (key) => join(inbox, key);
export function read(key) {
  let stat = lstatSync(file(key), { throwIfNoEntry: false });
  // A concurrent rename can leave lstat looking at the unlinked old inode.
  // Only .worker reservations also wait for the publisher to drop its staging link.
  const transient = () => stat?.nlink === 0 || (stat?.nlink === 2 && key.endsWith(".worker"));
  if (transient()) {
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const until = performance.now() + 2000;
    while (transient() && performance.now() < until) {
      Atomics.wait(pause, 0, 0, 10);
      stat = lstatSync(file(key), { throwIfNoEntry: false });
    }
  }
  if (!stat) return;
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.mode & 0o077)
    throw new Error("Unsafe Worker state.");
  const text = readFileSync(file(key), "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid Worker state.");
  }
}

export function save(key, value, exclusive = false) {
  const path = file(randomUUID() + ".tmp");
  writeFileSync(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  if (!exclusive) return renameSync(path, file(key));
  try {
    linkSync(path, file(key));
  } finally {
    rmSync(path);
  }
}

export function bindingID() {
  const stat = lstatSync(file("coordinator.json"), { bigint: true });
  return stat.ino + "-" + stat.birthtimeNs;
}

export function listener(session) {
  const live = read("worker-listener");
  if (live?.session === session && running() && String(live.pid) === readFileSync(lock, "utf8"))
    return live;
}

export function worker(id) {
  if (!local.test(id) && !uuid.test(id)) throw new Error("Invalid Worker task ID.");
  const task = read(id + ".worker");
  if (task && (task.id !== id || !uuid.test(task.attempt)))
    throw new Error("Invalid Worker reservation.");
  return task;
}

export function workerDecision(t) {
  const decision = read(t.id + ".decision");
  if (decision && decision.attempt !== t.attempt) throw new Error("Mismatched Worker decision.");
  return decision;
}

// Normal receipt collection stops at any decision. A post-verification read
// must still see the exact completion that triggered the cleanup check.
export function receiptCurrent(t, verified) {
  const actual = workerDecision(t);
  return !read(t.id + ".intent") && (verified === undefined
    ? actual === undefined
    : verified?.state === "completed" && isDeepStrictEqual(actual, verified));
}

const validEngines = (ids) => Array.isArray(ids) && ids.length > 0 &&
  new Set(ids).size === ids.length && ids.every((id) => id === "agy" || id === "dst");

// Replacing a policy never enrolls earlier attempts, even after a disable/enable cycle.
export function workerPolicy(task) {
  try {
    const p = loadPolicy(".workers");
    if (
      p &&
      uuid.test(p.id) &&
      (!task || task.policy === p.id) &&
      p.binding === bindingID() &&
      p.thread === requireCoordinator(task?.thread) &&
      typeof p.review === "boolean" &&
      (p.handoff === undefined || p.handoff === true) &&
      typeof p.cleanup === "boolean" &&
      (p.retire === undefined || (p.cleanup && p.retire === true)) &&
      (p.include === undefined || (p.cleanup && validEngines(p.include))) &&
      Number.isInteger(p.delay) &&
      p.delay >= 1 &&
      p.delay <= 86400
    )
      return p;
  } catch {
    // An unavailable or invalid policy leaves only the original notification route.
  }
}

export function configureWorker(action, options) {
  if (action !== "policy") operator();
  if (action === "disable") writePolicy(".workers");
  if (action === "enable") {
    if (!uuid.test(requireCoordinator())) throw new Error("Automation requires a Codex coordinator.");
    const review = !!options["auto-review"];
    const handoff = options["short-handoff"];
    const cleanup = !!options["auto-cleanup"];
    const retire = options["auto-retire"];
    if (retire && !cleanup) throw new Error("Use --auto-retire only with --auto-cleanup.");
    const include = options.include?.split(",");
    if (include && (!cleanup || !validEngines(include)))
      throw new Error("Use --include agy,dst only with --auto-cleanup.");
    const delay = options.delay ?? "60";
    if (
      (!review && !cleanup && !handoff) ||
      (!cleanup && options.delay !== undefined) ||
      !/^[1-9]\d{0,4}$/.test(delay) ||
      Number(delay) > 86400
    )
      throw new Error(
        "Select --short-handoff, --auto-review or --auto-cleanup with an optional delay of 1–86400 seconds.",
      );
    writePolicy(".workers", {
      id: randomUUID(),
      thread: requireCoordinator(),
      binding: bindingID(),
      review,
      handoff,
      cleanup,
      retire,
      include,
      delay: Number(delay),
    });
  }
  const p = workerPolicy();
  return p
    ? { enabled: true, review: p.review, cleanup: p.cleanup, delay: p.delay, include: p.include, retire: p.retire, handoff: p.handoff }
    : { enabled: false };
}
