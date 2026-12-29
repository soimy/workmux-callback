import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryFacts, sharedFacts } from "../src/prompt.mjs";

const install = resolve(import.meta.dirname, "../scripts/install.mjs");
const cli = resolve(import.meta.dirname, "../bin/workmux-callback.mjs");
const tickets = pathToFileURL(resolve(import.meta.dirname, "../src/tickets.mjs")).href;
const runtime = pathToFileURL(resolve(import.meta.dirname, "../src/runtime.mjs")).href;

// Run commands in a disposable home. No network, notifications or live agent sessions.
function project(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "callback-test-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "test project");
  mkdirSync(cwd);
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    CODEX_HOME: join(home, "config"),
    CODEX_THREAD_ID: randomUUID(),
  };
  const options = { cwd, env, encoding: "utf8", stdio: "pipe" };
  const git = (...args) => execFileSync("git", args, options);
  const run = (...args) => execFileSync(process.execPath, args, options);
  const evaluate = (code) => run("--input-type=module", "-e", code);
  git("init", "-q", "-b", "main");
  return { home, cwd, env, options, run, git, evaluate };
}

test("installation and removal only affect the requested symlinks", (t) => {
  const { run, home, env, options } = project(t);
  const bin = join(home, ".local/bin/workmux-callback");
  const skill = join(env.CODEX_HOME, "skills/workmux-callback");
  run(install);
  assert.equal(existsSync(skill), false);
  run(install, "--skill");
  run(install, "--skill");
  assert.equal(realpathSync(bin), realpathSync(cli));
  assert.ok(existsSync(join(skill, "SKILL.md")));
  assert.match(execFileSync(bin, ["--help"], options), /--session/);
  run(install, "--uninstall", "--skill");
  assert.ok(!existsSync(bin) && !existsSync(skill));
  writeFileSync(bin, "existing user file");
  assert.throws(() => run(install, "--skill"), /Refusing/);
  assert.throws(() => run(install, "--uninstall"), /Refusing/);
  assert.equal(readFileSync(bin, "utf8"), "existing user file");
});

test("Git discovery handles spaces and refuses linked coordinators", (t) => {
  const { git, evaluate, home, cwd, run } = project(t);
  const sibling = join(home, "external");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "test",
  );
  git("worktree", "add", "-qb", "feature", sibling);
  assert.equal(
    evaluate(`import { useRepository } from "${runtime}"; process.stdout.write(useRepository());`),
    cwd,
  );
  assert.throws(
    () => run(cli, "doctor", "--repo", sibling, "--session", "unused"),
    /primary checkout/,
  );
});

test("an inbox ignores its own tickets in a repository without ignore rules", (t) => {
  const { git, cwd, evaluate } = project(t);
  const acquire = `import { acquire } from "${tickets}"; acquire();`;
  assert.throws(() => evaluate(acquire + " acquire();"), /already running/);
  evaluate(acquire);
  writeFileSync(join(cwd, ".local/workmux-callback/demo.json"), "{}");
  assert.equal(git("status", "--porcelain", "-uall"), "");
});

test("callback state cannot be redirected via a project symlink", (t) => {
  const { home, cwd, evaluate } = project(t);
  symlinkSync(home, join(cwd, ".local"));
  assert.throws(() => evaluate(`import { acquire } from "${tickets}"; acquire();`), /symlinks/);
  assert.ok(!existsSync(join(home, "workmux-callback")));
});

