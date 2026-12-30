import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { identity, positive, viewer } from "./github-api.mjs";
import { active, atomic, load, subscription } from "./github-store.mjs";
import { inbox, uuid } from "./runtime.mjs";
import { requireCoordinator } from "./tickets.mjs";

export const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const dir = join(homedir(), ".workmux-callback");
const file = () => join(dir, digest(process.cwd()) + ".json");

export function operator() {
  if (!process.stdin.isTTY || process.env.CODEX_THREAD_ID)
    throw new Error("Requires a local maintainer terminal outside Codex.");
}

function privatePath(path, directory = false) {
  if (dir === process.cwd() || dir.startsWith(process.cwd() + "/"))
    throw new Error("Policy storage must be outside the checkout.");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
  )
    throw new Error("Expected private, owner-only GitHub policy storage.");
  return true;
}

function write(config) {
  if (!privatePath(dir, true)) mkdirSync(dir, { mode: 0o700 });
  privatePath(file());
  const temp = join(dir, randomUUID());
  writeFileSync(temp, JSON.stringify(config), { mode: 0o600, flag: "wx" });
  renameSync(temp, file());
}

function scope(sub) {
  if (!sub.thread || sub.status !== "active") throw new Error("Active GitHub route required.");
  const thread = requireCoordinator(sub.thread);
  // A -> B -> A must not revive the original permission.
  const binding = lstatSync(join(inbox, "coordinator.json"), { bigint: true });
  return digest([
    sub.host,
    sub.slug,
    sub.id,
    sub.root,
    thread,
    sub.version,
    String(binding.ino),
    String(binding.birthtimeNs),
  ]);
}

function validate(p) {
  const allowed = ["review", "post", "fix", "triage", "implement"];
  if (
    !Array.isArray(p.actions) ||
    !p.actions.length ||
    !p.actions.every((a) => allowed.includes(a)) ||
    (p.actions.some((a) => ["post", "fix"].includes(a)) && !p.actions.includes("review")) ||
    (p.actions.includes("implement") && !p.actions.includes("triage")) ||
    !Array.isArray(p.branches) ||
    p.actions.includes("fix") !== !!p.branches.length ||
    p.branches.some(
      (v) => !/^[1-9]\d*:[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(v) || v.includes(".."),
    ) ||
    !p.approvals ||
    typeof p.approvals !== "object" ||
    Array.isArray(p.approvals) ||
    !Number.isInteger(p.minutes) ||
    p.minutes < 0 ||
    p.minutes > 1440 ||
    !Number.isInteger(p.parallel) ||
    p.parallel < 1 ||
    p.parallel > 8 ||
    !/^[a-z0-9-]+$/.test(p.login ?? "") ||
    !uuid.test(p.id) ||
    !Number.isSafeInteger(p.since)
  )
    throw new Error(
      "Invalid GitHub policy. post/fix require review, fix requires --fix-branch N:REF, implement requires triage.",
    );
  positive(p.user);
  return p;
}

// An invalid or absent policy must leave the original notification path usable.
export function policy(sub) {
  try {
    if (!privatePath(dir, true) || !privatePath(file())) return;
    const p = JSON.parse(readFileSync(file(), "utf8"));
    if (p.scope === scope(sub)) return validate(p);
  } catch {
    return;
  }
}

export function permit(db, sub, id) {
  const p = policy(sub);
  if (!p || p.id !== id || !active(db, sub)) throw new Error("Inactive GitHub task policy.");
  return p;
}

export function planHash(t) {
  return digest([t.policy, t.number, t.revision, t.plan.text, t.plan.expires, t.plan.nonce]);
}

export function authorize(db, sub, t) {
  const p = permit(db, sub, t.policy);
  if (
    !p.actions.includes(t.action) ||
    (t.action === "implement" &&
      (!t.plan ||
        t.plan.expires <= Date.now() ||
        t.plan.hash !== planHash(t) ||
        p.approvals[t.number] !== t.plan.hash))
  )
    throw new Error("Missing permission or expired Issue plan.");
  return p;
}

export function verify(db, sub, p, knownRepo) {
  if (load(db, "until") > Date.now()) throw new Error("GitHub retry deferred.");
  const { repo, until } = knownRepo ?? identity(sub);
  if (until) throw Object.assign(new Error("GitHub quota exhausted."), { until });
  const user = viewer(sub);
  if (
    user.login !== p.login ||
    (p.user && user.id !== p.user) ||
    !(repo.permissions?.admin === true || repo.permissions?.maintain === true)
  )
    throw new Error("GitHub maintainer identity or permissions changed.");
  return { user: user.id, repo };
}

export function grant(p, task) {
  operator();
  p.approvals[task.number] = task.plan.hash;
  write(p);
}

export function configure(db, action, options) {
  if (action !== "preview") operator();
  if (action === "disable")
    return atomic(db, () => {
      if (privatePath(dir, true) && privatePath(file())) rmSync(file());
      return { enabled: false };
    });
  const sub = subscription(db);
  const login = options.as?.toLowerCase();
  if ([options.minutes, options.parallel].some((v) => v !== undefined && !/^\d+$/.test(v)))
    throw new Error("Invalid GitHub policy duration or parallelism.");
  const { user } = verify(db, sub, { login });
  const p = validate({
    id: randomUUID(),
    scope: scope(sub),
    since: Date.now(),
    login,
    user,
    minutes: Number(options.minutes ?? 60),
    parallel: Number(options.parallel ?? 2),
    actions: options.actions?.split(","),
    branches: options["fix-branch"]?.split(",") ?? [],
    approvals: {},
  });
  if (action === "enable")
    atomic(db, () => {
      if (!active(db, sub) || p.scope !== scope(sub)) throw new Error("GitHub route changed.");
      write(p);
    });
  return {
    enabled: action === "enable",
    preview: action === "preview",
    host: sub.host,
    repository: sub.slug,
    repositoryId: sub.id,
    login,
    user,
    actions: p.actions,
    branches: p.branches,
    parallel: p.parallel,
    ignoreAuthor: sub.ignoreAuthor,
    ignoreComments: sub.ignoreComments,
    ignoreBots: sub.ignoreBots,
    externalPR: p.actions.includes("review") ? { minutes: p.minutes, draft: "hold" } : "notify",
    ownPR: p.actions.includes("review")
      ? { minutes: 0, fixes: p.actions.includes("fix") ? 2 : 0 }
      : "notify",
    issue: p.actions.includes("triage") ? "private plan" : "notify",
    implementation: p.actions.includes("implement") ? "local plan approval required" : "disabled",
  };
}
