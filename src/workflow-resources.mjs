import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { deserialize, serialize } from "node:v8";
import { digest } from "./local-policy.mjs";
import { atomic } from "./private-db.mjs";
import { local } from "./worker-state.mjs";
import { run } from "./runtime.mjs";
import { createWorkspace, worktree } from "./workspace.mjs";
import { candidateSnapshot, removedSnapshot, retirementSnapshot } from "./worker-candidate.mjs";
import { repoOf } from "./workflow-events.mjs";

function requireJob(ok) {
  if (!ok) throw new Error("Workflow resource changed or unconfirmed. Preserve and reconcile.");
}

// Frozen checkout helpers consult cwd. Only run the listed operations in a child rooted at the target.
const repoOptions = { timeout: 60000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 };
const execFileAsync = promisify(execFile);

export function repoOperations(meta, ...operations) {
  if (meta.main) {
    const operation = operations.find(fn => fn.name === process.argv[2]);
    requireJob(operation);
    process.stdout.write(serialize(operation(...deserialize(readFileSync(0)))));
  }
  return (repo, operation, ...args) => {
    if (repo === repoOf()) return operation(...args);
    const result = spawnSync(process.execPath, [meta.filename, operation.name], {
      ...repoOptions, cwd: repo, input: serialize(args),
    });
    requireJob(!result.error && result.status === 0);
    return deserialize(result.stdout);
  };
}

const snapshots = { candidate: candidateSnapshot, retirement: retirementSnapshot, removed: removedSnapshot };

function snapshotData(job, commit, kind) {
  const view = snapshots[kind](job, commit);
  const { path } = job.workspace;
  let stamp;
  if (kind !== "removed") {
    // Preserve the in-process guard against same-byte rewrites and replaced worktree metadata.
    const dir = run("git", ["-C", path, "rev-parse", "--absolute-git-dir"]).trimEnd();
    const watched = [dir, ...["HEAD", "gitdir", "commondir", "index"].map(file => join(dir, file)),
      path, ...readdirSync(path, { recursive: true }).sort().map(file => join(path, file))];
    stamp = digest([commit, watched.map(file => {
      const { dev, ino, ctimeNs, mtimeNs, mode, size } = lstatSync(file, { bigint: true });
      return [file, dev, ino, ctimeNs, mtimeNs, mode, size].join("/");
    })]);
  }
  view.unchanged();
  return { hash: view.hash, files: view.files, stamp };
}

export function checkSnapshot(job, kind, capture = workflowSnapshot) {
  const commit = kind === "end-to-end" ? run("git", ["-C", job.workspace.path, "rev-parse", "HEAD"]).trim() : undefined;
  const view = capture(job, commit, "candidate");
  requireJob(view.hash === job.candidate);
  return view;
}

function checkStamp(job, kind) {
  return checkSnapshot(job, kind, snapshotData).stamp;
}

const inRepo = repoOperations(import.meta, snapshotData, checkStamp, createWorkspace, worktree);

// Even a local candidate capture runs synchronous Git plumbing. Keep it off the async host's event loop.
export async function checkSnapshotAsync(job, kind) {
  const repo = repoOf(job);
  async function capture() {
    const input = serialize([job, kind]);
    const result = execFileAsync(process.execPath, [import.meta.filename, checkStamp.name],
      { ...repoOptions, cwd: repo, encoding: "buffer" });
    const { child } = result;
    child.stdin.on("error", () => child.kill("SIGKILL"));
    child.stdin.end(input);
    try {
      return deserialize((await result).stdout);
    } catch {
      throw new Error("Cannot verify workflow test candidate.");
    }
  }
  const stamp = await capture();
  return { async unchanged() { requireJob(await capture() === stamp); } };
}

