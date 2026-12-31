import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { uuid } from "./runtime.mjs";
import { bindingID, local, read, worker, workerDecision, workerPolicy } from "./worker-state.mjs";
import { planBlocked } from "./worker-cleanup.mjs";

const names = { single: "单项", collect: "普通批次", next: "续接" };
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function requireSignal(ok) {
  if (!ok) throw new Error("Unknown, expired or unavailable Worker handoff.");
}

function status({ state, verdict }) {
  if (state === "completed" && verdict === "changes") return ["审核退回", "协调员核对修复条件"];
  if (state === "pending-review") return ["待复核", "协调员核对证据"];
  if (state === "pending-apply") return ["提案待核对", "等待人工确认"];
  if (state === "completed") return ["已验收", "核对后续条件"];
  return ["受阻", "维护者核对现场"];
}

const available = db => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoffs'").get();

export function openHandoff(db, key, channel, t, kind) {
  if (!available(db)) return;
  return db.prepare(`SELECT b.id,b.delivery FROM batches b JOIN handoffs h ON b.id=h.source
    WHERE h.scope=? AND h.kind=? AND h.policy=? AND h.expires>? AND h.claimed IS NULL
    AND b.scope=?||':'||b.id AND b.claimed IS NULL`).get(key, kind, t.policy, Date.now(), channel);
}

// Use only local vocabulary on the wire. The first item is not a claim on the batch.
export function reserveHandoff(db, key, t, p, kind, source) {
  requireSignal(t.handoff === 1 && workerPolicy(t)?.handoff && local.test(t.id) &&
    t.binding === bindingID() && uuid.test(t.attempt) && uuid.test(source) &&
    ["codex", "agy", "dst"].includes(t.agent));
  db.exec(`CREATE TABLE IF NOT EXISTS handoffs (
    ref TEXT PRIMARY KEY, scope TEXT, kind TEXT, source TEXT UNIQUE, policy TEXT,
    task TEXT, attempt TEXT, expires INTEGER, claimed INTEGER
  )`);
  const ref = Array.from(randomBytes(8), byte => alphabet[byte & 31]).join("");
  db.prepare("INSERT INTO handoffs VALUES(?,?,?,?,?,?,?,?,NULL)")
    .run(ref, key, kind, source, t.policy, t.id, t.attempt, Date.now() + 86400000);
  const alias = db.prepare("SELECT min(rowid) n FROM handoffs WHERE attempt=?").get(t.attempt).n;
  const role = t.edit || t.edits || t.sandbox === "workspace-write" ? "开发" : "只读核查";
  const header = "[" + names[kind] + " " + ref + (kind === "single" ? "] " : " 首项快照] ");
  return header + [t.agent + "-" + alias, role, ...status(p)].join("｜");
}

export function claimHandoff(db, key, kind, ref, thread, currentEvent) {
  requireSignal(Object.hasOwn(names, kind) && /^[A-Z2-9]{8}$/.test(ref) && available(db));
  const row = db.prepare("SELECT * FROM handoffs WHERE ref=? AND scope=? AND kind=?").get(ref, key, kind);
  function check() {
    const policy = workerPolicy();
    requireSignal(row && !row.claimed && policy?.handoff && policy.id === row.policy &&
      policy.thread === thread && Date.now() < row.expires);
  }
  check();
  function finish(events) {
    check();
    const result = db.prepare("UPDATE handoffs SET claimed=? WHERE ref=? AND claimed IS NULL").run(Date.now(), ref);
    requireSignal(result.changes === 1);
    const items = events.map(event => {
      const [state, next] = status(event);
      const verification = event.state === "completed" ? "已核验决定" :
        event.state === "blocked" ? "原始证据不足" : "已核对本轮回执";
      return { ...event, summary: [event.id, state, verification, next].join("｜") };
    });
    return { action: kind, batch: kind === "single" ? undefined : row.source, items };
  }
  if (kind !== "single") return { batch: row.source, finish };
  const task = worker(row.task);
  const p = read(row.task + ".progress");
  // The queue may acknowledge delivery while we re-read the original turn.
  const contents = ({ delivery, ...rest } = {}) => rest;
  const items = [];
  if (task?.handoff === 1 && !task.plan && task.thread === thread && task.binding === bindingID() &&
      task.policy === row.policy && task.attempt === row.attempt && p?.attempt === task.attempt &&
      p.event === row.source && !workerDecision(task) && !planBlocked(task) && currentEvent(task, p) &&
      isDeepStrictEqual(task, worker(row.task)) && isDeepStrictEqual(contents(p), contents(read(row.task + ".progress"))) &&
      !workerDecision(task) && !planBlocked(task))
    items.push({ id: task.id, attempt: task.attempt, state: p.state,
      request: p.state === "pending-review" && p.reviewRequested && workerPolicy(task)?.review ? task.attempt : undefined });
  return { single: finish(items) };
}