test("expired, mismatched, sensitive and unoffered replies never reach the listener", (t) => {
  const { cwd, env, evaluate, options } = project(t);
  evaluate(`import { acquire } from "${tickets}"; acquire();`);
  const id = randomUUID();
  const file = join(cwd, ".local/workmux-callback", id);
  for (const [change, advice, extra] of [
    [{ expires: 0 }, "建议选第二项", []],
    [{ thread: randomUUID() }, "建议选第二项", []],
    [{}, "password: example", []],
    [{}, "建议选第二项", ["--choose", "2"]],
    [{ allowedChoice: 2, kind: "permission" }, "建议选第二项", ["--choose", "2"]],
  ]) {
    writeFileSync(
      file + ".json",
      JSON.stringify({
        kind: "question",
        thread: env.CODEX_THREAD_ID,
        expires: Date.now() + 120000,
        allowedChoice: null,
        ...change,
      }),
    );
    const result = spawnSync(process.execPath, [cli, "advise", id, advice, ...extra], options);
    assert.equal(result.status, 1);
    assert.ok(!existsSync(file + ".reply"));
  }
});

test("facts require explicit declarations and never execute package scripts", (t) => {
  const { cwd, home } = project(t);
  const file = join(cwd, "package.json");
  assert.deepEqual(repositoryFacts(cwd), {});
  writeFileSync(
    file,
    JSON.stringify({
      packageManager: "yarn@4.2.0",
      scripts: { test: "jest", format: "prettier --write .", prepare: "exit 1" },
    }),
  );
  assert.deepEqual(repositoryFacts(cwd), { manager: "yarn", test: "jest", format: "prettier" });
  const child = join(cwd, "feature");
  mkdirSync(child);
  writeFileSync(
    join(child, "package.json"),
    JSON.stringify({ packageManager: "npm@11.0.0", scripts: { test: "jest" } }),
  );
  assert.deepEqual(sharedFacts({ workdir: child }, cwd), { test: "jest" });
  writeFileSync(file, "{");
  assert.deepEqual(repositoryFacts(cwd), {});
  symlinkSync(file, join(home, "package.json"));
  assert.deepEqual(repositoryFacts(home), {});
});

test("only explicit binding commands select the coordinator, never the caller of start", (t) => {
  const { cwd, home, env, run, evaluate, git } = project(t);
  const file = join(cwd, ".local/workmux-callback/coordinator.json");
  const current = () => JSON.parse(readFileSync(file)).thread;
  const a = env.CODEX_THREAD_ID;
  const b = randomUUID();
  const resolveBinding = `import { requireCoordinator } from "${tickets}"; process.stdout.write(requireCoordinator());`;
  assert.throws(() => evaluate(resolveBinding), /No coordinator/);
  assert.throws(() => run(cli, "bind", "--thread", "bad"), /UUID/);
  assert.throws(() => run(cli, "rebind"), /Use bind first/);
  run(cli, "bind");
  assert.equal(current(), a);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(git("status", "--porcelain", "-uall"), "");
  env.CODEX_THREAD_ID = b;
  assert.equal(evaluate(resolveBinding), a);
  assert.throws(() => run(cli, "bind"), /already bound/);
  assert.throws(() => run(cli, "rebind", "--auto-choose"), /Usage|workmux-callback/);
  assert.equal(current(), a);
  run(cli, "rebind");
  assert.equal(current(), b);
  delete env.CODEX_THREAD_ID;
  assert.equal(evaluate(resolveBinding), b);
  run(cli, "rebind", "--thread", a);
  assert.equal(current(), a);
  env.CODEX_HOME = join(home, "another");
  assert.throws(() => evaluate(resolveBinding), /CODEX_HOME/);
});

test("rejects public, malformed, linked and tracked bindings without overwriting them", (t) => {
  const { cwd, home, run, git } = project(t);
  const file = join(cwd, ".local/workmux-callback/coordinator.json");
  run(cli, "bind");
  const original = readFileSync(file);
  const replace = () => run(cli, "rebind", "--thread", randomUUID());
  chmodSync(file, 0o644);
  assert.throws(replace, /private/);
  chmodSync(file, 0o600);
  writeFileSync(file, "malformed");
  assert.throws(replace, /Invalid coordinator/);
  rmSync(file);
  const destination = join(home, "saved");
  writeFileSync(destination, original, { mode: 0o600 });
  symlinkSync(destination, file);
  assert.throws(replace, /private/);
  assert.deepEqual(readFileSync(destination), original);
  rmSync(file);
  writeFileSync(file, original, { mode: 0o600 });
  git("add", "-f", "--", file);
  assert.throws(replace, /tracked/);
  assert.deepEqual(readFileSync(file), original);
});

