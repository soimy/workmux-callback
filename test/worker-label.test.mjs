import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const labels = new URL("../src/worker-label.mjs", import.meta.url).href;
const state = new URL("../src/worker-state.mjs", import.meta.url).href;
const runtime = new URL("../src/runtime.mjs", import.meta.url).href;
const base = "R6 标签验收 · 开发 · Codex";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-label-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const session = "session:" + randomUUID();
  mkdirSync(home);
  mkdirSync(bin);
  // An empty session makes the shared claims the only source of contention.
  writeFileSync(join(bin, "rex"), `#!/bin/sh
[ "$*" = "--autostart=false session inspect $SID --json" ] || exit 1
printf '{"session_id":"%s","windows":[]}\\n' "$SID"
`, { mode: 0o700 });

  function project() {
    const cwd = mkdtempSync(join(root, "project-"));
    mkdirSync(join(cwd, ".local/workmux-callback"), { recursive: true, mode: 0o700 });
    const env = { HOME: home, TMPDIR: mkdtempSync(join(root, "tmp-")), PATH: bin, SID: session };
    return { cwd, env, timeout: 15000 };
  }
  const locks = () =>
    readdirSync(join(home, ".workmux-callback")).filter((name) => name.endsWith(".lock"));
  return { project, locks };
}

function nodeArgs(code, id = "label-test") {
  return ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { randomUUID } from "node:crypto";
    import { claimLabel, labelVersion, workerLabel } from "${labels}";
    import { save, worker } from "${state}";
    const task = { id: process.argv[1], attempt: randomUUID(), session: process.env.SID };
    const base = process.argv[2];
    ${code}
  `, id, base];
}

function run(project, code, ...args) {
  execFileSync(process.execPath, [...nodeArgs(code), ...args], project);
}

function hold(project, id) {
  const args = nodeArgs(`
    import { once } from "node:events";
    const claim = claimLabel(task, base);
    try {
      task.label = claim.label;
      task.labels = labelVersion;
      save(task.id + ".worker", task, true);
      process.send(task);
      await once(process, "message");
    } finally {
      claim.release();
      process.disconnect();
    }
  `, id);
  const child = spawn(process.execPath, args, {
    ...project,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = once(child, "close");
  const claimed = Promise.race([
    once(child, "message").then(([task]) => task),
    closed.then(() => undefined),
  ]);
  return { child, claimed, closed };
}

test("Worker labels share locks across projects and TMPDIRs but keep local history", async (t) => {
  const { project, locks } = fixture(t);
  const owners = Array.from({ length: 4 }, project);
  const jobs = owners.map((owner, i) => hold(owner, "owner-" + i));
  let tasks;
  try {
    // No child may release its claim until all four have reported a name.
    tasks = await Promise.all(jobs.map((job) => job.claimed));
    assert.ok(tasks.every(Boolean), "A child exited before reporting its label");
    assert.deepEqual(
      tasks.map((task) => task.label).sort(),
      [base, base + " · 02", base + " · 03", base + " · 04"],
    );
    assert.equal(locks().length, jobs.length);
  } finally {
    for (const { child } of jobs) if (child.connected) child.send("release");
    const exits = await Promise.all(jobs.map((job) => job.closed));
    for (const exit of exits) assert.deepEqual(exit, [0, null]);
  }

  assert.deepEqual(locks(), []);
  const first = tasks.find((task) => task.label === base);
  run(project(), `
    const prior = JSON.parse(process.argv[3]);
    assert.equal(workerLabel(prior), undefined);
    const claim = claimLabel(task, base);
    assert.equal(claim.label, base);
    claim.release();
    assert.equal(workerLabel(prior), undefined);
  `, JSON.stringify(first));

  for (const [i, original] of tasks.entries()) {
    run(owners[i], `
      const prior = JSON.parse(process.argv[3]);
      const saved = worker(prior.id);
      assert.deepEqual(saved, prior);
      assert.equal(workerLabel(saved), prior.label);
      assert.equal(workerLabel({ ...saved, id: task.id }), undefined);
      assert.equal(workerLabel({ ...saved, attempt: task.attempt }), undefined);
      const claim = claimLabel(task, base);
      assert.equal(claim.label, prior.label === base ? base + " · 02" : base);
      claim.release();
      assert.equal(workerLabel(saved), prior.label);
    `, JSON.stringify(original));
  }
});

test("Worker labels reject persistent hard links to reservations and label bindings", (t) => {
  const { project } = fixture(t);
  run(project(), `
    import { linkSync, readdirSync, unlinkSync } from "node:fs";
    import { join } from "node:path";
    import { inbox } from "${runtime}";
    const claim = claimLabel(task, base);
    task.label = claim.label;
    task.labels = labelVersion;
    save(task.id + ".worker", task, true);
    claim.release();

    const binding = readdirSync(inbox).find((name) => name.startsWith("label-"));
    for (const [name, read, expected] of [
      [task.id + ".worker", () => worker(task.id), task],
      [binding, () => workerLabel(task), base],
    ]) {
      assert.deepEqual(read(), expected);
      linkSync(join(inbox, name), "extra-link");
      assert.throws(read, /Unsafe Worker state/);
      linkSync(join(inbox, name), "third-link");
      assert.throws(read, /Unsafe Worker state/);
      unlinkSync("third-link");
      unlinkSync("extra-link");
      assert.deepEqual(read(), expected);
    }
  `);
});