export function workflowSnapshot(job, commit, kind = job.state === "removed" ? "removed" : "candidate") {
  const repo = repoOf(job);
  if (repo === repoOf()) return snapshots[kind](job, commit);
  const capture = () => inRepo(repo, snapshotData, job, commit, kind);
  const { hash, files, stamp } = capture();
  return { hash, files: Object.freeze(files.map(Object.freeze)), unchanged() {
    const next = capture();
    requireJob(job.repo === repo && hash === next.hash && stamp === next.stamp);
    return true;
  } };
}

export function resource(db, id, repo = process.cwd()) {
  const row = db.prepare("SELECT data FROM allocations WHERE repo=? AND id=?").get(repo, id);
  if (!row) return;
  const job = JSON.parse(row.data);
  requireJob(job.repo === repo && job.id === id);
  return job;
}

function save(db, job, changes) {
  const data = JSON.stringify({ ...job, ...changes });
  db.prepare("INSERT INTO allocations VALUES(?,?,?) ON CONFLICT(repo,id) DO UPDATE SET data=excluded.data")
    .run(job.repo, job.id, data);
  return JSON.parse(data);
}

function ownership({ path }) {
  return digest([path, join(path, ".git")].map(file => {
    const { dev, ino, birthtimeNs } = lstatSync(file, { bigint: true });
    return [dev, ino, birthtimeNs].join("/");
  }));
}

// ctx comes from the trusted local executor. No caller-supplied event can replace its checks.
function check(ctx, job, action) {
  requireJob(job && job.binding === ctx.binding && job.policy === ctx.policy && job.plan === ctx.plan &&
    job.base === ctx.base && job.repo === repoOf(ctx));
  if (["reserve", "launch", "repair"].includes(action))
    requireJob(Number.isSafeInteger(ctx.deadline) && ctx.now() < ctx.deadline);
  requireJob(ctx.check(job, action) === true);
  if (job.tree && job.workspace && action !== "removed") requireJob(ownership(job.workspace) === job.ownership);
}

function current(db, ctx, expected, action, ...states) {
  const job = resource(db, expected.id, repoOf(ctx));
  requireJob(isDeepStrictEqual(job, expected) && states.includes(job.state));
  check(ctx, job, action);
  return job;
}

export function enqueue(db, ctx, { id, role, template, worker, source }) {
  const { binding, policy, plan, base } = ctx;
  requireJob([binding, policy, plan].every(v => typeof v === "string" && v.length) &&
    [id, template, worker].every(v => typeof v === "string" && local.test(v)) &&
    ["developer", "reviewer"].includes(role) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base));
  return atomic(db, () => {
    const job = { id, role, template, worker, binding, policy, plan, base, repo: repoOf(ctx) };
    if (source !== undefined) {
      requireJob(role === "reviewer" && typeof source === "string" && local.test(source));
      job.source = source;
    }
    check(ctx, job, "reserve");
    const existing = resource(db, id, job.repo);
    if (existing) {
      requireJob(Object.entries(job).every(([key, value]) => existing[key] === value));
      return existing;
    }
    return save(db, job, { state: "queued", attempt: randomUUID(), generation: 1,
      repairs: 0, busy: false, window: false, tree: false });
  });
}

function capacity(db, ctx, job) {
  const rows = db.prepare("SELECT data FROM allocations").all().map(r => JSON.parse(r.data));
  const repo = rows.filter(r => r.repo === job.repo);
  const groups = { machine: rows, repository: repo, plan: repo.filter(r => r.plan === job.plan),
    template: repo.filter(r => r.template === job.template) };
  return Object.entries(groups).every(([key, jobs]) => {
    const limits = ctx.limits[key];
    const room = (kind, predicate) => Number.isSafeInteger(limits[kind]) &&
      jobs.filter(predicate).length < limits[kind];
    return room(job.role, r => r.role === job.role && r.busy) &&
      room("windows", r => r.window) &&
      (job.tree || job.role !== "developer" || room("trees", r => r.tree));
  });
}

function snapshot(job) {
  const view = workflowSnapshot(job, undefined, "retirement");
  requireJob(view.hash === job.snapshot);
  return view;
}

