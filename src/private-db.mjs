import { lstatSync, writeFileSync } from "node:fs";
import { checkInbox } from "./tickets.mjs";

export function checkDatabase(path, create, kind) {
  checkInbox(create);
  checkDatabaseFiles(path, create, kind);
}

export function checkDatabaseFiles(path, create, kind) {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (!stat && !suffix) {
      if (!create) throw new Error(kind === "GitHub" ? "No GitHub subscription." : "No Worker plans.");
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    }
    if (
      stat &&
      (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.mode & 0o077)
    )
      throw new Error(`Expected a private ${kind} state file.`);
  }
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
