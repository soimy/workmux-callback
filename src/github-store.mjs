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
