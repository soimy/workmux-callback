import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";
import { capabilitiesFor, getAdapter, probeAdapters } from "./adapters/index.mjs";
import { parseEvent } from "./headless.mjs";
import { digest, loadPolicy, operator, privateDirectory } from "./local-policy.mjs";
import { atomic } from "./private-db.mjs";
import { resolveSession, run, uuid } from "./runtime.mjs";
import { checkTitle } from "./worker-label.mjs";
import { local } from "./worker-state.mjs";
import { readConfig } from "./workflow-cli.mjs";
import { boundedText, compileWorkflow, coordinatorSession, selectAgent, validateGrant } from "./workflow-config.mjs";
import { workflowGrant } from "./workflow-coordinator.mjs";
import { checkNewPlan, createFlow } from "./workflow-events.mjs";
import { runWorkflow } from "./workflow-host.mjs";
import { repoOperations } from "./workflow-resources.mjs";
import { workflowStore } from "./workflow-store.mjs";

const prompts = {
  dev: "在原工作树实际修改指定文件，逐项落实任务说明和退回的反例。运行 node --test 加指定的测试文件。" +
    "tests 简述实际测试结果，不操作 Git。",
  review: "读取审核目录的 SUMMARY.md、candidate.json 和 before/、after/，逐文件核对需求、差异和 localTest。" +
    "审核目录仅含 SUMMARY.md、candidate.json 和 before/、after/（不含测试源码，测试结果以 localTest 为准），不要在 result 或 tests 中粘贴 64 位哈希或目录路径。" +
    "优先使用内置只读文件读取工具，无内置文件读取工具时仅可用只读查看命令读取本目录文件。" +
    "严禁修改文件、执行候选代码、运行测试、联网或调用 MCP。发现缺陷在 result 给出具体反例。" +
    "无论 pass 还是 changes，passed 都必须填 true。64 位哈希只写在 candidate 字段。",
  lead: "根据 goal 在 allowedFiles 内规划最少的步骤。目录规则须展开为具体文件。每步给出完整 brief 和 needs 数组，" +
    "只依赖更早的步骤。每步均以仓库原始 HEAD 为基线。developer 用 dev，reviewer 用 review，validator 用 node。" +
    "仅输出含 steps 的 JSON，不调用工具。",
};

function requireQuick(ok, message = "Invalid workflow quick options.") {
  if (!ok) throw new Error(message);
}

function planName() {
  let suffix;
  // checkTitle rejects six consecutive digits.
  do suffix = randomBytes(3).toString("hex"); while (/^\d+$/.test(suffix));
  return "quick-" + suffix;
}

function list(value) {
  const items = Array.isArray(value) ? value : [value];
  requireQuick(items.length && items.every(item => typeof item === "string"));
  return items.flatMap(item => item.split(","));
}

function readSteps(file) {
  const parsed = parseEvent('{"steps":' + readConfig(file) + "}");
  requireQuick(Object.keys(parsed).length === 1 && Array.isArray(parsed.steps) && parsed.steps.length > 0);
  for (const step of parsed.steps)
    requireQuick(step && Object.keys(step).every(key => ["id", "brief", "files", "needs"].includes(key)) &&
      boundedText(step.brief) && Array.isArray(step.files) && (step.needs === undefined || Array.isArray(step.needs)));
  return parsed.steps;
}

