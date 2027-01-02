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
import { program } from "../src/headless.mjs";
import { watchAgents } from "../src/watch.mjs";

const help = `workmux-callback · Workmux → Rex → Codex / agy / dst

  doctor --session NAME|ID [--include agy,dst]
  bind   [--agent codex|agy|dst] [--thread ID]
  rebind [--agent codex|agy|dst] [--thread ID]
  start  --session NAME|ID [--thread ID] [--include agy,dst] [--auto-choose]
  watch  --session NAME|ID [--thread ID] [--include agy,dst] [--auto-choose] [--dry-run]
  collect BATCH
  advise TICKET 'ADVICE' [--choose N]
  workflow authorize NAME PRIVATE_FILE | workflow revoke NAME
  workflow quick --dev ENGINE --review ENGINE --test FILE[,FILE...] [--name PLAN]
      (--files FILE[,FILE...] --brief TEXT [--step-id ID] | --steps-file PATH
       | --lead ENGINE --allow RULE[,RULE...] --goal TEXT [--max-steps N])
      [--dev-model MODEL] [--review-model MODEL] [--lead-model MODEL]
      [--dev-prompt TEXT] [--review-prompt TEXT] [--lead-prompt TEXT]
      [--e2e FILE[,FILE...]] [--artifacts FILE[,FILE...]] [--minutes N] [--repairs N] [--trees N] [--parallel N]
      [--commit] [--push] [--remote NAME] [--retire] [--session NAME|ID] [--repo PATH]
  workflow run NAME [--goal TEXT] [--commit] [--push] [--remote NAME] [--session NAME|ID] [--retire] [--repo PATH]
  workflow submit NAME FILE [--thread ID] | workflow revise NAME VERSION FILE [--thread ID]
  workflow show|watch NAME [--thread ID]
  workflow inspect REVIEW_TASK
  worker dispatch NAME --session NAME|ID --brief TEXT [--title TITLE] [--plan NAME] --interactive --agent agy --read-only --model gemini-4-neon-high [--effort high]
  worker dispatch NAME --session NAME|ID --brief TEXT [--title TITLE] [--plan NAME] [--agent codex] [--read-only]
  worker dispatch NAME --session NAME|ID --brief TEXT [--title TITLE] [--plan NAME] --headless --agent agy|dst --read-only
  worker dispatch NAME --session NAME|ID --brief TEXT [--title TITLE] [--plan NAME] --interactive --agent dst --read-only
      [--model deepseek-flash|deepseek-v4-pro] [--effort off|low|high|max]
  worker dispatch NAME --session NAME|ID --brief TEXT [--title TITLE] [--plan NAME] --headless --agent agy|dst --edit FILE --test-file FILE
  worker dispatch NAME --session NAME|ID --brief TEXT [--title TITLE] [--plan NAME] --interactive --agent agy|dst
      --edit FILE [--edit FILE ...] --test-file test/NAME.test.mjs [--model MODEL] [--effort LEVEL]
  worker plan NAME --steps LIST --minutes N --parallel N [--audit DEV+REVIEW[+FIX+RECHECK]]
  worker pending NAME
  worker collect|next|ack BATCH
  worker handoff single|collect|next REF
  worker inspect TASK
  worker apply NAME
  worker status|cancel TASK
  worker review NAME [--commit SHA]
  worker verify NAME --checks TEXT [--commit SHA]
  worker enable [--short-handoff] [--auto-review] [--auto-cleanup [--delay SECONDS] [--include agy,dst] [--auto-retire]]
  worker sweep NAME[,NAME...] [--retire]
  worker resources --session NAME|ID [--retire]
  worker policy|disable
  worker keep|cleanup TASK
  github dispatch TASK --session NAME|ID --brief TEXT [--title TITLE] [--fix]
  github review TASK [--request ATTEMPT] [--commit SHA]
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
Quick uses codex, agy or dst for each ENGINE. List options may repeat. E2E defaults to --test.
Quick runs directly from the primary checkout in a main conversation or a local, SSH or Rex terminal.
Quick is disabled for managed Workers and defaults to no commit or push.
L3 requires both --commit and --push. Each step needs a distinct ID and a tree slot unless --retire frees one.
Workflow grants cover planning only. Run requires a local maintainer terminal outside Codex.
--commit and --push authorize separate actions for this run. The default remote is origin.
Workflow run is headless by default. --session validates a Rex session and records its ID in the summary.
--retire permits non-forced removal of verified worktrees when a queued step needs a slot.
In the bound Codex session, omit --thread for workflow commands.
At a maintainer terminal, agy/dst submit/revise require --thread (agy:UUID, dst:session-UUID or the bare ID).
For agy/dst, show/watch can use the saved binding at a maintainer terminal.
Workflow show is read-only. Watch follows changes in a terminal or prints one snapshot in a pipe.
Short references are one-use, bound to the original channel and coordinator. They grant no action.
Only bind/rebind default to CODEX_THREAD_ID. Stop the listener before changing the binding.
start/watch always use the saved coordinator. --thread only checks the binding.
Legacy listeners use queue --resume for Codex. agy/dst require explicit, idle IDs and only return advice.
Use --include to monitor additional agents. Auto-choice and GitHub require Codex.
Legacy agy/dst Workers require --read-only or a Codex coordinator and an explicit edit/test pair.
Only a verified DSH tool result may have a truncated body. agy allows one verified local miss followed by a fresh read.
Native TUIs use read tools only. Local edits require explicit paths, a fixed test and worker apply.
For agy specify --model gemini-4-neon-high. High is selected by the model ID.
Choose --interactive or --headless explicitly for agy/dst. Native cleanup requires explicit worker enable --auto-cleanup --include.
With a headless coordinator pass --thread ID to local worker commands at a maintainer terminal.
Interactive dst uses a new worktree and isolated dsh-tui (default deepseek-flash, max).
Worker dispatch requires the bound coordinator and live watch. Reuse the same task ID to inspect.
TITLE is a local display hint (1–28 Han characters, ASCII letters, digits, spaces, _ or -).
Omit external text, secrets and GitHub numbers. Retries keep the original label.
Legacy listeners use Worker-UUID. Use id for all operations, never label.
Only running, pending-apply or pending-review confirms receipt. Verify separately after independent checks.
A local plan groups notifications. Use --steps build,docs,check:build+docs with earlier dependencies.
Use --plan NAME on each local dispatch. No automatic execution, review approval or publishing.
An audit chain reserves extra names in the development slot. Use a read-only Codex reviewer.
Only planned audit workflows receive next signals. Never infer permission from a signal.
Worker automation is off by default. Local maintainers can opt in for new attempts.
Review is read-only. Cleanup waits 60 seconds by default and preserves all worktrees.
Preview retired local Codex panes with resources --retire. Failed turns wait three times the delay.
GitHub polling is read-only. Sending alerts requires github route and --deliver.
Tasks require separate local enablement. Only a maintainer terminal may grant permissions.
github tasks shows execution, holdsSlot and previousWorker. Confirmed turns free slots before review.
Stop on superseded from github take, github review or worker status. Never reuse the old result.
Unconfirmed Workers keep their slot and block the same target. Recovery is maintainer-only.
LIST is comma-separated: review,post,fix,triage,implement. post and fix require review.
fix requires --fix-branch N:REF. implement requires triage and approval of a specific plan.
start opens a background Rex tab. watch stays in the foreground. Stop with Ctrl+C.
Without --auto-choose the listener cannot send keys. --dry-run never queues messages.`;