// Run the real CLI in a separate process. Stub only the external programs and clock.
function simulatedTools({ home, env }) {
  const loader = join(home, "tools.mjs");
  env.SID = "session:" + randomUUID();
  env.PANE = "block:" + randomUUID();
  env.PANE2 = "block:" + randomUUID();
  env.PATH = home + ":" + env.PATH;
  for (const name of ["codex", "rex", "workmux"]) writeFileSync(join(home, name), "");
  writeFileSync(
    loader,
    `
    import cp from "node:child_process";
    import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { PassThrough } from "node:stream";
    const { SID, PANE, PANE2 } = process.env;
    const root = process.cwd();
    const json = JSON.stringify;
    const state = () => JSON.parse(readFileSync("fixture"));
    const original = cp.execFileSync;
    Date.now = () => state().time;
    cp.execFileSync = (name, args) => {
      if (name === "git") {
        if (args[0] === "worktree") return [root,root+"/one",root+"/two"].map(p=>"worktree "+p).join("\\0");
        return original(name, args, {encoding:"utf8"});
      }
      if (name === "codex" && args.includes("--help")) return state().old ? "queue" : "queue --resume";
      if (name === "rex" && args.includes("inspect")) return json({session_id:SID});
      if (name === "rex" && args.includes("ls")) return PANE+"\\n"+PANE2;
      if (name === "rex" && args.includes("window")) {
        writeFileSync("forwarded",json(args.slice(args.indexOf("watch"))));
        return json({block_ids:[PANE]});
      }
      if (name === "rex" && args.includes("capture")) return "ready · simulated";
      if (name === "rex" && args.includes("program_status")) return '{"records":[]}';
      if (name === "rex" && args.includes("process")) return '{}';
      if (name === "workmux") {
        const snapshot = state();
        writeFileSync("observed", json(snapshot.status));
        return json({context:{backend:"rex"},scope:{repository:root},
          agents:["one","two"].map((worktree,i)=>({worktree,workdir:root+"/"+worktree,
            agent_kind:"codex",project_path:root,pane_id:[PANE,PANE2][i],status:snapshot.status[i]}))});
      }
      if (name === "/usr/bin/osascript") {
        appendFileSync("notifications",args.at(-1)+"\\n");
        return "";
      }
      throw Error("unexpected command "+name);
    };
    cp.spawnSync = (name,args) => {
      if (name !== "codex" || args[0] !== "queue") throw Error("unexpected queue");
      appendFileSync("queued",json(args)+"\\n");
      return {status:state().fail ? 1 : 0, stderr:state().warn ?
        "Warning: message was queued, but could not resume thread PRIVATE" : ""};
    };
    cp.spawn = (name,args) => {
      if (name !== "rex" || !args.includes("do")) throw Error("unexpected listener");
      const stdout = new PassThrough();
      setInterval(()=>stdout.write(PANE+"\\n"),80);
      return {stdout, on(){},kill(){}};
    };
    syncBuiltinESMExports();
  `,
  );
  env.NODE_OPTIONS = "--import=" + pathToFileURL(loader).href;
}

