import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEvent } from "./headless.mjs";
import { digest, loadPolicy, operator, writePolicy } from "./local-policy.mjs";
import { checkInbox, requireCoordinator } from "./tickets.mjs";
import { uuid } from "./runtime.mjs";
import { bindingID, local } from "./worker-state.mjs";
import { checkTitle } from "./worker-label.mjs";
import { authorizeIntent } from "./workflow-contract.mjs";
import { compileWorkflow } from "./workflow-config.mjs";
import { createFlow, reviseFlow } from "./workflow-events.mjs";
import { workflowStore } from "./workflow-store.mjs";
import { workflowView, describe } from "./workflow-view.mjs";
import { inspectWorkflow } from "./workflow-runner.mjs";

function requireLocal(ok) {
  if (!ok) throw new Error("Workflow plan or local permission not confirmed.");
}

function readConfig(file, grant = false) {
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

function coordinator(plan, kind, action) {
  const grant = loadPolicy(kind);
  const thread = process.env.CODEX_THREAD_ID;
  requireLocal(uuid.test(thread) && grant?.thread === requireCoordinator(thread) &&
    grant.binding === bindingID() && uuid.test(grant.id));
  const check = (flow, verb) => {
    checkInbox();
    requireLocal([action, "show", "record"].includes(verb) && grant.binding === bindingID() &&
      grant.thread === requireCoordinator(thread) && digest(loadPolicy(kind)) === digest(grant));
    const pin = { plan, binding: grant.binding, policy: grant.id, generation: flow.spec.version,
      attempt: grant.id, candidate: null };
    authorizeIntent({ role: "coordinator", id: thread }, verb === "record" ? action : verb, pin,
      { ...pin, coordinator: grant.thread, grants: grant.grants });
    return true;
  };
  return { ctx: { plan, binding: grant.binding, policy: grant.id, now: Date.now, check }, config: grant.config };
}

export function workflowCommand(args) {
  const [action, plan, input, file] = args;
  const arity = { authorize: 3, revoke: 2, submit: 3, revise: 4, show: 2, inspect: 2 };
  requireLocal(Object.hasOwn(arity, action) && args.length === arity[action] && local.test(plan));
  if (action === "inspect") requireLocal(/^audit-[0-9a-f]{18}$/.test(plan));
  else checkTitle(plan);
  const kind = ".workflow-" + plan;
  if (action === "revoke") {
    operator();
    writePolicy(kind);
    return { plan, authorized: false };
  }
  checkInbox();
  if (action === "authorize") {
    operator();
    const thread = requireCoordinator();
    const binding = bindingID();
    const text = readConfig(input, true);
    const config = parseEvent(text);
    requireLocal(uuid.test(thread) && !loadPolicy(kind) && compileWorkflow(text, config, Date.now()).name === plan);
    requireLocal(binding === bindingID() && thread === requireCoordinator());
    writePolicy(kind, { thread, binding, id: randomUUID(), config, grants: ["submit", "revise", "show"] });
    return { plan, authorized: true };
  }
  if (action === "inspect" || action === "show") {
    const ctx = action === "show" && coordinator(plan, kind, action).ctx;
    const db = workflowStore(true);
    try {
      return ctx ? workflowView(db, ctx) : inspectWorkflow(db, plan);
    } finally {
      db.close();
    }
  }
  const { ctx, config } = coordinator(plan, kind, action);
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

export async function watchWorkflow(args) {
  requireLocal(args.length === 2);
  let last;
  for (;;) {
    const view = workflowCommand(["show", args[1]]);
    const output = describe(view);
    if (output !== last) process.stdout.write(output + "\n");
    if (!process.stdout.isTTY || ["completed", "expired"].includes(view.status)) return;
    last = output;
    await delay(2000);
  }
}
