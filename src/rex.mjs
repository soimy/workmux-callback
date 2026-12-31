import { agents, block, run } from "./runtime.mjs";
import { canChoose, readQuestion, sharedFacts } from "./prompt.mjs";
import { rexSession, workerWindow } from "./worker-label.mjs";

export function runnerPresent(task, pid) {
  const target = { session: task.session, pane_id: task.pane };
  const ids = run("rex", [
    "--autostart=false",
    "block",
    "ls",
    "-s",
    task.session,
    "--quiet",
    "--short=false",
  ]);
  if (!ids.trim().split("\n").includes(task.pane)) return false;
  const info = JSON.parse(
    run("rex", ["--autostart=false", "block", "inspect", "-s", task.session, task.pane, "--json"]),
  );
  const fg = block(target, "process").foreground;
  return (
    info.block.window_id === task.window &&
    workerWindow(task, rexSession(task.session)) === task.window &&
    fg?.pid === pid &&
    fg.name === "node" &&
    fg.cwd === process.cwd()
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

export function choose(event, choice, ordinary) {
  if (
    event.agent.agent_kind !== "codex" ||
    event.kind !== "question" ||
    Number(choice) !== event.allowedChoice
  ) {
    return false;
  }
  const a = agents(event.agent.session).find((x) => x.pane_id === event.agent.pane_id);
  if (!a || a.workdir !== event.agent.workdir || a.status !== "working") {
    return false;
  }
  const record = status(a);
  if (record?.state !== "blocked" || record.kind !== "question") return false;
  const current = question(a, "question");
  if (!canChoose(event, choice, a, current, status(a), sharedFacts(a)) || !ordinary(a)) {
    return false;
  }
  // Codex submits a single numbered question with one digit. Never send Enter.
  run("rex", ["--autostart=false", "send-key", "-s", a.session, "-b", a.pane_id, String(choice)]);
  return true;
}

const channel = "(?:[1-9]?[0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])";
const rgb = `${channel};${channel};${channel}m`;
const composerColors = new RegExp(String.raw`^\x1b\[0m(\x1b\[38;2;${rgb}\x1b\[48;2;${rgb})`);

function idleRgbComposer(rows, prompt, agent, complete) {
  // Older Rex replies omit eof. Keep the calibrated sizes for those frames.
  const widths = { 5: [80, 124, 141], 6: [49, 80] }[rows.length - prompt];
  const colors = composerColors.exec(rows[prompt - 1])?.[1];
  if (!widths || !colors) return false;
  const base = `\x1b[0m${colors}`;
  const width = rows[prompt - 1].length - base.length - "\x1b[0m".length;
  if (!widths.includes(width)) {
    if (rows.length - prompt !== 5 || !complete || width < 80 || width > 512) return false;
    const size = block(agent, "size");
    if (size?.columns !== width || !Number.isSafeInteger(size.rows) || size.rows < rows.length) return false;
  }
  const edge = `${base}${" ".repeat(width)}\x1b[0m`;
  const middle =
    `\x1b[0m\x1b[1m${colors}›${base} ` +
    `\x1b[0m\x1b[2m${colors}Ask Codex to do anything${base}${" ".repeat(width - 26)}\x1b[0m`;
  return rows[prompt - 1] === edge && rows[prompt] === middle && rows[prompt + 1] === edge;
}

export function idleWorker(agent, pid, verifiedAt) {
  return idleWorkerProcess(agent, pid, verifiedAt) && idleComposer(agent);
}

export function idleWorkerProcess(agent, pid, verifiedAt) {
  const primary = block(agent, "program_status").records.filter((r) => !r.id);
  if (primary.length !== 1 || primary[0].app !== "codex") return false;
  const [record] = primary;
  const { child, foreground } = block(agent, "process");
  return (
    (record.state === "done" || (record.state === "idle" && agent.status === "done")) &&
    record.owner?.pid === pid &&
    Date.parse(record.updated_at) <= verifiedAt &&
    [child, foreground].every(
      (p) =>
        p?.name === "codex" &&
        p.pid === pid &&
        p.user_id === process.getuid() &&
        p.cwd === agent.workdir,
    )
  );
}

// Only the idle composer renders its placeholder dim. Unknown layouts retain the pane.
export function idleComposer(agent) {
  const screen = block(agent, "format", { format: "vt", trim: true, max_bytes: 65536 });
  const rows = screen.content?.split(/\r?\n/);
  const prompt = rows?.findLastIndex((row) => row.includes("›"));
  return (
    screen.id == null &&
    (screen.eof === undefined || screen.eof === true) &&
    (screen.truncated === undefined || screen.truncated === false) &&
    prompt > 0 &&
    [4, 5, 6].includes(rows.length - prompt) &&
    ((rows[prompt] === "\x1b[0m\x1b[1m›\x1b[0m \x1b[0m\x1b[2mAsk Codex to do anything\x1b[0m" &&
      [rows[prompt - 1], rows[prompt + 1]].every((row) => row?.includes("────────"))) ||
      idleRgbComposer(rows, prompt, agent, screen.eof === true))
  );
}
