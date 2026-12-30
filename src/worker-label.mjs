import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, privateDirectory } from "./local-policy.mjs";
import { sensitive } from "./prompt.mjs";
import { inbox, run, uuid } from "./runtime.mjs";
import { read, save } from "./worker-state.mjs";

export const labelVersion = 1;

export function checkTitle(title) {
  if (
    typeof title !== "string" ||
    !/^[\p{Unified_Ideograph}a-zA-Z0-9][\p{Unified_Ideograph}a-zA-Z0-9 _-]{0,27}$/u.test(title) ||
    title.trim() !== title ||
    sensitive.test(title) ||
    /gh[pousr]_|github_pat_|(?:^|[^a-z0-9])sk-|(?:AKIA|ASIA)[A-Z0-9]{16}/i.test(title)
  )
    throw new Error("Invalid Worker title. Use a short, non-sensitive local name.");
}

export function labelBase(t, title, source) {
  const name = source
    ? [source.number, title].filter(Boolean).join(" ")
    : title ?? t.id;
  const action = source?.action ?? (t.sandbox === "read-only" && !t.edits ? "只读" : "开发");
  return [name, action, t.agent === "codex" ? "Codex" : t.agent].join(" · ");
}

export function rexSession(id) {
  const session = JSON.parse(run("rex", ["--autostart=false", "session", "inspect", id, "--json"]));
  if (session.session_id !== id || !Array.isArray(session.windows))
    throw new Error("Unknown Rex session.");
  return session;
}

const slot = (session, label) => "label-" + digest([session, label]);

// Serialize the inspection and window creation even for checkouts sharing a Rex
// session. The temporary claim contains no data. The checkout keeps the attempt
// binding across restarts, including when window creation had an unknown result.
export function claimLabel(t, base) {
  const dir = privateDirectory();
  for (let n = 1; n <= 9999; n++) {
    const label = n === 1 ? base : base + " · " + String(n).padStart(2, "0");
    const key = slot(t.session, label);
    if (existsSync(join(inbox, key))) continue;
    const path = join(dir, key + ".lock");
    try {
      writeFileSync(path, "", { mode: 0o600, flag: "wx" });
    } catch (err) {
      if (err.code === "EEXIST") continue;
      throw err;
    }
    const release = () => rmSync(path, { force: true });
    try {
      if (!rexSession(t.session).windows.some((w) => w.label === label)) {
        save(key, { id: t.id, attempt: t.attempt }, true);
        return { label, release };
      }
    } catch (err) {
      if (err.code !== "EEXIST") {
        release();
        throw err;
      }
    }
    release();
  }
  throw new Error("No available Worker label.");
}

// Never expose arbitrary state or accept a readable name from a different attempt.
export function workerLabel(t) {
  if (!uuid.test(t.attempt) || typeof t.label !== "string") return;
  if (t.labels === undefined && t.label === "Worker-" + t.attempt) return t.label;
  if (t.labels !== labelVersion) return;
  const claim = read(slot(t.session, t.label));
  if (claim?.id === t.id && claim.attempt === t.attempt) return t.label;
}

export function windowBlocks(window) {
  return window.layers.flatMap((layer) => layer.blocks.map((b) => b.block_id));
}

export function workerWindow(t, session) {
  const windows = session.windows.filter((w) => w.label === t.label);
  if (windows.length !== 1 || !workerLabel(t)) return;
  const [window] = windows;
  if (
    !window.window_id?.startsWith("window:") ||
    !uuid.test(window.window_id.slice(7)) ||
    (t.window && window.window_id !== t.window) ||
    session.windows.filter((w) => w.window_id === window.window_id).length !== 1 ||
    !windowBlocks(window).includes(t.pane) ||
    session.windows.flatMap(windowBlocks).filter((id) => id === t.pane).length !== 1
  )
    return;
  return window.window_id;
}
