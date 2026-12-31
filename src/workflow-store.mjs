import { join } from "node:path";
import { privateDirectory } from "./local-policy.mjs";
import { checkDatabaseFiles } from "./private-db.mjs";

// All participating primary checkouts under this HOME compete in the same transaction.
export function workflowStore(readOnly = false) {
  const file = join(privateDirectory(!readOnly), "workflow.sqlite");
  checkDatabaseFiles(file, !readOnly, "Workflow");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000");
    if (!readOnly) db.exec(`
      CREATE TABLE IF NOT EXISTS flows (
        repo TEXT, plan TEXT, data TEXT NOT NULL, PRIMARY KEY(repo,plan)
      );
      CREATE TABLE IF NOT EXISTS flow_versions (
        scope TEXT, version INTEGER, data TEXT NOT NULL, PRIMARY KEY(scope,version)
      );
      CREATE TABLE IF NOT EXISTS flow_events (
        scope TEXT, source TEXT, id TEXT, PRIMARY KEY(scope,source,id)
      );
      CREATE TABLE IF NOT EXISTS flow_evidence (
        scope TEXT, task TEXT, id TEXT PRIMARY KEY, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flow_checks (
        attempt TEXT, kind TEXT, receipt TEXT NOT NULL, PRIMARY KEY(attempt,kind)
      );
      CREATE TABLE IF NOT EXISTS flow_coordinates (
        id TEXT PRIMARY KEY, owner TEXT UNIQUE, proof TEXT
      );
      CREATE TABLE IF NOT EXISTS effects (
        scope TEXT, id TEXT PRIMARY KEY, intent TEXT NOT NULL, confirmed INTEGER
      );
      CREATE TABLE IF NOT EXISTS allocations (
        repo TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(repo,id)
      );
      CREATE TABLE IF NOT EXISTS rounds (
        repo TEXT, id TEXT, attempt TEXT PRIMARY KEY, generation INTEGER,
        worker TEXT, candidate TEXT, snapshot TEXT, proof TEXT
      );
    `);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