function released(ctx, job) {
  const seen = ctx.observe(job);
  requireJob(seen?.attempt === job.attempt && seen.proof === job.proof &&
    seen.ended === true && seen.gone === true && seen.released === true);
}

export function startJob(db, ctx, id, attempt) {
  const slot = atomic(db, () => {
    const job = resource(db, id, repoOf(ctx));
    check(ctx, job, "reserve");
    requireJob(job.attempt === attempt);
    if (job.state !== "queued" || !capacity(db, ctx, job)) return { existing: job };
    return { fresh: save(db, job, { state: "starting", busy: true, window: true,
      tree: job.role === "developer" }) };
  });
  if (slot.existing) return slot.existing;

  // Commit before each external effect. An interrupted start is never launchable again.
  let job = slot.fresh;
  if (job.tree && !job.workspace) {
    check(ctx, job, "launch");
    const name = "wm-" + id;
    const target = { sha: job.base };
    const workspace = ctx.create ? ctx.create(name, target) : inRepo(job.repo, createWorkspace, name, target);
    requireJob(workspace.name === name && workspace.sha === job.base &&
      workspace.path === join(job.repo, ".worktrees", name));
    const view = workflowSnapshot({ repo: job.repo, workspace }, undefined, "retirement");
    requireJob(!view.files.length);
    job = atomic(db, () => {
      current(db, ctx, job, "launch", "starting");
      view.unchanged();
      return save(db, job, { workspace, ownership: ownership(workspace), snapshot: view.hash });
    });
  }
  const view = job.tree && snapshot(job);
  if (job.previous) released(ctx, job.previous);
  current(db, ctx, job, "launch", "starting");
  if (view) view.unchanged();
  const handle = ctx.launch(job);
  requireJob(handle?.instance === job.attempt);
  return atomic(db, () => {
    current(db, ctx, job, "launch", "starting");
    return save(db, job, { handle, previous: undefined, state: "running" });
  });
}

export function reconcileJob(db, ctx, expected) {
  const job = current(db, ctx, expected, "release", "running", "idle", "closing");
  const seen = ctx.observe(job);
  requireJob(seen?.attempt === job.attempt && seen.ended === true && /^[0-9a-f]{64}$/.test(seen.proof));
  const view = job.tree ? workflowSnapshot(job, undefined, "retirement") : null;
  const candidate = view?.files.length ? digest([job.base, view.files]) : null;
  if (job.state !== "running")
    requireJob(job.proof === seen.proof && job.snapshot === view?.hash && job.candidate === candidate);
  return atomic(db, () => {
    current(db, ctx, job, "release", "running", "idle", "closing");
    view?.unchanged();
    if (job.state === "running") {
      db.prepare("INSERT INTO rounds VALUES(?,?,?,?,?,?,?,?)").run(job.repo, job.id, job.attempt,
        job.generation, job.worker, candidate, view?.hash ?? null, seen.proof);
      const { viewer, turn, pid } = job.handle;
      if (viewer && (turn || pid)) {
        const record = db.prepare("INSERT INTO flow_checks VALUES(?,?,?)");
        record.run(job.attempt, "turn", JSON.stringify(digest([viewer, turn ?? pid])));
        record.run(job.attempt, "viewer", JSON.stringify(digest(viewer.toLowerCase())));
      }
    }
    const closed = seen.gone === true && (!job.tree || seen.released === true);
    const state = closed ? "closed" : job.state === "closing" ? "closing" : "idle";
    return save(db, job, { state, busy: false, window: !closed,
      ended: job.ended ?? ctx.now(), proof: seen.proof, candidate, snapshot: view?.hash });
  });
}

export function retireWindow(db, ctx, expected) {
  const job = current(db, ctx, expected, "close", "idle");
  requireJob(Number.isSafeInteger(ctx.windowDelay) && ctx.windowDelay >= 0 &&
    ctx.now() - job.ended >= ctx.windowDelay);
  const view = job.tree && snapshot(job);
  const reserved = atomic(db, () => {
    current(db, ctx, job, "close", "idle");
    return save(db, job, { state: "closing" });
  });
  current(db, ctx, reserved, "close", "closing");
  if (view) view.unchanged();
  ctx.close(reserved);
  return reconcileJob(db, ctx, reserved);
}

