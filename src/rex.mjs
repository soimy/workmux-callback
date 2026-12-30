import { agents, run } from "./runtime.mjs";
import { canChoose, readQuestion, sharedFacts } from "./prompt.mjs";

function block(agent, method, args = {}) {
  return JSON.parse(
    run("rex", [
      "--autostart=false",
      "block",
      "call",
      "-s",
      agent.session,
      "-b",
      agent.pane_id,
      method,
      JSON.stringify(args),
    ]),
  );
}

export function status(agent) {
  const record = block(agent, "program_status").records.find((r) => !r.id && r.app === "codex");
  const fg = block(agent, "process").foreground;
  if (
    !record ||
    !fg ||
    fg.name !== "codex" ||
    fg.cwd !== agent.workdir ||
    fg.pid !== record.owner?.pid
  ) {
    return;
  }
  return record;
}

export function question(agent, kind) {
  const rows = Math.min(block(agent, "size").rows, 48);
  const result = block(agent, "format", { format: "text", trim: true, max_bytes: 8192 });
  const tail =
    result.id == null
      ? result.content
      : block(agent, "blob_read", {
          id: result.id,
          offset: Math.max(0, result.total - 16384),
          max_bytes: 100000,
        }).data;
  return readQuestion(tail.split("\n").slice(-rows).join("\n"), kind);
}

export function choose(event, choice) {
  if (event.kind !== "question" || Number(choice) !== event.allowedChoice) {
    return false;
  }
  const a = agents(event.agent.session).find((x) => x.pane_id === event.agent.pane_id);
  if (!a || a.workdir !== event.agent.workdir || a.status !== "working") {
    return false;
  }
  const record = status(a);
  if (record?.state !== "blocked" || record.kind !== "question") return false;
  const current = question(a, "question");
  if (!canChoose(event, choice, a, current, status(a), sharedFacts(a))) {
    return false;
  }
  // Codex submits a single numbered question with one digit. Never send Enter.
  run("rex", ["--autostart=false", "send-key", "-s", a.session, "-b", a.pane_id, String(choice)]);
  return true;
}

// Only the idle composer renders its placeholder dim. Unknown layouts retain the pane.
export function idleWorker(agent, pid, verifiedAt) {
  const record = block(agent, "program_status").records.find((r) => !r.id && r.app === "codex");
  const { child, foreground } = block(agent, "process");
  if (
    record?.state !== "done" ||
    record.owner?.pid !== pid ||
    !(Date.parse(record.updated_at) <= verifiedAt) ||
    ![child, foreground].every(
      (p) =>
        p?.name === "codex" &&
        p.pid === pid &&
        p.user_id === process.getuid() &&
        p.cwd === agent.workdir,
    )
  )
    return false;
  const screen = block(agent, "format", { format: "vt", trim: true, max_bytes: 65536 });
  const rows = screen.content?.split(/\r?\n/);
  const prompt = rows?.findLastIndex((row) => row.includes("›"));
  return (
    screen.id == null &&
    prompt > 0 &&
    [4, 5, 6].includes(rows.length - prompt) &&
    rows[prompt] === "\x1b[0m\x1b[1m›\x1b[0m \x1b[0m\x1b[2mAsk Codex to do anything\x1b[0m" &&
    [rows[prompt - 1], rows[prompt + 1]].every((row) => row?.includes("────────"))
  );
}