async function start(session, thread, autoChoose, include, engine) {
  const window = background(
    session,
    "Workmux-Callbacks",
    process.cwd(),
    [
      process.execPath,
      entry,
      "watch",
      "--session",
      session,
      "--thread",
      thread,
      ...(autoChoose ? ["--auto-choose"] : []),
      ...(include.length ? ["--include", include.join(",")] : []),
    ],
    engine,
  );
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
  const quickLists = ["files", "allow", "test", "e2e", "artifacts"];
  const quickStrings = ["dev", "review", "lead", "name", "brief", "step-id", "steps-file", "max-steps",
    "dev-model", "review-model", "lead-model", "dev-prompt", "review-prompt", "lead-prompt",
    "minutes", "repairs", "trees", "parallel"];
  const parser = {
    allowPositionals: true,
    tokens: true,
    options: {
      repo: { type: "string" },
      session: { type: "string" },
      thread: { type: "string" },
      agent: { type: "string" },
      interactive: { type: "boolean" },
      model: { type: "string" },
      effort: { type: "string" },
      include: { type: "string" },
      "dry-run": { type: "boolean" },
      "auto-choose": { type: "boolean" },
      "auto-review": { type: "boolean" },
      "short-handoff": { type: "boolean" },
      "auto-cleanup": { type: "boolean" },
      "auto-retire": { type: "boolean" },
      retire: { type: "boolean" },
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
      steps: { type: "string" },
      audit: { type: "string" },
      result: { type: "string" },
      review: { type: "string" },
      brief: { type: "string" },
      title: { type: "string" },
      checks: { type: "string" },
      fix: { type: "boolean" },
      "read-only": { type: "boolean" },
      headless: { type: "boolean" },
      edit: { type: "string", multiple: true },
      "test-file": { type: "string" },
      commit: { type: "string" },
      "ignore-bots": { type: "boolean" },
      deliver: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  };
  // Resolve the command even with a leading --repo. Worker and GitHub take a SHA for --commit.
  if (parseArgs({ ...parser, strict: false }).positionals[0] === "workflow") {
    Object.assign(parser.options, {
      goal: { type: "string" }, commit: { type: "boolean" }, push: { type: "boolean" }, remote: { type: "string" },
    });
    for (const key of quickStrings) parser.options[key] = { type: "string" };
    for (const key of quickLists) parser.options[key] = { type: "string", multiple: true };
  }
  const { values: v, tokens, positionals: [command, ...args] } = parseArgs(parser);
  if (command === "workflow") {
    const allowed = ["repo", "help"];
    const execute = ["run", "quick"].includes(args[0]);
    if (execute) allowed.push("goal", "commit", "push", "remote", "session", "retire");
    if (args[0] === "quick") allowed.push(...quickStrings, ...quickLists);
    if (["submit", "revise", "show", "watch"].includes(args[0])) allowed.push("thread");
    const keys = Object.keys(v);
    if (keys.some(key => !allowed.includes(key)) || v.repo === "" ||
        keys.some(key => !parser.options[key].multiple &&
          tokens.filter(token => token.kind === "option" && token.name === key).length !== 1))
      throw new Error("Invalid workflow options.");
    if (v.help) return process.stdout.write(help + "\n");
    v.repo = useRepository(v.repo);
    const { workflowCommand, watchWorkflow } = await import("../src/workflow-cli.mjs");
    if (args[0] === "watch") return watchWorkflow(args, v);
    const controller = new AbortController();
    const signals = execute ? ["SIGINT", "SIGTERM", "SIGHUP"] : [];
    const abort = () => controller.abort();
    for (const name of signals) process.on(name, abort);
    try {
      const result = await workflowCommand(args, { ...v, signal: controller.signal });
      if (execute && result.status !== "completed") process.exitCode = 1;
      return process.stdout.write(JSON.stringify(result) + "\n");
    } finally {
      for (const name of signals) process.off(name, abort);
    }
  }
  if (!command || v.help) return process.stdout.write(help + "\n");
  if (command === "worker") {
    const [action, id] = args;
    const allowed = {
      dispatch: ["plan", "session", "brief", "title", "read-only", "agent", "edit", "test-file", "interactive", "headless", "model", "effort"],
      enable: ["short-handoff", "auto-review", "auto-cleanup", "delay", "include", "auto-retire"],
      handoff: [],
      sweep: ["retire"],
      resources: ["session", "retire"],
      plan: ["steps", "minutes", "parallel", "audit"],
      next: [],
      inspect: [],
      pending: [],
      collect: [],
      ack: [],
      disable: [],
      policy: [],
      keep: [],
      cleanup: [],
      apply: [],
      review: ["commit", "request"],
      status: [],
      cancel: [],
      verify: ["commit", "checks"],
    };
    if (
      args.length !== (action === "handoff" ? 3 : ["policy", "enable", "disable", "resources"].includes(action) ? 1 : 2) ||
      !Object.hasOwn(allowed, action) ||
      Object.keys(v).some(
        (key) =>
          key !== "repo" &&
          !(key === "thread" && !["policy", "enable", "disable", "plan", "pending", "collect", "next", "inspect", "ack", "sweep", "resources", "handoff"].includes(action)) &&
          !allowed[action].includes(key),
      )
    )
      throw new Error(help);
    if (
      ["repo", "short-handoff", "agent", "model", "effort", "session", "test-file", "thread", "brief", "plan", "steps", "minutes", "parallel", "audit", "include", "delay"].some(
        (key) => tokens.filter((token) => token.kind === "option" && token.name === key).length > 1,
      )
    )
      throw new Error("Duplicate Worker option.");
    useRepository(v.repo);
    if (v.edit && !v.interactive) {
      if (v.edit.length !== 1) throw new Error("A one-shot Worker supports exactly one --edit.");
      v.edit = v.edit[0];
    }
    const { workerCommand } = await import("../src/workers.mjs");
    const result = await workerCommand(action, id, action === "handoff" ? { ref: args[2] } : v);
    if (["dispatch", "apply"].includes(action) && result.state === "blocked") process.exitCode = 1;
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
      dispatch: ["session", "brief", "title", "fix"],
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
    doctor: ["repo", "session", "include"],
    bind: ["repo", "thread", "agent"],
    rebind: ["repo", "thread", "agent"],
    watch: ["repo", "session", "thread", "include", "dry-run", "auto-choose"],
    start: ["repo", "session", "thread", "include", "auto-choose"],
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
    const agent = v.agent ?? "codex";
    bind(
      v.thread ?? (agent === "codex" ? process.env.CODEX_THREAD_ID : undefined),
      command === "rebind",
      agent,
    );
    return log("Coordinator bound for this checkout.");
  }
  if (command === "collect") {
    const events = await collect(args[0]);
    return process.stdout.write(JSON.stringify(events) + "\n");
  }
  if (command === "advise") return submit(...args, v.choose);
  const include = v.include?.split(",") ?? [];
  if (include.some((id) => !["agy", "dst"].includes(id)))
    throw new Error("Expected --include agy,dst.");
  const session = resolveSession(v.session);
  const dry = v["dry-run"];
  const autoChoose = v["auto-choose"] ?? false;
  const saved = dry ? undefined : coordinator();
  const agent = saved?.includes(":") ? saved.split(":")[0] : "codex";
  if (agent !== "codex") {
    if (autoChoose) throw new Error("Auto-choice requires a Codex coordinator.");
    const help = run(
      program(agent),
      agent === "agy" ? ["--help"] : ["--profile", "headless", "--help"],
    );
    if (
      !(
        agent === "agy"
          ? ["--conversation", "--input-format", "--settings", "--sandbox"]
          : ["--session-id", "--permission-mode", "--approval-policy", "--json"]
      ).every((flag) => help.includes(flag))
    )
      throw new Error("Upgrade the selected headless CLI.");
    log(agent + " coordinator · read-only advice");
  } else if (!dry && !run("codex", ["queue", "--help"]).includes("--resume"))
    throw new Error("Upgrade Codex CLI to a version supporting codex queue --resume.");
  if (command === "doctor" || command === "start") {
    log(
      !saved
        ? "No coordinator bound."
        : saved === process.env.CODEX_THREAD_ID
          ? "Coordinator bound to this conversation."
          : "Coordinator bound.",
    );
    const workers = agents(session, undefined, include);
    log(`${root} · ${session} · ${workers.length} scoped agents`);
    for (const a of workers) log(`${a.worktree} · ${a.agent_kind} · ${a.status}`);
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
  const expected =
    agent !== "codex" && v.thread && !v.thread.includes(":") ? agent + ":" + v.thread : v.thread;
  const thread = dry ? undefined : requireCoordinator(expected ?? saved);
  if (command === "start") return start(session, thread, autoChoose, include, program(agent));
  watchAgents(session, thread, { dry, autoChoose, include });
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