function profileFor(options, repo) {
  function number(key, fallback, min, max) {
    const value = options[key] ?? fallback;
    requireQuick(/^(0|[1-9]\d*)$/.test(value) && value >= min && value <= max, "Invalid --" + key + ".");
    return Number(value);
  }
  const parallel = number("parallel", 1, 1, 8);
  const agent = (key, role, permission) => ({
    harness: options[key], model: options[key + "-model"] ?? "default", role, permission,
    prompt: options[key + "-prompt"] ?? prompts[key], concurrency: role === "coordinator" ? 1 : parallel,
  });
  const agents = { dev: agent("dev", "developer", "workspace-write"), review: agent("review", "reviewer", "read-only") };
  const name = options.name ?? planName();
  checkTitle(name);
  requireQuick(local.test(name) && !["constructor", "prototype"].includes(name));
  const workflow = { name };
  const lead = options.lead !== undefined;
  const file = options["steps-file"];
  if (lead || file !== undefined)
    requireQuick(["files", "brief", "step-id"].every(key => options[key] === undefined));
  if (lead) {
    requireQuick(file === undefined && boundedText(options.goal));
    agents.lead = agent("lead", "coordinator", "intent");
    workflow.coordinator = "lead";
    workflow.allowedFiles = list(options.allow);
    workflow.maxSteps = number("max-steps", 3, 1, 32);
  } else {
    requireQuick(["allow", "goal", "max-steps", "lead-model", "lead-prompt"].every(key => options[key] === undefined));
    const steps = file === undefined
      ? [{ id: options["step-id"] ?? "step1", brief: options.brief, files: list(options.files) }]
      : readSteps(resolve(repo, file));
    workflow.steps = steps.map(({ id, brief, files, needs = [] }) => {
      requireQuick(boundedText(brief));
      return { id, brief, files, needs, developer: "dev", reviewer: "review", validator: "node" };
    });
  }
  const tests = list(options.test);
  const e2e = options.e2e === undefined ? tests : list(options.e2e);
  const artifacts = options.artifacts !== undefined ? list(options.artifacts) :
    workflow.steps?.length === 1 ? workflow.steps[0].files : [];
  const validators = { node: { tests, e2e, artifacts } };
  if (workflow.steps?.length > 1 && artifacts.length) {
    requireQuick(artifacts.every(path => workflow.steps.some(step => step.files.includes(path))));
    for (const [i, step] of workflow.steps.entries()) {
      if (i) step.validator = "node-" + i;
      validators[step.validator] = { tests, e2e, artifacts: artifacts.filter(path => step.files.includes(path)) };
    }
  }
  const resources = { developer: parallel, reviewer: parallel, windows: Math.max(2, parallel * 2),
    trees: number("trees", 1, 1, 8) };
  const policy = { minutes: number("minutes", 20, 1, 1440), repairs: number("repairs", 2, 0, 10),
    supplements: 0, calls: lead ? 1 : 0 };
  const profile = validateGrant(JSON.stringify({ agents, workflow, validators, resources, policy }));
  if (lead) {
    const allowed = (path, rule) => rule.endsWith("/") ? path.startsWith(rule) : path === rule;
    requireQuick(artifacts.every(path => workflow.allowedFiles.some(rule => allowed(path, rule))));
    requireQuick([...tests, ...e2e].every(path => !workflow.allowedFiles.some(rule =>
      allowed(path.toLowerCase(), rule.toLowerCase()))), "Tests overlap --allow.");
  }
  return profile;
}

function checkPolicy(plan) {
  requireQuick(loadPolicy(".workflow-" + plan) === undefined, "Workflow plan already authorized.");
}

const inRepo = repoOperations(import.meta, checkPolicy);

function checkVacant(repo, workflow, db) {
  inRepo(repo, checkPolicy, workflow.name);
  if (!db) return;
  requireQuick(!db.prepare("SELECT 1 FROM flows WHERE repo=? AND plan=?").get(repo, workflow.name),
    "Workflow plan already exists.");
  if (workflow.steps) checkNewPlan(db, workflow, repo);
  requireQuick(!db.prepare("SELECT 1 FROM flow_coordinates WHERE owner=?").get(digest(["quick", repo, workflow.name])),
    "Unconfirmed quick initialization. Reconcile before continuing.");
}

function checkout({ repo, remote, allowPush }, config) {
  const git = (...args) => run("git", ["--no-replace-objects", "-C", repo, ...args]);
  requireQuick(git("worktree", "list", "--porcelain", "-z").split("\0")[0] === "worktree " + repo,
    "Run in the primary checkout.");
  const head = git("rev-parse", "--verify", "HEAD").trim();
  const { tests, e2e } = config.validators.node;
  const paths = [...new Set([...tests, ...e2e])];
  const tracked = git("ls-tree", "-z", head, "--", ...paths).split("\0")
    .filter(row => /^100(?:644|755) blob /.test(row)).map(row => row.split("\t")[1]);
  requireQuick(paths.every(path => tracked.includes(path)), "Expected regular test files tracked at HEAD.");
  requireQuick(boundedText(remote) && /^[a-zA-Z0-9][\w.-]*$/.test(remote));
  let url;
  if (allowPush) {
    url = git("remote", "get-url", "--all", remote).trimEnd();
    requireQuick(url && !url.includes("\n") && url === git("remote", "get-url", "--push", "--all", remote).trimEnd());
  }
  return digest([head, url]);
}