test("start pins A across caller changes, coalesces events and skips stale or replaced tickets", async (t) => {
  const fixture = project(t);
  const { run, cwd, env, options } = fixture;
  simulatedTools(fixture);
  const a = env.CODEX_THREAD_ID;
  const b = randomUUID();
  let time = Date.now();
  const update = (status, flags = {}) => {
    writeFileSync(join(cwd, "next"), JSON.stringify({ time, status, ...flags }));
    renameSync(join(cwd, "next"), join(cwd, "fixture"));
  };
  const read = (file) => (existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), "utf8") : "");
  const queued = () =>
    read("queued")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const batch = (i) => {
    const message = queued()[i].at(-1);
    return message.match(/ collect ([0-9a-f-]{36}) /)[1];
  };
  const start = (...args) => run(cli, "start", "--session", env.SID, ...args);
  update(["working", "working"]);
  run(cli, "doctor", "--session", env.SID);
  assert.equal(existsSync(join(cwd, ".local")), false);
  assert.throws(() => start(), /No coordinator/);
  run(cli, "bind");
  env.CODEX_THREAD_ID = b;
  assert.throws(() => start("--thread", b), /Wrong coordinator/);
  update(["working", "working"], { old: true });
  assert.throws(() => start(), /--resume/);
  update(["working", "working"]);
  start();
  const forwarded = JSON.parse(read("forwarded"));
  assert.deepEqual(forwarded, ["watch", "--session", env.SID, "--thread", a]);
  const watcher = spawn(process.execPath, [cli, ...forwarded], options);
  const exited = once(watcher, "exit");
  t.after(async () => {
    if (watcher.exitCode === null && !watcher.signalCode) watcher.kill();
    await exited;
  });
  let logs = "";
  watcher.stderr.on("data", (data) => {
    logs += data;
  });
  async function until(condition) {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await delay(50);
    }
    assert.fail(logs);
  }
  await until(() => logs.includes("ready ·"));
  assert.match(logs, /notify only/);
  assert.throws(() => run(cli, "rebind"), /already running/);
  update(["waiting", "done"], { warn: true });
  await until(() => read("notifications").includes("唤醒未确认"));
  assert.equal(queued().length, 1);
  assert.deepEqual(queued()[0].slice(0, -1), ["queue", "--thread", a, "--resume", "--message"]);
  assert.doesNotMatch(logs, /PRIVATE/);
  assert.doesNotMatch(read("notifications"), /PRIVATE/);
  assert.doesNotMatch(queued()[0].at(-1), /工作区 one|工作区 two/);
  const collect = (id) => JSON.parse(run(cli, "collect", id));
  const first = batch(0);
  assert.throws(() => collect(first), /Wrong coordinator/);
  const file = join(cwd, ".local/workmux-callback/coordinator.json");
  const saved = readFileSync(file, "utf8");
  writeFileSync(file, saved.replace(a, b));
  assert.deepEqual(collect(first), []);
  writeFileSync(file, saved);
  env.CODEX_THREAD_ID = a;
  const items = collect(first);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["permission", "done"],
  );
  assert.equal(items[0].allowedChoice, null);
  assert.deepEqual(collect(first), []);
  run(cli, "advise", items[0].id, "请人工复核");
  assert.match(read("notifications"), /请人工复核/);
  assert.throws(() => run(cli, "advise", items[0].id, "重复建议"), /closed/);
  update(["done", "waiting"]);
  await until(() => queued().length === 2);
  update(["working", "waiting"]);
  await until(() => read("observed") === JSON.stringify(["working", "waiting"]));
  assert.deepEqual(
    collect(batch(1)).map((i) => i.worktree),
    ["two"],
  );
  update(["waiting", "working"]);
  await until(() => queued().length === 3);
  time += 300001;
  update(["waiting", "working"]);
  assert.deepEqual(collect(batch(2)), []);
  update(["done", "working"], { fail: true });
  await until(() => read("notifications").includes("投递未确认"));
  assert.equal(queued().length, 4);
  assert.deepEqual(collect(batch(3)), []);
  update(["waiting", "working"]);
  await until(() => queued().length === 5);
  time += 240000;
  update(["waiting", "done"]);
  await until(() => read("observed") === JSON.stringify(["waiting", "done"]));
  time += 60001;
  update(["done", "done"]);
  await until(() => queued().length === 6);
  assert.deepEqual(collect(batch(4)), []);
  assert.deepEqual(
    collect(batch(5))
      .map((i) => i.worktree)
      .sort(),
    ["one", "two"],
  );
  watcher.kill();
  await exited;
  run(cli, "rebind", "--thread", b);
});
