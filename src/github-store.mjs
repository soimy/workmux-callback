import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inbox, uuid } from "./runtime.mjs";
import { validHead } from "./github-api.mjs";
import { checkInbox } from "./tickets.mjs";

export const storePath = join(inbox, "github.sqlite");

export function checkStore(create = false) {
  const path = storePath;
  checkInbox(create);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (!stat && !suffix) {
      if (!create) throw new Error("No GitHub subscription.");
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    }
    if (
      stat &&
      (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.mode & 0o077)
    )
      throw new Error("Expected a private GitHub state file.");
  }
}

export function taskRecord(row) {
  try {
    const task = JSON.parse(row.data);
    if (uuid.test(row.id) && task.id === row.id && task.number === row.number) return task;
  } catch {
    // JSON parse errors may contain parts of the saved task.
  }
  throw new Error("Invalid GitHub task record.");
}

export function lookup(db, id, history = false) {
  if (uuid.test(id)) {
    const row = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
    if (row) return { t: taskRecord(row) };
    if (history) {
      const past = db.prepare(`SELECT h.* FROM task_history h WHERE h.id=? AND
        (EXISTS (SELECT 1 FROM tasks WHERE number=h.number AND id=h.successor) OR
         EXISTS (SELECT 1 FROM task_history WHERE number=h.number AND id=h.successor))`).get(id);
      if (past && uuid.test(past.successor) && past.successor !== id)
        return { t: taskRecord(past), superseded: true };
    }
  }
  throw new Error("Unknown or superseded GitHub task.");
}

// Read the committed dispatch, never a task description or a claimed report field.
// The reservation survives a lost window response and rollback of the launch transaction.
export function reviewCommits(task) {
  if (
    !uuid.test(task.id) ||
    !uuid.test(task.attempt) ||
    task.agent !== "codex" ||
    task.sandbox !== "read-only" ||
    task.workspace.name ||
    task.workspace.path !== process.cwd()
  )
    return;
  checkStore();
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(storePath, { readOnly: true });
  try {
    if (subscription(db).thread !== task.thread) return;
    const row = db.prepare("SELECT * FROM tasks WHERE id=?").get(task.id);
    if (row) return storedReviewCommits(task, taskRecord(row));
  } finally {
    db.close();
  }
}

// A historical reservation can corroborate the end of a turn, never authorize review.
export function storedReviewCommits(task, { id, kind, action, head, worker }) {
  const refs = worker?.review;
  if (
    task.agent === "codex" &&
    task.sandbox === "read-only" &&
    !task.workspace.name &&
    task.workspace.path === process.cwd() &&
    id === task.id &&
    kind === "pr" &&
    action === "review" &&
    worker?.id === id &&
    worker.attempt === task.attempt &&
    worker.sandbox === task.sandbox &&
    refs &&
    refs.promptHash === task.promptHash &&
    validHead(head) &&
    refs.head === head &&
    validHead(refs.base) &&
    refs.base === task.workspace.sha
  )
    return [refs.base, head];
}

export function load(db, key) {
  const row = db.prepare("SELECT value FROM settings WHERE key=?").get(key);
  return row && JSON.parse(row.value);
}
export function save(db, key, value) {
  db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run(key, JSON.stringify(value));
}
export function atomic(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function subscription(db) {
  const sub = load(db, "subscription");
  if (!sub || sub.root !== process.cwd())
    throw new Error("No matching GitHub subscription for this checkout.");
  return sub;
}

export function active(db, sub) {
  const current = subscription(db);
  return current.status === "active" && current.version === sub.version;
}