function checkStorage(repo, workflow) {
  const storage = join(homedir(), ".workmux-callback");
  if (existsSync(storage)) {
    const dir = realpathSync(privateDirectory(false));
    requireQuick(dir !== repo && !dir.startsWith(repo + "/"));
  }
  using db = existsSync(join(storage, "workflow.sqlite")) ? workflowStore(true) : null;
  checkVacant(repo, workflow, db);
}

function summary({ repo, plan, session, goal, allowCommit, allowPush, allowRetire, remote }, config) {
  const { agents, workflow, resources, policy, validators: { node } } = config;
  const artifacts = [...new Set(Object.values(config.validators).flatMap(v => v.artifacts))];
  const clean = (text, limit = 240) => {
    const value = text.replace(/(?!\n)\p{Cc}|[\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
    return value.length > limit ? value.slice(0, limit) + "…（已截断）" : value;
  };
  const engine = agent => agent.harness + " / " + agent.model;
  const flag = enabled => enabled ? "【允许】" : "禁止";
  const scope = workflow.allowedFiles ? "允许修改 " + workflow.allowedFiles.join(", ") :
    workflow.steps.map(s => s.id + " → " + s.files.join(", ")).join("\n");
  return [
    "仓库 " + clean(repo.replaceAll("\n", " ")), "计划 " + plan + (agents.lead ? " · 自主协调员 " + engine(agents.lead) +
      "（初始化一次，最多 " + workflow.maxSteps + " 步）" : " · 当前对话直编"),
    "本地提交(--commit) " + flag(allowCommit) + "  推送远端(--push) " + flag(allowPush) + " " + clean(remote, 64),
    "回收工作树(--retire) " + flag(allowRetire),
    "开发 " + engine(agents.dev) + "  审核 " + engine(agents.review),
    "预算 " + policy.minutes + " 分钟，每步修复 " + policy.repairs + " 次，工作树 " + resources.trees +
      "，开发/审核各并发 " + resources.developer,
    "Rex " + (session ?? "无"), clean(scope, 500), "测试 " + clean(node.tests.join(", ")),
    "E2E " + clean(node.e2e.join(", ")), "产物 " + clean(artifacts.join(", ") || "无指定"),
    "任务文本（仅供核对）", clean(goal ?? workflow.steps.map(s => s.id + " " + s.brief).join("\n"), 400),
  ].join("\n");
}

function confirmDialog(message) {
  const title = "Workmux Callback · 授权本次工作流";
  const script = `on run argv
  display dialog (item 2 of argv) with title (item 1 of argv) buttons {"取消", "授权并运行"} default button "取消" cancel button "取消" with icon caution
end run`;
  try {
    const output = execFileSync("osascript", ["-e", script, title, message],
      { encoding: "utf8", stdio: "pipe", timeout: 300000 });
    // osascript terminates its single result record with one LF.
    return output.replace(/\n$/, "") === "button returned:授权并运行";
  } catch {
    return false;
  }
}

async function confirmTerminal(message, signal) {
  process.stderr.write(message + "\n请输入「授权并运行」确认，直接回车取消：");
  using lines = createInterface({ input: process.stdin, terminal: false, signal });
  for await (const line of lines) return line === "授权并运行";
  return false;
}

async function initialize(db, target, profile) {
  const { plan, repo, signal } = target;
  const owner = digest(["quick", repo, plan]);
  const id = randomUUID();
  atomic(db, () => {
    checkVacant(repo, profile.config.workflow, db);
    db.prepare("INSERT INTO flow_coordinates(id,owner) VALUES(?,?)").run(id, owner);
  });
  const agent = profile.agents.lead;
  const adapter = getAdapter(agent.harness);
  const handle = adapter.launch({ ...agent, cwd: repo, signal, timeoutMs: 120000,
    body: '只初始化本次会话，禁止调用工具，仅返回纯 JSON {"ready":true}' });
  const result = await handle.done;
  signal?.throwIfAborted();
  requireQuick(result.state === "completed", "Quick coordinator initialization unconfirmed.");
  const { session, answer, usage, proof } = adapter.verifyReceipt(handle, result.transcript);
  const ready = parseEvent(answer);
  requireQuick(usage && ready.ready === true && Object.keys(ready).length === 1 &&
    session.toLowerCase() !== process.env.CODEX_THREAD_ID?.toLowerCase(), "Invalid coordinator initialization receipt.");
  const thread = agent.harness === "codex" ? session : agent.harness + ":" + session;
  return { thread, setupUsage: { calls: 1, uncached: usage.uncached, output: usage.output }, finish() {
    requireQuick(db.prepare("UPDATE flow_coordinates SET owner=NULL, proof=? WHERE id=? AND owner=? AND proof IS NULL")
      .run(proof, id, owner).changes === 1);
  } };
}

export async function runQuickWorkflow(options, hooks = {}) {
  const { confirm = "dialog", remote = "origin", signal } = options;
  requireQuick(["dialog", "tty"].includes(confirm));
  if (confirm === "tty") operator();
  signal?.throwIfAborted();
  const repo = realpathSync(options.repo ?? process.cwd());
  const profile = profileFor(options, repo);
  const { name: plan, config, agents } = profile;
  const { workflow, policy } = config;
  const target = { repo, plan, remote, goal: options.goal, allowCommit: options.commit === true,
    allowPush: options.push === true, allowRetire: options.retire === true };
  const pin = checkout(target, config);
  checkStorage(repo, workflow);
  requireQuick(options.session === undefined || !options.session.startsWith("-"));
  if (options.session !== undefined) target.session = resolveSession(options.session);
  const harnesses = [...new Set(Object.values(agents).map(a => a.harness))];
  const capabilities = capabilitiesFor(probeAdapters(harnesses), agents);
  for (const key of Object.keys(agents)) selectAgent(profile, key, capabilities);
  const creator = uuid.test(process.env.CODEX_THREAD_ID) ? process.env.CODEX_THREAD_ID : undefined;
  const message = summary(target, config);
  const approved = hooks.confirm ? await hooks.confirm(message) :
    confirm === "tty" ? await confirmTerminal(message, signal) : confirmDialog(message);
  requireQuick(approved === true, "Quick workflow canceled or confirmation failed.");
  // Let signals queued during synchronous probes or the modal dialog reach the controller.
  await setImmediate();
  const timeout = AbortSignal.timeout(policy.minutes * 60000);
  target.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  target.signal.throwIfAborted();
  requireQuick(checkout(target, config) === pin, "Checkout or remote changed during confirmation.");
  using db = workflowStore();
  const setup = agents.lead && await initialize(db, target, profile);
  if (setup) requireQuick(checkout(target, config) === pin, "Checkout or remote changed during initialization.");
  target.signal.throwIfAborted();
  const thread = setup?.thread ?? creator ?? randomUUID();
  const grant = { quick: true, thread, ...(setup && creator && { creator }), id: randomUUID(), binding: randomUUID(), config,
    grants: agents.lead ? ["submit", "show"] : ["show"] };
  coordinatorSession(profile, thread);
  atomic(db, () => {
    setup?.finish();
    checkVacant(repo, workflow, db);
    const file = join(privateDirectory(), digest(repo) + ".workflow-" + plan + ".json");
    writeFileSync(file, JSON.stringify(grant), { mode: 0o600, flag: "wx", flush: true });
  });
  if (!agents.lead) {
    const ctx = { repo, plan, binding: grant.binding, policy: grant.id, now: Date.now,
      check: (_, action) => action === "submit" && digest(workflowGrant(plan, repo)) === digest(grant) };
    createFlow(db, ctx, compileWorkflow(JSON.stringify(config), config, ctx.now()));
  }
  // A serial plan can require multiple scheduler ticks per test, review and delivery.
  const steps = workflow.maxSteps ?? workflow.steps.length;
  const maxTicks = Math.max(200, steps * (policy.repairs + 1) * 20);
  const result = await runWorkflow({ ...target, maxTicks });
  return { ...result, ...(target.session && { session: target.session }), ...(setup && { setupUsage: setup.setupUsage }) };
}
