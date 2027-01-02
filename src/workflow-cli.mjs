import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { digest, loadPolicy, operator, writePolicy } from "./local-policy.mjs";
import { resolveSession } from "./runtime.mjs";
import { checkInbox, requireCoordinator } from "./tickets.mjs";
import { bindingID, local } from "./worker-state.mjs";
import { checkTitle } from "./worker-label.mjs";
import { coordinator } from "./workflow-coordinator.mjs";
import { boundedText, compileWorkflow, coordinatorSession, validateGrant } from "./workflow-config.mjs";
import { createFlow, reviseFlow } from "./workflow-events.mjs";
import { runWorkflow } from "./workflow-host.mjs";
import { workflowStore } from "./workflow-store.mjs";
import { workflowView, describe } from "./workflow-view.mjs";
import { inspectWorkflow } from "./workflow-runner.mjs";

function requireLocal(ok) {
  if (!ok) throw new Error("Workflow plan or local permission not confirmed.");
}

export function readConfig(file, grant = false) {
  let fd;
  try {
    if (grant) {
      const path = realpathSync(file);
      requireLocal(path === resolve(file) && !path.startsWith(process.cwd() + "/"));
    }
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    requireLocal(stat.isFile() && stat.size <= 65536 && stat.nlink === 1 &&
      (!grant || (stat.uid === process.getuid() && !(stat.mode & 0o077))));
    return new TextDecoder("utf8", { fatal: true }).decode(readFileSync(fd));
  } catch {
    throw new Error("Expected a bounded workflow file. Grants require a private file outside this repository.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// With --lead the runner excludes the lead as owner. Also exclude the original caller on launch and resume.
export function quickLaunchOptions(grant) {
  if (grant?.quick === true && grant.creator) return { excludedViewers: [digest(grant.creator.toLowerCase())] };
}

async function run(plan, options) {
  operator();
  requireLocal(options.goal === undefined || boundedText(options.goal));
  requireLocal(options.session === undefined || !options.session.startsWith("-"));
  const session = options.session === undefined ? undefined : resolveSession(options.session);
  const result = await runWorkflow({ plan, repo: process.cwd(), goal: options.goal, allowCommit: options.commit === true,
    allowPush: options.push === true, allowRetire: options.retire === true, remote: options.remote ?? "origin",
    session, signal: options.signal, launchOptions: quickLaunchOptions(loadPolicy(".workflow-" + plan)) });
  return session ? { ...result, session } : result;
}

export function workflowCommand(args, options = {}) {
  const [action, plan, input, file] = args;
  if (action === "quick") {
    requireLocal(args.length === 1);
    return import("./workflow-quick.mjs").then(({ runQuickWorkflow }) => runQuickWorkflow(options));
  }
  const arity = { authorize: 3, revoke: 2, run: 2, submit: 3, revise: 4, show: 2, inspect: 2 };
  requireLocal(Object.hasOwn(arity, action) && args.length === arity[action] && local.test(plan));
  if (action === "inspect") requireLocal(/^audit-[0-9a-f]{18}$/.test(plan));
  else checkTitle(plan);
  if (action === "run") return run(plan, options);
  const kind = ".workflow-" + plan;
  if (action === "revoke") {
    operator();
    writePolicy(kind);
    return { plan, authorized: false };
  }
  if (action === "authorize" || action === "inspect") checkInbox();
  if (action === "authorize") {
    operator();
    const thread = requireCoordinator();
    const binding = bindingID();
    const text = readConfig(input, true);
    const grant = validateGrant(text, Date.now());
    requireLocal(!loadPolicy(kind) && grant.name === plan);
    coordinatorSession(grant, thread);
    requireLocal(binding === bindingID() && thread === requireCoordinator());
    writePolicy(kind, { thread, binding, id: randomUUID(), config: grant.config, grants: ["submit", "revise", "show"] });
    return { plan, authorized: true };
  }
  if (action === "inspect" || action === "show") {
    const ctx = action === "show" && coordinator(plan, action, options.thread).ctx;
    const db = workflowStore(true);
    try {
      return ctx ? workflowView(db, ctx) : inspectWorkflow(db, plan);
    } finally {
      db.close();
    }
  }
  const { ctx, config } = coordinator(plan, action, options.thread);
  const text = readConfig(file ?? input);
  const db = workflowStore();
  try {
    if (action === "submit") {
      createFlow(db, ctx, compileWorkflow(text, config, ctx.now()));
      return { plan, version: 1 };
    }
    requireLocal(/^[1-9]\d*$/.test(input));
    return { plan, version: reviseFlow(db, ctx, text, config, Number(input)) };
  } finally {
    db.close();
  }
}

export async function watchWorkflow(args, options) {
  requireLocal(args.length === 2);
  let last;
  for (;;) {
    const view = workflowCommand(["show", args[1]], options);
    const output = describe(view);
    if (output !== last) process.stdout.write(output + "\n");
    if (!process.stdout.isTTY || ["completed", "expired"].includes(view.status)) return;
    last = output;
    await delay(2000);
  }
}
