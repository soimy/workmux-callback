#!/usr/bin/env node
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  agents,
  background,
  entry,
  log,
  resolveSession,
  run,
  state,
  useRepository,
} from "../src/runtime.mjs";
import {
  bind,
  collect,
  coordinator,
  requireCoordinator,
  running,
  submit,
} from "../src/tickets.mjs";
import { watchAgents } from "../src/watch.mjs";

const help = `workmux-callback · Workmux → Rex → Codex

  doctor --session NAME|ID
  bind   [--thread UUID]
  rebind [--thread UUID]
  start  --session NAME|ID [--thread UUID] [--auto-choose]
  watch  --session NAME|ID [--thread UUID] [--auto-choose] [--dry-run]
  collect BATCH
  advise TICKET 'ADVICE' [--choose N]
  worker dispatch NAME --session NAME|ID --brief TEXT [--read-only]
  worker status|cancel TASK
  worker review NAME [--commit SHA]
  worker verify NAME --checks TEXT [--commit SHA]
  worker enable [--auto-review] [--auto-cleanup [--delay SECONDS]]
  worker policy|disable
  worker keep|cleanup TASK
  github dispatch TASK --session NAME|ID --brief TEXT [--fix]
  github review TASK [--commit SHA]
  github verify TASK --checks TEXT [--commit SHA]
  github subscribe OWNER/REPO [--host HOST] [--ignore-author LOGIN] [--ignore-comments LOGIN] [--ignore-bots]
  github status|pause|resume|unsubscribe|route|pending
  github poll|watch [--deliver]
  github read|ack|retry BATCH
  github preview|enable --as LOGIN --actions LIST [--minutes 60] [--parallel 2] [--fix-branch N:REF]
  github disable|tasks
  github cancel|expedite|recover|reconcile TASK
  github approve TASK --plan HASH
  github take|workspace TASK
  github propose TASK --plan TEXT
  github finish TASK --result TEXT
  github publish TASK  (continue a verified push only)
  github publish TASK --result TEXT (--review COMMENT|REQUEST_CHANGES | --commit SHA)

Run from the primary Git checkout, or pass --repo PATH.
Only bind/rebind default to CODEX_THREAD_ID. Stop the listener before changing the binding.
start/watch always use the saved coordinator. --thread only checks the binding.
Live callbacks use codex queue --resume and can wake the coordinator in the background.
Worker dispatch requires the bound coordinator and live watch. Reuse the same task ID to inspect.
Only running or pending-review confirms receipt. Verify separately after independent checks.
Worker automation is off by default. Local maintainers can opt in for new attempts.
Review is read-only. Cleanup waits 60 seconds by default and preserves all worktrees.
GitHub polling is read-only. Sending alerts requires github route and --deliver.
Tasks require separate local enablement. Only a maintainer terminal may grant permissions.
LIST is comma-separated: review,post,fix,triage,implement. post and fix require review.
fix requires --fix-branch N:REF. implement requires triage and approval of a specific plan.
start opens a background Rex tab. watch stays in the foreground. Stop with Ctrl+C.
Without --auto-choose the listener cannot send keys. --dry-run never queues messages.`;

async function start(session, thread, autoChoose) {
  const window = background(session, "Workmux-Callbacks", process.cwd(), [
    process.execPath,
    entry,
    "watch",
    "--session",
    session,
    "--thread",
    thread,
    ...(autoChoose ? ["--auto-choose"] : []),
  ]);
  const block = window.block_ids[0];
  for (let i = 0; i < 40; i++) {
    await delay(200);
    const output = run("rex", [
      "--autostart=false",
      "capture",
      "-s",
      session,
      "-b",
      block,
      "--trim",
    ]);
    if (output.includes("ready ·")) {
      log("Workmux-Callbacks " + block + " · " + output.replace(/\s+/g, " ").slice(0, 180));
      return;
    }
  }
  throw new Error("Startup unconfirmed. Inspect the Workmux-Callbacks tab before retrying.");
}