function verdict(ctx, job, expected) {
  const result = ctx.verify(job);
  requireJob(job.tree && result?.attempt === job.attempt && result.candidate === job.candidate &&
    result.verdict === expected);
  return result;
}

export function returnJob(db, ctx, expected, next) {
  const job = current(db, ctx, expected, "repair", "closed");
  if (!Number.isSafeInteger(ctx.repairs) || job.repairs >= ctx.repairs) throw new Error("Repair budget exhausted.");
  verdict(ctx, job, "changes");
  const view = snapshot(job);
  if (next !== undefined) {
    check(ctx, job, "transfer");
    requireJob(typeof next === "string" && local.test(next) && next !== job.worker &&
      isDeepStrictEqual(ctx.transfer, { attempt: job.attempt, from: job.worker, to: next }));
  }
  released(ctx, job);
  return atomic(db, () => {
    current(db, ctx, job, "repair", "closed");
    view.unchanged();
    return save(db, job, { state: "queued", attempt: randomUUID(), repairs: job.repairs + 1,
      worker: next ?? job.worker, generation: job.generation + (next ? 1 : 0),
      previous: job, handle: undefined, ended: undefined, proof: undefined });
  });
}

export function acceptJob(db, ctx, expected) {
  const job = current(db, ctx, expected, "accept", "closed");
  const { commit } = verdict(ctx, job, "pass");
  requireJob(commit);
  const view = workflowSnapshot(job, commit);
  requireJob(view.hash === job.candidate);
  released(ctx, job);
  return atomic(db, () => {
    current(db, ctx, job, "accept", "closed");
    view.unchanged();
    return save(db, job, { state: "accepted", commit, accepted: ctx.now() });
  });
}

export function retireTree(db, ctx, expected) {
  const job = current(db, ctx, expected, "retire", "accepted");
  requireJob(Number.isSafeInteger(ctx.treeDelay) && ctx.treeDelay >= 0 &&
    ctx.now() - job.accepted >= ctx.treeDelay);
  const { path } = job.workspace;
  const view = workflowSnapshot(job, job.commit);
  const review = verdict(ctx, job, "pass");
  requireJob(review.dependencies === 0 && review.commit === job.commit && view.hash === job.candidate);
  released(ctx, job);
  const reserved = atomic(db, () => {
    current(db, ctx, job, "retire", "accepted");
    view.unchanged();
    return save(db, job, { state: "removing" });
  });
  released(ctx, job);
  current(db, ctx, reserved, "retire", "removing");
  view.unchanged();
  run("git", ["-C", job.repo, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "worktree", "remove", "--", path]);
  return recoverJob(db, ctx, reserved);
}

// A lookup may prove an earlier side effect, never perform it a second time.
export function recoverJob(db, ctx, expected) {
  if (expected.state === "starting") {
    const job = current(db, ctx, expected, "recover", "starting");
    requireJob(!job.tree || job.workspace);
    const handle = ctx.find(job);
    requireJob(handle?.instance === job.attempt);
    return atomic(db, () => {
      current(db, ctx, job, "recover", "starting");
      return save(db, job, { handle, previous: undefined, state: "running" });
    });
  }
  const job = current(db, ctx, expected, "removed", "removing");
  const { name, path } = job.workspace;
  requireJob(!inRepo(job.repo, worktree, name) && !lstatSync(path, { throwIfNoEntry: false }) &&
    run("git", ["-C", job.repo, "rev-parse", "refs/heads/" + name]).trim() === job.commit);
  return atomic(db, () => {
    current(db, ctx, job, "removed", "removing");
    return save(db, job, { state: "removed", tree: false });
  });
}
