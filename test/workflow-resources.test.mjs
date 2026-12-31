import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const home = realpathSync(mkdtempSync(join(tmpdir(), "r8-resources-")));
process.env.HOME = home;
assert.equal(homedir(), home);
process.env.GIT_CONFIG_NOSYSTEM = "1";
const { digest } = await import("../src/local-policy.mjs");
const { candidateSnapshot } = await import("../src/worker-candidate.mjs");
const { workflowStore } = await import("../src/workflow-store.mjs");
const { enqueue, startJob, reconcileJob, returnJob, acceptJob, retireTree, retireWindow, recoverJob, resource } =
  await import("../src/workflow-resources.mjs");

const cap = { developer: 2, reviewer: 2, trees: 5, windows: 6 };
const testClock = 10_000;
function fixture(t) {
  const cwd = process.cwd();
  const root = join(home, "repo");
  mkdirSync(root, { recursive: true });
  process.chdir(root);
  const db = workflowStore();
  t.after(() => {
    db.close();
    process.chdir(cwd);
    rmSync(home, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  writeFileSync("a", "base");
  writeFileSync(".gitignore", ".worktrees/\nignored\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  let now = testClock;
  const clock = ms => now += ms;
  const calls = [];
  const ctx = {
    binding: "original", policy: "local", plan: "work", base, deadline: now + 1000000,
    limits: { machine: cap, repository: cap, plan: cap, template: cap },
    repairs: 2, windowDelay: 600, treeDelay: 1000,
    now: () => now,
    check(job) { return job.binding === "original"; },
    create(name, dest) {
      const path = join(root, ".worktrees", name);
      git("worktree", "add", "-qb", name, path, dest.sha);
      return { ...dest, name, path };
    },
    launch(job) { calls.push(job.attempt); return { instance: job.attempt }; },
    observe(job) { return { attempt: job.attempt, ended: true, gone: true, released: true, proof: digest(job.attempt) }; },
    verify(job) { return { attempt: job.attempt, candidate: job.candidate, verdict: "changes" }; },
  };
  function queue(id, changes = {}, owner = ctx) {
    return enqueue(db, owner, { id, role: "developer", template: "builder", worker: "pine", ...changes });
  }
  const launch = id => startJob(db, ctx, id, resource(db, id).attempt);
  const end = job => reconcileJob(db, ctx, job);
  return { db, ctx, root, git, queue, launch, end, calls, clock, base };
}

test("capacity, duplicate PR and restart never provision twice or inherit an unknown launch", t => {
  const { db, ctx, queue, launch, calls, root } = fixture(t);
  ctx.limits.plan = { ...cap, developer: 1 };
  const a = queue("pr-4");
  assert.equal(queue("pr-4").attempt, a.attempt);
  assert.throws(() => queue("pr-4", { worker: "other" }));
  assert.throws(() => queue("pr-4", {}, { ...ctx, binding: "rebound" }));
  queue("pr-5");
  ctx.launch = job => { calls.push(job.attempt); throw Error("lost response"); };
  assert.throws(() => launch("pr-4"), /lost response/);
  assert.equal(resource(db, "pr-4").state, "starting");
  assert.equal(launch("pr-5").state, "queued");
  assert.equal(existsSync(join(root, ".worktrees/wm-pr-5")), false);
  const again = workflowStore();
  try {
    assert.equal(startJob(again, ctx, "pr-4", a.attempt).state, "starting");
    assert.equal(startJob(again, ctx, "pr-5", resource(db, "pr-5").attempt).state, "queued");
    assert.deepEqual(calls, [a.attempt]);
  } finally { again.close(); }
});

test("same writer repairs in place, succession requires handover and extinction of old rights", t => {
  const { db, ctx, queue, launch, end, clock, git } = fixture(t);
  queue("draft");
  const first = launch("draft");
  const path = first.workspace.path;
  writeFileSync(join(path, "a"), "first");
  const original = ctx.observe;
  ctx.observe = job => ({ ...original(job), gone: false });
  const idle = end(first);
  assert.equal(idle.state, "idle");
  assert.equal(idle.busy, false);
  assert.equal(idle.window, true);
  assert.throws(() => returnJob(db, ctx, idle, "next"));
  ctx.observe = original;
  clock(610);
  const closed = end(idle);
  assert.throws(() => returnJob(db, ctx, closed, "next"));
  returnJob(db, ctx, closed);
  const repair = launch("draft");
  assert.deepEqual(repair.workspace, first.workspace);
  assert.equal(repair.worker, first.worker);
  assert.equal(repair.generation, 1);
  assert.notEqual(repair.attempt, first.attempt);
  assert.throws(() => end(first));
  writeFileSync(join(path, "a"), "second");
  const ready = end(repair);
  ctx.transfer = { attempt: ready.attempt, from: "pine", to: "next" };
  ctx.observe = job => ({ ...original(job), released: false });
  assert.throws(() => returnJob(db, ctx, ready, "next"));
  ctx.observe = original;
  const successor = returnJob(db, ctx, ready, "next");
  assert.equal(successor.generation, 2);
  assert.equal(successor.worker, "next");
  assert.equal(launch("draft").workspace.path, path);
  assert.throws(() => end(repair));
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 2);
  assert.equal(db.prepare("SELECT count(DISTINCT candidate) AS n FROM rounds").get().n, 2);
  writeFileSync(join(path, "a"), "third");
  assert.throws(() => returnJob(db, ctx, end(resource(db, "draft"))), /budget/);
});

test("tree release requires an accepted commit, no dependencies, retention and rechecked clean files", t => {
  const { db, ctx, queue, launch, end, clock, git } = fixture(t);
  ctx.limits.repository = { ...cap, trees: 1 };
  queue("build");
  const job = launch("build");
  const { path, name } = job.workspace;
  const edit = file => writeFileSync(join(path, file), "new");
  edit("a");
  const closed = end(job);
  queue("next", { worker: "oak" });
  assert.equal(launch("next").state, "queued");
  assert.throws(() => retireTree(db, ctx, closed));
  git("-C", path, "commit", "-am", "pass", "-q");
  const commit = git("-C", path, "rev-parse", "HEAD");
  assert.equal(candidateSnapshot(job, commit).hash, closed.candidate);
  assert.throws(() => acceptJob(db, ctx, closed));
  ctx.verify = j => ({ attempt: j.attempt, candidate: j.candidate, verdict: "pass", commit, dependencies: 0 });
  const accepted = acceptJob(db, ctx, closed);
  assert.throws(() => retireTree(db, ctx, accepted));
  clock(1001);
  const verify = ctx.verify;
  ctx.verify = j => ({ ...verify(j), dependencies: 1 });
  assert.throws(() => retireTree(db, ctx, accepted));
  ctx.verify = verify;
  for (const file of ["extra", "ignored", "a"]) {
    edit(file);
    if (file === "a") writeFileSync(join(path, file), "user edits");
    assert.throws(() => retireTree(db, ctx, accepted));
    assert.ok(existsSync(join(path, file)));
    if (file === "a") git("-C", path, "restore", "a");
    else rmSync(join(path, file));
  }
  const observe = ctx.observe;
  ctx.observe = job => ({ ...observe(job), gone: false, released: false });
  assert.throws(() => retireTree(db, ctx, accepted));
  assert.ok(existsSync(path));
  ctx.observe = observe;
  const check = ctx.check;
  ctx.check = () => { throw Error("takeover"); };
  assert.throws(() => retireTree(db, ctx, accepted), /takeover/);
  ctx.check = check;
  assert.equal(launch("next").state, "queued");
  assert.equal(retireTree(db, ctx, accepted).state, "removed");
  assert.equal(existsSync(path), false);
  assert.equal(git("rev-parse", name), commit);
  assert.equal(launch("next").state, "running");
});

test("machine, repository, plan and template ceilings include retained pages and separate reviews", t => {
  const { db, ctx, queue, launch, end } = fixture(t);
  ctx.limits.machine = { ...cap, windows: 3 };
  ctx.limits.template = { ...cap, reviewer: 1 };
  for (const id of ["one", "two", "three"])
    queue(id, { role: "reviewer", worker: id, template: id === "three" ? "extra" : "audit" });
  const first = launch("one");
  assert.equal(first.tree, false);
  assert.equal(launch("two").state, "queued");
  assert.equal(launch("three").state, "running");
  queue("dev");
  launch("dev");
  const observe = ctx.observe;
  ctx.observe = j => ({ ...observe(j), gone: false });
  const idle = end(first);
  assert.equal(launch("two").state, "queued");
  ctx.observe = observe;
  end(idle);
  assert.equal(launch("two").state, "running");
  assert.equal(resource(db, "one").window, false);
});

test("two processes racing for the last global slot admit one across checkouts", async t => {
  const { ctx, queue, root } = fixture(t);
  ctx.limits.machine = { ...cap, reviewer: 1 };
  const sibling = join(root, "..", "other");
  mkdirSync(sibling);
  queue("one", { role: "reviewer" });
  process.chdir(sibling);
  queue("two", { role: "reviewer" });
  process.chdir(root);
  const dir = new URL("../src/", import.meta.url);
  async function compete(id, cwd) {
    const code = `
      import { startJob, resource } from "${dir}workflow-resources.mjs";
      import { workflowStore } from "${dir}workflow-store.mjs";
      const db = workflowStore();
      const ctx = { ...${JSON.stringify(ctx)}, now: () => 10000, check: () => true, launch: j => ({ instance: j.attempt }) };
      console.log(startJob(db, ctx, "${id}", resource(db, "${id}").attempt).state);
      db.close();`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { cwd, stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    child.stdout.on("data", chunk => text += chunk);
    assert.equal((await once(child, "close"))[0], 0);
    return text.trim();
  }
  assert.deepEqual((await Promise.all([compete("one", root), compete("two", sibling)])).sort(), ["queued", "running"]);
});


test("an uncertain close is not repeated and cannot release a still-live writer", t => {
  const { db, ctx, queue, launch, end, clock } = fixture(t);
  queue("page");
  const job = launch("page");
  const observe = ctx.observe;
  ctx.observe = j => ({ ...observe(j), gone: false, released: false });
  const idle = end(job);
  assert.equal(idle.candidate, null);
  let closes = 0;
  ctx.close = () => { closes++; throw Error("unconfirmed"); };
  assert.throws(() => retireWindow(db, ctx, idle));
  assert.equal(closes, 0);
  clock(601);
  assert.throws(() => retireWindow(db, ctx, idle), /unconfirmed/);
  assert.throws(() => retireWindow(db, ctx, idle));
  const closing = resource(db, "page");
  assert.equal(closing.state, "closing");
  assert.equal(closes, 1);
  ctx.observe = j => ({ ...observe(j), released: false });
  assert.equal(end(closing).state, "closing");
  ctx.observe = observe;
  assert.equal(end(closing).state, "closed");
  assert.equal(db.prepare("SELECT count(*) n FROM rounds").get().n, 1);
});

test("replaced worktree with identical bytes, takeover and dirty queued repairs never relaunch", t => {
  const { db, ctx, queue, launch, end, git, calls } = fixture(t);
  queue("owner");
  const job = launch("owner");
  const { path, name } = job.workspace;
  writeFileSync(join(path, "a"), "draft");
  const closed = end(job);
  returnJob(db, ctx, closed);
  writeFileSync(join(path, "a"), "manual");
  assert.throws(() => launch("owner"));
  assert.equal(calls.length, 1);
  queue("moved");
  const second = launch("moved");
  const other = second.workspace;
  const original = other.path + "-manual";
  git("worktree", "move", other.path, original);
  git("-C", original, "switch", "--detach");
  git("worktree", "add", "-q", other.path, other.name);
  writeFileSync(join(other.path, "a"), "draft");
  assert.throws(() => end(second));
  assert.equal(resource(db, "moved").state, "running");
  assert.equal(git("-C", path, "branch", "--show-current"), name);
});

test("missing local permission, expired requests and stale attempts cannot start", t => {
  const { ctx, db, queue, calls } = fixture(t);
  const job = queue("safe");
  assert.throws(() => startJob(db, ctx, job.id, "old"));
  assert.throws(() => startJob(db, { ...ctx, deadline: testClock }, job.id, job.attempt));
  assert.throws(() => startJob(db, { ...ctx, check: () => false }, job.id, job.attempt));
  assert.deepEqual(calls, []);
  assert.equal(resource(db, job.id).state, "queued");
});

test("a queued new round rechecks the original writer immediately before launch", t => {
  const { db, ctx, queue, launch, end, calls } = fixture(t);
  queue("again");
  const j = launch("again");
  writeFileSync(join(j.workspace.path, "a"), "draft");
  returnJob(db, ctx, end(j));
  const observe = ctx.observe;
  ctx.observe = job => ({ ...observe(job), released: false });
  assert.throws(() => launch("again"));
  assert.equal(calls.length, 1);
});

test("a lost launch response needs a verified original handle, never a second launch", t => {
  const { db, ctx, queue, launch, calls } = fixture(t);
  queue("lost");
  const real = ctx.launch;
  let handle;
  ctx.launch = j => {
    handle = real(j);
    throw Error("lost");
  };
  assert.throws(() => launch("lost"), /lost/);
  const job = resource(db, "lost");
  ctx.find = () => ({ instance: "other" });
  assert.throws(() => recoverJob(db, ctx, job));
  ctx.find = () => handle;
  assert.equal(recoverJob(db, ctx, job).state, "running");
  assert.throws(() => recoverJob(db, ctx, job));
  assert.equal(calls.length, 1);
});

test("lost final acknowledgement of removal rechecks absence and the retained branch", t => {
  const { db, ctx, git, queue, launch, end } = fixture(t);
  queue("removed");
  const job = launch("removed");
  const { path, name } = job.workspace;
  writeFileSync(join(path, "a"), "new");
  const closed = end(job);
  git("-C", path, "commit", "-qam", "candidate");
  const commit = git("-C", path, "rev-parse", "HEAD");
  ctx.verify = j => ({ attempt: j.attempt, candidate: j.candidate, verdict: "pass", commit, dependencies: 0 });
  const accepted = acceptJob(db, ctx, closed);
  ctx.treeDelay = 0;
  ctx.check = (j, action) => action !== "removed";
  assert.throws(() => retireTree(db, ctx, accepted));
  const removing = resource(db, job.id);
  assert.equal(removing.state, "removing");
  assert.equal(removing.tree, true);
  ctx.check = () => true;
  mkdirSync(path);
  assert.throws(() => recoverJob(db, ctx, removing));
  rmSync(path, { recursive: true });
  assert.equal(recoverJob(db, ctx, removing).tree, false);
  assert.equal(git("rev-parse", name), commit);
});