async function main() {
  const {
    values: v,
    positionals: [command, ...args],
  } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      session: { type: "string" },
      thread: { type: "string" },
      "dry-run": { type: "boolean" },
      "auto-choose": { type: "boolean" },
      "auto-review": { type: "boolean" },
      "auto-cleanup": { type: "boolean" },
      delay: { type: "string" },
      request: { type: "string" },
      choose: { type: "string" },
      host: { type: "string" },
      "ignore-author": { type: "string" },
      "ignore-comments": { type: "string" },
      as: { type: "string" },
      actions: { type: "string" },
      "fix-branch": { type: "string" },
      minutes: { type: "string" },
      parallel: { type: "string" },
      plan: { type: "string" },
      result: { type: "string" },
      review: { type: "string" },
      brief: { type: "string" },
      checks: { type: "string" },
      fix: { type: "boolean" },
      "read-only": { type: "boolean" },
      commit: { type: "string" },
      "ignore-bots": { type: "boolean" },
      deliver: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (!command || v.help) return process.stdout.write(help + "\n");
  if (command === "worker") {
    const [action, id] = args;
    const allowed = {
      dispatch: ["session", "brief", "read-only"],
      enable: ["auto-review", "auto-cleanup", "delay"],
      disable: [],
      policy: [],
      keep: [],
      cleanup: [],
      review: ["commit", "request"],
      status: [],
      cancel: [],
      verify: ["commit", "checks"],
    };
    if (
      args.length !== (["policy", "enable", "disable"].includes(action) ? 1 : 2) ||
      !Object.hasOwn(allowed, action) ||
      Object.keys(v).some((key) => key !== "repo" && !allowed[action].includes(key))
    )
      throw new Error(help);
    useRepository(v.repo);
    const { workerCommand } = await import("../src/workers.mjs");
    const result = await workerCommand(action, id, v);
    if (action === "dispatch" && result.state === "blocked") process.exitCode = 1;
    return process.stdout.write(JSON.stringify(result) + "\n");
  }
  if (command === "github") {
    const [action, target] = args;
    const settings = ["as", "actions", "minutes", "parallel", "fix-branch"];
    const commands = {
      subscribe: ["host", "ignore-author", "ignore-comments", "ignore-bots"],
      status: [],
      pause: [],
      resume: [],
      unsubscribe: [],
      route: [],
      pending: [],
      poll: ["deliver"],
      watch: ["deliver"],
      read: [],
      ack: [],
      retry: [],
      preview: settings,
      enable: settings,
      disable: [],
      tasks: [],
      cancel: [],
      expedite: [],
      recover: [],
      reconcile: [],
      approve: ["plan"],
      take: [],
      dispatch: ["session", "brief", "fix"],
      review: ["commit", "request"],
      verify: ["commit", "checks"],
      workspace: [],
      propose: ["plan"],
      finish: ["result"],
      publish: ["result", "review", "commit"],
    };
    const noTarget = [
      "status",
      "pause",
      "resume",
      "unsubscribe",
      "route",
      "pending",
      "poll",
      "watch",
      "preview",
      "enable",
      "disable",
      "tasks",
    ];
    if (
      !Object.hasOwn(commands, action) ||
      args.length !== (noTarget.includes(action) ? 1 : 2) ||
      Object.keys(v).some((key) => key !== "repo" && !commands[action].includes(key))
    )
      throw new Error(help);
    useRepository(v.repo);
    const { github } = await import("../src/github.mjs");
    return github(action, target, v);
  }
  const permitted = {
    doctor: ["repo", "session"],
    bind: ["repo", "thread"],
    rebind: ["repo", "thread"],
    watch: ["repo", "session", "thread", "dry-run", "auto-choose"],
    start: ["repo", "session", "thread", "auto-choose"],
    collect: ["repo"],
    advise: ["repo", "choose"],
  };
  if (
    !Object.hasOwn(permitted, command) ||
    Object.keys(v).some((key) => !permitted[command].includes(key)) ||
    args.length !== (command === "advise" ? 2 : command === "collect" ? 1 : 0)
  )
    throw new Error(help);
  const root = useRepository(v.repo);
  if (command === "bind" || command === "rebind") {
    bind(v.thread ?? process.env.CODEX_THREAD_ID, command === "rebind");
    return log("Coordinator bound for this checkout.");
  }
  if (command === "collect") {
    const events = await collect(args[0]);
    return process.stdout.write(JSON.stringify(events) + "\n");
  }
  if (command === "advise") return submit(...args, v.choose);
  const session = resolveSession(v.session);
  const dry = v["dry-run"];
  const autoChoose = v["auto-choose"] ?? false;
  if (!dry && !run("codex", ["queue", "--help"]).includes("--resume"))
    throw new Error("Upgrade Codex CLI to a version supporting codex queue --resume.");
  if (command === "doctor" || command === "start") {
    const saved = coordinator();
    log(
      !saved
        ? "No coordinator bound."
        : saved === process.env.CODEX_THREAD_ID
          ? "Coordinator bound to this conversation."
          : "Coordinator bound.",
    );
    const workers = agents(session);
    log(`${root} · ${session} · ${workers.length} scoped agents`);
    for (const a of workers) log(`${a.worktree} · ${a.status}`);
    if (!existsSync(state))
      log("No Workmux state yet. Check workmux setup --hooks and start a Codex turn.");
    if (!existsSync("/usr/bin/osascript")) log("macOS notifications unavailable.");
    if (running()) {
      if (command === "start")
        throw new Error("Listener already running. Stop it with Ctrl+C before rebinding.");
      log("Listener running.");
    }
    if (command === "doctor") return;
  }
  const thread = dry ? undefined : requireCoordinator(v.thread);
  if (command === "start") return start(session, thread, autoChoose);
  watchAgents(session, thread, { dry, autoChoose });
}

main().catch((err) => {
  // execFileSync can include untrusted arguments and output in an error.
  log(
    err.cmd
      ? `Command failed (${err.cmd.split(" ")[0]}). Check permissions, Rex session and Workmux hooks.`
      : err.message,
  );
  process.exitCode = 1;
});
