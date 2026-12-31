import { closeSync, openSync, readSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const counters = () => ({ calls: 0, uncached: 0, output: 0 });
const count = n => Number.isSafeInteger(n) && n >= 0;

function add(target, row) {
  target.calls++;
  target.uncached += row.input - row.cached;
  target.output += row.output;
  if (![target.uncached, target.output].every(count)) throw new Error("Usage overflow.");
}

function classify(batch, start) {
  if (!batch || !count(start) || !count(batch.sent) || start < batch.sent ||
      !count(batch.expires) || batch.expires <= batch.sent ||
      (batch.ack !== null && (!count(batch.ack) || batch.ack < batch.sent))) return "unknown";
  if (batch.ack !== null && batch.ack <= start) return "late";
  return start >= batch.expires ? "expired" : "valid";
}

function unique(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const id = key(row);
    if (result.has(id) && !isDeepStrictEqual(result.get(id), row))
      throw new Error("Conflicting usage records.");
    result.set(id, row);
  }
  return result;
}

// Input is a closed, normalized export. Refuse WAL snapshots before SQLite can create sidecars.
export function replayUsage(file) {
  const header = Buffer.alloc(20);
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, header) !== header.length || header[18] !== 1 || header[19] !== 1)
      throw new Error("Expected a rollback-journal SQLite export.");
  } finally {
    closeSync(fd);
  }
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const key = r => JSON.stringify([r.thread, r.turn]);
    const turns = unique(db.prepare("SELECT thread,turn,role,started,batch FROM turns").iterate(), key);
    const batches = unique(db.prepare("SELECT id,sent,ack,expires FROM callbacks").iterate(), r => r.id);
    const stats = { coordinator: counters(), worker: counters(), total: counters(),
      unmatched: counters(), progress: 0, incomplete: 0, missingTurns: 0, callbacks: {} };
    for (const type of ["late", "expired", "valid", "unknown"])
      stats.callbacks[type] = { turns: 0, ...counters() };
    for (const t of turns.values()) {
      if (t.role === "progress") {
        t.role = "coordinator";
        t.progress = true;
      }
      if (t.role === "coordinator" && t.batch !== null) {
        t.bucket = stats.callbacks[classify(batches.get(t.batch), t.started)];
        t.bucket.turns++;
      }
    }
    const rows = db.prepare("SELECT thread,turn,response,input,cached,output FROM token_usage_record");
    const responses = unique(rows.iterate(), row => row.response ?? Symbol());
    for (const row of responses.values()) {
      if (typeof row.response !== "string" || !row.response ||
          ![row.input, row.cached, row.output].every(count) || row.input < row.cached) {
        stats.incomplete++;
        continue;
      }
      const t = row.thread && row.turn !== null && turns.get(key(row));
      if (!t || !["coordinator", "worker"].includes(t.role)) {
        add(stats.unmatched, row);
        continue;
      }
      if (t.progress) stats.progress++;
      t.matched = true;
      add(stats[t.role], row);
      add(stats.total, row);
      if (t.bucket) add(t.bucket, row);
    }
    for (const t of turns.values()) if (!t.matched) stats.missingTurns++;
    return stats;
  } finally {
    db.close();
  }
}
