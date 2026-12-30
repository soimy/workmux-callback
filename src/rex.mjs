import { agents, block, run } from "./runtime.mjs";
import { canChoose, readQuestion, sharedFacts } from "./prompt.mjs";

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
    fg?.pid === pid &&
    fg.name === "node" &&
    fg.cwd === task.workspace.path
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
  if (!canChoose(event, choice, a, current, status(a), sharedFacts(a))) {
    return false;
  }
  // Codex submits a single numbered question with one digit. Never send Enter.
  run("rex", ["--autostart=false", "send-key", "-s", a.session, "-b", a.pane_id, String(choice)]);
  return true;
}
