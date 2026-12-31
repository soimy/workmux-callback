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
  readdirSync,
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
import { runnerReport } from "../src/worker-receipt.mjs";

const install = resolve(import.meta.dirname, "../scripts/install.mjs");
const cli = resolve(import.meta.dirname, "../bin/workmux-callback.mjs");
const tickets = pathToFileURL(resolve(import.meta.dirname, "../src/tickets.mjs")).href;
const runtime = pathToFileURL(resolve(import.meta.dirname, "../src/runtime.mjs")).href;

// Run commands in a disposable home. No network, notifications or live agent sessions.
function project(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "callback-test-")));
  // Test hooks run in registration order. Stop writers before removing their HOME.
  const watchers = [];
  t.after(async () => {
    await Promise.all(watchers.map(stop => stop()));
    rmSync(home, { recursive: true, force: true });
  });
  const cwd = join(home, "test project");
  mkdirSync(cwd);
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: process.env.PATH,
    CODEX_HOME: join(home, "config"),
    CODEX_THREAD_ID: randomUUID(),
  };
  const options = { cwd, env, encoding: "utf8", stdio: "pipe" };
  const git = (...args) => execFileSync("git", args, options);
  const run = (...args) => execFileSync(process.execPath, args, options);
  const evaluate = (code) => run("--input-type=module", "-e", code);
  git("init", "-q", "-b", "main");
  return { home, cwd, env, options, run, git, evaluate, watchers };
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

test("headless help distinguishes DSH result truncation and agy missing files", (t) => {
  const { run } = project(t);
  assert.match(run(cli, "--help"), /verified DSH tool result.*truncated body.*agy allows one verified local miss followed by a fresh read/);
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
    const original = cp.execFileSync, spawn = cp.spawn;
    Date.now = () => state().time;
    cp.execFileSync = (name, args) => {
      if (name === "git") {
        if (args[0] === "worktree") return [root,root+"/one",root+"/two"].map(p=>"worktree "+p).join("\\0");
        return original(name, args, {encoding:"utf8"});
      }
      if (name === "codex" && args.includes("--help")) return state().old ? "queue" : "queue --resume";
      if (["agy","dsh"].includes(name) && args.includes("--help"))
        return "--conversation --input-format --settings --sandbox --session-id --permission-mode --approval-policy --json";
      if (name === "rex" && args.includes("inspect")) return json({session_id:SID,windows:[]});
      if (name === "rex" && args.includes("send-key")) {
        appendFileSync("sent",args.at(-1));
        return "";
      }
      if (name === "rex" && args.includes("ls")) return state().gone ? PANE2 : PANE+"\\n"+PANE2;
      if (name === "rex" && args.includes("window")) {
        writeFileSync("forwarded",json(args.slice(args.indexOf("watch"))));
        return json({block_ids:[PANE]});
      }
      if (name === "rex" && args.includes("capture")) return "ready · simulated";
      if (name === "rex" && state().mixed) {
        if (!args.includes(SID) || (!args.includes(PANE) && !args.includes(PANE2))) throw Error("scope");
        if (args.includes("program_status") && args.includes(PANE2))
          return json({records:[{app:"dsh-tui",state:state().status[1],kind:state().dstKind || "question",
            msg:"private raw pane",owner:{pid:state().wrongOwner?9:8}}]});
        if (args.includes("process")) return json({foreground: args.includes(PANE) ?
          {name:"agy",pid:7,cwd:root+"/one"}:{name:"node",pid:8,cwd:root+"/two"}});
        throw Error("no screen reads or keys");
      }
      if (name === "rex" && args.includes("call")) {
        const one = args.includes(PANE);
        const f = state();
        const pid = one ? f.pid ?? 21 : 22;
        const kind = one && f.kind;
        if (args.includes("program_status") && f.reserveOnRead) {
          let reserved;
          try { reserved = readFileSync("reserved", "utf8") } catch {}
          if (reserved) {
            const task={id:"late",attempt:PANE.slice(6),session:SID,pane:PANE,label:"接管 · 开发 · Codex"};
            writeFileSync(".local/workmux-callback/late.worker",json(task),{mode:0o600});
          }
        }
        if (args.includes("program_status")) return json({records:[{
          app:"codex", owner:{pid}, kind, updated_at:"same", state:kind==="error" ? "error" : kind ? "blocked" : "working"
        }]});
        if (args.includes("process")) return json({foreground:{
          name:"codex", cwd:root+(one?"/one":"/two"), pid:one ? f.foreground ?? pid : pid
        }});
        if (args.includes("size")) return json({rows:24});
        if (args.includes("format") && f.menu) {
          if (f.reserveOnRead) writeFileSync("reserved", "1");
          return json({content:"Question 1/1\\n本项目的包管理器是什么？\\n› 1. npm\\n2. yarn\\ntab to add notes · enter to submit answer"});
        }
        if (args.includes("format")) return json({content:"Would you like to run a command?\\n$ PRIVATE"});
      }
      if (name === "workmux") {
        const snapshot = state();
        queueMicrotask(() => writeFileSync("observed", String(snapshot.step)));
        return json({context:{backend:"rex"},scope:{repository:root},
          agents:(snapshot.mixed?["one"]:["one","two"]).map((worktree,i)=>({worktree,workdir:root+"/"+worktree,
            agent_kind:snapshot.mixed?"agy":"codex",project_path:root,pane_id:[PANE,PANE2][i],status:snapshot.status[i]}))});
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
    cp.spawn = (name,args,options) => {
      if (name === "agy" || name === "dsh") return spawn(name,args,options);
      if (name !== "rex" || !args.includes("do")) throw Error("unexpected listener");
      const stdout = new PassThrough();
      setInterval(()=>{ if (!state().quiet) stdout.write(PANE+"\\n"); },80);
      return {stdout, on(){},kill(){}};
    };
    syncBuiltinESMExports();
  `,
  );
  env.NODE_OPTIONS = "--import=" + pathToFileURL(loader).href;
}

function callbackProject(t) {
  const fixture = project(t);
  const { run, cwd, options } = fixture;
  simulatedTools(fixture);
  let time = Date.now();
  let step = 0;
  const update = (status, ms = 0, flags = {}) => {
    time += ms;
    writeFileSync(join(cwd, "next"), JSON.stringify({ time, status, step: ++step, ...flags }));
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
  update(["working", "working"]);
  let logs = "";
  const watch = async (...args) => {
    const watcher = spawn(process.execPath, [cli, ...args], options);
    const exited = once(watcher, "exit");
    const stop = async () => {
      if (watcher.exitCode === null && !watcher.signalCode) watcher.kill();
      await exited;
    };
    fixture.watchers.push(stop);
    watcher.stderr.on("data", (data) => {
      logs += data;
    });
    await until(
      () => logs.includes("ready ·"),
      () => logs,
    );
    return stop;
  };
  const observe = async (...args) => {
    update(...args);
    await until(
      () => read("observed") === String(step),
      () => logs,
    );
  };
  const collect = (id) => JSON.parse(run(cli, "collect", id));
  return { ...fixture, watch, read, update, observe, queued, batch, collect, logs: () => logs };
}

test("Worker labels exclude a newly managed pane even during the final choice check", async (t) => {
  const { run, cwd, env, watch, read, observe, update, collect, batch } = callbackProject(t);
  mkdirSync(join(cwd, "one"));
  for (const dir of [cwd, join(cwd, "one")])
    writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0" }));
  run(cli, "bind");
  await watch("watch", "--session", env.SID, "--auto-choose");
  const states = ["working", "working"];
  const menu = { kind: "question", menu: true };
  for (const index of [0, 1]) {
    await observe(states, 0, menu);
    const [item] = collect(batch(index));
    assert.equal(item.allowedChoice, 1);
    if (index === 1) update(states, 0, { ...menu, reserveOnRead: true, quiet: true });
    run(cli, "advise", item.id, "已核对包管理器", "--choose", "1");
    assert.equal(read("sent"), "1");
    if (!index) await observe(states);
  }
  assert.ok(read(".local/workmux-callback/late.worker"));
  assert.match(read("notifications"), /未代选/);
});

test("dst requires a sustained permission from the same process without screen reads", async (t) => {
  const { run, env, watch, observe, queued, collect, batch, update, logs } = callbackProject(t);
  const flags = { mixed: true, dstKind: "permission" };
  update(["working", "working"], 0, flags);
  run(cli, "bind");
  await watch("watch", "--session", env.SID, "--include", "agy,dst");
  await observe(["working", "blocked"], 0, flags);
  await observe(["working", "blocked"], 10000, { ...flags, wrongOwner: true });
  await observe(["working", "blocked"], 0, flags);
  await observe(["working", "blocked"], 9999, flags);
  assert.equal(queued().length, 0);
  await observe(["working", "blocked"], 1, flags);
  assert.equal(queued().length, 1);
  const [item] = collect(batch(0));
  assert.equal(item.kind, "permission");
  assert.equal(item.agent, "dst");
  assert.ok(!item.question && !item.allowedChoice);
  assert.doesNotMatch(logs(), /prompt unavailable|private raw pane/);
});

test("short permission waits never wake the coordinator or join an open batch", async (t) => {
  const { run, env, watch, observe, queued, collect, batch, logs } = callbackProject(t);
  run(cli, "bind");
  await watch("watch", "--session", env.SID);
  for (const ms of [5340, 3660]) {
    await observe(["waiting", "working"]);
    await observe(["working", "working"], ms);
    assert.equal(queued().length, 0);
  }
  await observe(["waiting", "working"]);
  await observe(["waiting", "working"], 10000, { gone: true });
  assert.equal(queued().length, 0);
  assert.match(logs(), /permission cancelled before queue/);
  await observe(["working", "done"]);
  await observe(["waiting", "done"]);
  assert.deepEqual(
    collect(batch(0)).map((i) => i.kind),
    ["done"],
  );
  await observe(["done", "done"], 5000);
  assert.deepEqual(
    collect(batch(1)).map((i) => i.kind),
    ["done"],
  );
  assert.equal(queued().length, 2);
});

test("only a verified process can finish its permission wait, independently per pane", async (t) => {
  const { run, env, watch, observe, queued, collect, batch, logs, read } = callbackProject(t);
  run(cli, "bind");
  await watch("watch", "--session", env.SID, "--auto-choose");
  await observe(["waiting", "waiting"]);
  await observe(["waiting", "waiting"], 9999);
  assert.equal(queued().length, 0);
  await observe(["waiting", "waiting"], 1, { pid: 23 });
  assert.deepEqual(
    collect(batch(0)).map((i) => i.worktree),
    ["two"],
  );
  await observe(["waiting", "waiting"], 10000, { pid: 23, foreground: 24 });
  assert.equal(queued().length, 1);
  await observe(["waiting", "waiting"], 0, { pid: 24 });
  await observe(["waiting", "waiting"], 10000, { pid: 24 });
  const [item] = collect(batch(1));
  assert.equal(item.worktree, "one");
  assert.equal(item.kind, "permission");
  assert.equal(item.allowedChoice, null);
  assert.throws(() => run(cli, "advise", item.id, "请核对", "--choose", "1"), /not offered/);
  await observe(["waiting", "waiting"], 11000, { pid: 24 });
  assert.equal(queued().length, 2);
  await observe(["waiting", "waiting"], 0, { pid: 24, foreground: 25 });
  await observe(["waiting", "waiting"], 0, { pid: 24 });
  await observe(["waiting", "waiting"], 10000, { pid: 24 });
  assert.equal(queued().length, 2);
  await observe(["working", "working"]);
  assert.throws(() => run(cli, "advise", item.id, "请核对"), /Ticket is closed/);
  assert.match(logs(), /permission closed after collect/);
  assert.doesNotMatch(logs(), /PRIVATE|Would you like/);
  assert.equal(read("notifications"), "");
});

test("a quiet Rex stream still triggers a fresh check and recovery before collect returns empty", async (t) => {
  const { run, env, watch, observe, queued, collect, batch, logs } = callbackProject(t);
  run(cli, "bind");
  await watch("watch", "--session", env.SID);
  const working = ["working", "working"];
  await observe(working, 0, { kind: "permission" });
  await observe(working, 10000, { kind: "permission", quiet: true });
  assert.equal(queued().length, 1);
  await observe(working);
  assert.deepEqual(collect(batch(0)), []);
  assert.match(logs(), /permission invalidated before collect/);
  assert.equal(queued().length, 1);
});

test("a missed Rex-only permission status closes the ticket without repeating the wake", async (t) => {
  const { run, env, watch, observe, queued, collect, batch } = callbackProject(t);
  run(cli, "bind");
  await watch("watch", "--session", env.SID);
  const working = ["working", "working"];
  const blocked = { kind: "permission" };
  await observe(working, 0, blocked);
  await observe(working, 10000, blocked);
  const [item] = collect(batch(0));
  await observe(working, 0, { ...blocked, foreground: 24 });
  assert.throws(() => run(cli, "advise", item.id, "请核对"), /Ticket is closed/);
  await observe(working, 0, blocked);
  await observe(working, 10000, blocked);
  assert.equal(queued().length, 1);
  await observe(working);
  await observe(working, 0, blocked);
  await observe(working, 10000, blocked);
  assert.equal(queued().length, 2);
});

test("questions, auth and errors replace a permission candidate without delay", async (t) => {
  const { run, env, watch, observe, queued, collect, batch } = callbackProject(t);
  run(cli, "bind");
  await watch("watch", "--session", env.SID);
  for (const kind of ["question", "auth", "error"]) {
    await observe(["waiting", "working"]);
    const count = queued().length;
    await observe(["waiting", "working"], 500, { kind });
    assert.equal(queued().length, count + 1);
    assert.deepEqual(
      collect(batch(count)).map((i) => i.kind),
      [kind],
    );
  }
});

test("start pins A across caller changes, coalesces events and skips stale or replaced tickets", async (t) => {
  const { run, cwd, env, read, update, observe, watch, logs, queued, batch, collect } =
    callbackProject(t);
  const a = env.CODEX_THREAD_ID;
  const b = randomUUID();
  const start = (...args) => run(cli, "start", "--session", env.SID, ...args);
  run(cli, "doctor", "--session", env.SID);
  assert.equal(existsSync(join(cwd, ".local")), false);
  assert.throws(() => start(), /No coordinator/);
  run(cli, "bind");
  env.CODEX_THREAD_ID = b;
  assert.throws(() => start("--thread", b), /Wrong coordinator/);
  update(["working", "working"], 0, { old: true });
  assert.throws(() => start(), /--resume/);
  update(["working", "working"]);
  start();
  const forwarded = JSON.parse(read("forwarded"));
  assert.deepEqual(forwarded, ["watch", "--session", env.SID, "--thread", a]);
  const stop = await watch(...forwarded);
  assert.match(logs(), /notify only/);
  assert.throws(() => run(cli, "rebind"), /already running/);
  await observe(["waiting", "working"]);
  await observe(["waiting", "done"], 10000, { warn: true });
  await until(() => read("notifications").includes("唤醒未确认"));
  assert.equal(queued().length, 1);
  assert.deepEqual(queued()[0].slice(0, -1), ["queue", "--thread", a, "--resume", "--message"]);
  assert.doesNotMatch(logs(), /PRIVATE/);
  assert.doesNotMatch(read("notifications"), /PRIVATE/);
  assert.doesNotMatch(queued()[0].at(-1), /工作区 one|工作区 two/);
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
  await observe(["done", "waiting"]);
  assert.equal(queued().length, 2);
  await observe(["working", "waiting"], 10000);
  assert.deepEqual(
    collect(batch(1)).map((i) => i.worktree),
    ["two"],
  );
  await observe(["waiting", "working"]);
  await observe(["waiting", "working"], 10000);
  assert.equal(queued().length, 3);
  update(["waiting", "working"], 300001);
  assert.deepEqual(collect(batch(2)), []);
  update(["done", "working"], 0, { fail: true });
  await until(() => read("notifications").includes("投递未确认"));
  assert.equal(queued().length, 4);
  assert.deepEqual(collect(batch(3)), []);
  await observe(["waiting", "working"]);
  await observe(["waiting", "working"], 10000);
  assert.equal(queued().length, 5);
  await observe(["waiting", "done"], 240000);
  update(["done", "done"], 60001);
  await until(() => queued().length === 6);
  assert.deepEqual(collect(batch(4)), []);
  assert.deepEqual(
    collect(batch(5))
      .map((i) => i.worktree)
      .sort(),
    ["one", "two"],
  );
  await stop();
  run(cli, "rebind", "--thread", b);
});

// Actual CLI, listener, Git and receipt reader. Fake only the three external programs.
function workerProject(t) {
  const f = project(t);
  const { env, home, cwd, run, git, options } = f;
  const inbox = join(cwd, ".local/workmux-callback");
  const id = "draft-docs";
  const cmd = (action, ...args) => JSON.parse(run(cli, "worker", action, id, ...args));
  const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const lines = (name) => read(join(home, name)).trim().split("\n").filter(Boolean).map(JSON.parse);
  const config = {
    sid: "session:" + randomUUID(),
    pane: "block:" + randomUUID(),
    window: "window:" + randomUUID(),
    thread: randomUUID(),
    turn: randomUUID(),
    status: "working",
  };
  const update = (patch) => {
    Object.assign(config, patch);
    writeFileSync(join(home, "next"), JSON.stringify(config));
    renameSync(join(home, "next"), join(home, "config.json"));
  };
  update({});
  env.PATH = home + ":" + env.PATH;
  env.XDG_STATE_HOME = join(home, "state");
  for (const name of ["codex", "workmux", "rex"]) writeFileSync(join(home, name), "");
  const loader = join(home, "loader.mjs");
  writeFileSync(
    loader,
    `
    import cp from "node:child_process";
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import {PassThrough} from "node:stream";
    import {join} from "node:path";
    const home=process.env.HOME, root=process.cwd();
    const exec=cp.execFileSync, spawn=cp.spawn, json=JSON.stringify;
    const log=(file,data)=>fs.appendFileSync(join(home,file),json(data)+"\\n");
    const config=()=>JSON.parse(fs.readFileSync(join(home,"config.json")));
    if(process.env.TERMINAL || config().terminal) Object.defineProperty(process.stdin,"isTTY",{value:true});
    const closed=()=>fs.existsSync(join(home,"closed"));
    const link=fs.linkSync;
    fs.linkSync=(src,dest)=>{
      link(src,dest);
      if(config().holdLink && dest.endsWith("draft-docs.worker")) {
        fs.writeFileSync(join(home,"linked"), "");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,475);
      }
    };
    const readFile=fs.readFileSync;
    fs.readFileSync=(path,...args)=>{
      const result=readFile(path,...args);
      if (process.argv[3]==="collect" && String(path).endsWith("audit.runner") && config().cancelDuringCollect) {
        const base=join(root,".local/workmux-callback/draft-docs.");
        const task=JSON.parse(readFile(base+"worker"));
        if (!fs.existsSync(base+"decision"))
          fs.writeFileSync(base+"decision",json({attempt:task.attempt,state:"cancelled"}),{flag:"wx",mode:0o600});
      }
      return result;
    };
    const rename=fs.renameSync;
    fs.renameSync=(src,dest)=>{
      rename(src,dest);
      if (dest.endsWith("draft-docs.worker") && config().cancelAtWindow) {
        const task=JSON.parse(fs.readFileSync(dest));
        if(task.stage==="window" && !task.pane && !fs.existsSync(dest.replace(/worker$/, "decision")))
          fs.writeFileSync(dest.replace(/worker$/, "decision"),json({attempt:task.attempt,state:"cancelled"}),{flag:"wx",mode:0o600});
      }
    };
    let focused=false;
    const kill=process.kill;
    process.kill=(pid,signal)=>{
      if(pid!==23 || signal!==0) return kill(pid,signal);
      if(closed()||config().exited) throw Object.assign(Error("gone"),{code:"ESRCH"});
      return true;
    };
    cp.execFileSync=(name,args,opts)=>{
      const f=config();
      if(name==="agy" && args.includes("--help"))return "--conversation --input-format --settings --sandbox";
      if(name==="/usr/bin/osascript"){log("notifications",args.at(-1));return "";}
      if(name==="git"){
        const result=exec(name,args,opts);
        if (f.lateEdit && args.includes("cat-file") && args.at(-1).endsWith(":value.mjs") &&
            fs.readdirSync(args[1]).some(n=>n.startsWith("value.mjs.")))
          fs.writeFileSync(join(args[1],"value.mjs"),"human work");
        if (f.lateKeep && args.includes("--check")) {
          const file=join(root,".local/workmux-callback/draft-docs");
          const {attempt}=JSON.parse(fs.readFileSync(file+".worker"));
          fs.writeFileSync(file+".intent", json({attempt,state:"retained",reason:"takeover"}), {mode:0o600,flag:"wx"});
        }
        return result;
      }
      if(name==="codex" && args[1]==="--help")return "queue --resume";
      if(name==="workmux" && args[0]==="add"){
        const branch=args.at(-1), path=join(home,branch);
        log("adds",args);
        exec("git",["worktree","add","-q","-b",branch,path,args[args.indexOf("--base")+1]],opts);
        if(f.dropAudits) {
          const marker=join(root,".local/workmux-callback/worker-listener");
          const {audits,...old}=JSON.parse(fs.readFileSync(marker));
          fs.writeFileSync(marker,json(old));
        }
        return json({branch,worktree_path:path,post_create_hooks_run:0});
      }
      const folder=join(root,".local/workmux-callback");
      const file=join(folder,(f.workerId??"draft-docs")+".worker");
      const t=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):null;
      const workdir=t?.workspace?.path;
      if(name==="workmux" && args[0]==="status"){
        const a={project_path:root, agent_kind:"codex",pane_id:f.pane, workdir,worktree:t?.workspace?.name||"main",
          branch:t?.workspace?.name||"main",status:f.status,window_name:f.agentLabel??t?.label,
          updated_ts:f.age===undefined?Math.floor(t?.started/1000):Math.floor(Date.now()/1000)-f.age,
          elapsed_secs:f.age??(Math.floor(Date.now()/1000)-Math.floor(t?.started/1000))};
        const agents=(!t?.pane&&!f.recovered)||f.missing||closed()?[]:[a];
        if(f.duplicateAgent) agents.push({...a});
        if(f.sibling) agents.push({...a,pane_id:f.sibling,window_name:"other"});
        return json({context:{backend:"rex",instance:f.instance||"fixture"},scope:{repository:root},agents});
      }
      if(name==="rex"){
        if(args.includes("session")){
          if(f.offline)throw Error("offline");
          if(f.downgrade && t && !t.label) {
            const marker=join(folder,"worker-listener");
            const {session,pid}=JSON.parse(fs.readFileSync(marker));
            fs.writeFileSync(marker,json({session,pid}));
          }
          const blocks=f.moved||closed()?[]:[{block_id:f.pane}];
          if(f.sibling)blocks.push({block_id:f.sibling});
          return json({session_id:args.includes("other")?"session:"+f.thread:f.sid,
            active_window_id:f.invalidFocus?"unknown":f.focus||focused?f.window:"window:"+f.thread,
            windows:[{window_id:f.window,label:f.label??t?.label,layers:[{blocks}]},
              {window_id:"window:"+f.thread,label:"main",layers:[]},
              ...(f.duplicate?[{window_id:"window:"+f.thread,label:t?.label,layers:[{blocks:[]}]}]:[])]});
        }
        if(args.includes("window")){
          log("launches",args);
          if(f.failure)throw Error("no window");
          if (f.headless) {
            if (f.editBeforeStart) fs.writeFileSync(join(workdir,"value.mjs"),"human work");
            const [node,...command] = args.slice(args.indexOf("--")+1);
            const child=spawn(node,command,{stdio:"ignore"});
            fs.writeFileSync(join(home,"pid"), String(child.pid));
            child.unref();
          }
          return json({window_id:f.window,block_ids:[f.pane]});
        }
        if(!args.includes(f.sid))throw Error("wrong session");
        if(args.includes("ls"))return f.moved||closed()?"":f.pane;
        if(args.includes("send-key"))log("keys",args);
        if(!args.includes(f.pane))throw Error("wrong pane");
        if(args.includes("inspect"))return json({block:{window_id:f.wrongWindow?"window:"+f.thread:f.window}});
        if(f.headless && args.includes("process"))
          return json({foreground:{pid:+fs.readFileSync(join(home,"pid")),name:"node",cwd:root}});
        if(args.includes("program_status"))return json({records:[{app:"codex",state:f.question?"blocked":f.status,kind:"question",owner:{pid:23},updated_at:new Date(t.started).toISOString()}]});
        if(args.includes("process")){
          if(f.takeFocus)focused=true;
          const child={pid:f.old?22:23,name:"codex",user_id:process.getuid(),cwd:workdir};
          return json({foreground:child,child});
        }
        if(args.includes("format")){
          if(f.swapListener){
            const marker=join(folder,"worker-listener");
            fs.writeFileSync(marker,json({...JSON.parse(fs.readFileSync(marker)),session:"session:"+f.thread}));
          }
          const prompt="\\x1b[0m\\x1b[1m›\\x1b[0m \\x1b[0m"+(f.input?"":"\\x1b[2m")+"Ask Codex to do anything\\x1b[0m";
          return json({content:["────────",prompt,"────────","status","help"].join("\\r\\n")});
        }
        if(args.includes("close")){
          log("closes",args);
          if(f.lost)throw Error("lost response");
          fs.writeFileSync(join(home,"closed"),"");
          return "";
        }
      }
      throw Error("unexpected program or pane operation "+name);
    };
    cp.spawnSync=(name,args)=>{if(name!=="codex")throw Error(name); log("queue",args);return {status:0,stderr:config().queueFail?"failed to resume":""}};
    cp.spawn=(name,args,opts)=>{
      if (name==="/usr/bin/sandbox-exec") {
        log("tests",{args,cwd:opts.cwd,env:opts.env,timeout:opts.timeout});
        if (config().testFault==="launch") throw Error("PRIVATE test exception");
        if (config().testFault==="signal")
          return spawn(process.execPath,["-e","process.kill(process.pid, 'SIGTERM')"],opts);
        if (config().testFault==="changed") fs.writeFileSync(join(opts.cwd,"value.mjs"),"export default 42; // changed");
        if (process.env.NATIVE_SANDBOX) return spawn(name,args,opts);
        // Nested macOS sandboxes are unavailable in some test hosts.
        return spawn(process.execPath,args.slice(args.indexOf(process.execPath)+1),opts);
      }
      if(name==="agy"||name==="dsh"){
        if (config().engineMissing) return spawn(join(home,"absent"),args,opts);
        return spawn(name,args,opts);
      }
      if(name!=="rex"||!args.includes("do"))throw Error("unexpected spawn");
      const stdout=new PassThrough();
      setInterval(()=>stdout.write("wake\\n"),70);
      return {stdout,on(){},kill(){}};
    };
    syncBuiltinESMExports();
  `,
  );
  env.NODE_OPTIONS = "--import=" + pathToFileURL(loader).href;
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  git("commit", "-qm", "base", "--allow-empty");
  run(cli, "bind");
  const status = () => cmd("status");
  const args = ["--session", config.sid, "--brief", "Write docs. $(touch injected)"];
  const dispatch = (...extra) => cmd("dispatch", ...args, ...extra);
  const start = async () => {
    const watcher = spawn(
      process.execPath,
      [cli, "watch", "--session", config.sid, ...(config.terminal ? [] : ["--auto-choose"])],
      options,
    );
    const exit = once(watcher, "exit");
    const stop = async () => {
      if (watcher.exitCode === null && !watcher.signalCode) watcher.kill();
      await exit;
    };
    f.watchers.push(stop);
    let logs = "";
    watcher.stderr.on("data", (data) => {
      logs += data;
    });
    await until(
      () => existsSync(join(inbox, "worker-listener")),
      () => logs,
    );
    return stop;
  };
  const progress = () => JSON.parse(read(join(inbox, id + ".progress")) || "{}");
  const record = ({ wrong, done, failed, badExit, wrongSandbox, extra, longOutput, answer, inspect, skipTest } = {}) => {
    const task = JSON.parse(read(join(inbox, (config.workerId ?? id) + ".worker")));
    const dir = join(env.XDG_STATE_HOME, "workmux/agents");
    mkdirSync(dir, { recursive: true });
    const { pane, thread, turn } = config;
    const path = task.workspace.path;
    writeFileSync(
      join(dir, "rex__fixture__" + encodeURIComponent(pane) + ".json"),
      JSON.stringify({
        pane_key: { backend: "rex", pane_id: pane, instance: "fixture" },
        workdir: path,
        owner: { pid: 23, started: config.started ?? "123.456" },
        agent_kind: "codex",
        agent_session_id: thread,
      }),
    );
    const date = new Date(task.started);
    const folder = join(
      env.CODEX_HOME,
      "sessions",
      String(date.getFullYear()),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    );
    mkdirSync(folder, { recursive: true });
    const event = (item) => ({
      type: "event_msg",
      payload: { type: "item_completed", thread_id: thread, turn_id: turn, item },
    });
    const rows = [
      { type: "session_meta", payload: { id: thread, cwd: path, timestamp: date.toISOString() } },
      {
        type: "turn_context",
        payload: {
          turn_id: turn,
          cwd: path,
          approval_policy: "never",
          sandbox_policy: { type: wrongSandbox ? "danger-full-access" : task.sandbox },
        },
      },
      event({
        type: "UserMessage",
        content: [{ type: "text", text: wrong ? "old prompt" : lines("launches").at(-1).at(-1) }],
      }),
    ];
    if (done) {
      const command = { type: "CommandExecution", status: "completed",
        cwd: pathToFileURL(path).href, exit_code: badExit ? 1 : 0 };
      if (inspect) rows.push(event({
        ...command, aggregated_output: inspect,
        command: ["/bin/zsh", "-lc", lines("launches").at(-1).at(-1).split("\n").find(s => s.includes(" worker inspect "))],
      }));
      if (!inspect || (task.sandbox === "workspace-write" && !skipTest))
        rows.push(event({ ...command, command: ["/bin/zsh", "-lc", "node --test"] }));
      rows.push(
        {
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: turn,
            last_agent_message: answer ?? JSON.stringify({
              result: "Guide",
              tests: "Checked title",
              passed: !failed,
            }),
          },
        },
      );
    }
    if (longOutput)
      rows.splice(-1, 0, { type: "response_item", payload: { output: "x".repeat(300 * 1024) } });
    if (extra) rows.push({ type: "turn_context", payload: { turn_id: randomUUID() } });
    writeFileSync(
      join(folder, "rollout-fixture-" + thread + ".jsonl"),
      rows.map((v) => JSON.stringify(v) + "\n").join(""),
    );
    update({ status: done ? "done" : "working" });
  };
  const terminal = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, "worker", ...args], {
        ...options,
        env: { ...env, CODEX_THREAD_ID: "", TERMINAL: "1" },
      }),
    );
  // Fixture writes share the plan database with the running listener.
  const db = (sql) => f.evaluate(`const {DatabaseSync}=process.getBuiltinModule("node:sqlite");
    const db=new DatabaseSync(".local/workmux-callback/worker-plans.sqlite");
    db.exec("PRAGMA busy_timeout=2000");
    db.exec(${JSON.stringify(sql)});db.close();`);
  return {
    ...f,
    db,
    terminal,
    config,
    inbox,
    lines,
    progress,
    record,
    update,
    cmd,
    status,
    start,
    dispatch,
    args,
  };
}

async function until(ready, diagnostics = () => "timed out") {
  for (let i = 0; i < 100; i++) {
    if (ready()) return;
    await delay(60);
  }
  assert.fail(diagnostics());
}

test("Worker pins the coordinator, requires fresh receipt and scope, recovers one result after exit", async (t) => {
  const f = workerProject(t);
  const { env, config, cmd, record, progress, lines, update, git, status, dispatch, run } = f;
  const original = env.CODEX_THREAD_ID;
  assert.throws(() => dispatch(), /listener/);
  const stop = await f.start();
  assert.throws(() => cmd("dispatch", "--session", "other", "--brief", "docs"), /listener/);
  assert.throws(() => run(cli, "worker", "dispatch", randomUUID(), ...f.args), /task name/);
  assert.equal(lines("adds").length, 0);
  update({ missing: true });
  const child = spawn(
    process.execPath,
    [cli, "worker", "dispatch", "draft-docs", ...f.args],
    f.options,
  );
  const exit = once(child, "exit");
  let out = "";
  child.stdout.on("data", (d) => {
    out += d;
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  await until(() => progress().stage === "registration");
  const launch = lines("launches")[0];
  for (const flag of [
    "--shell=none",
    "--focus=false",
    config.sid,
    "--no-daemon",
    "workspace-write",
  ])
    assert.ok(launch.includes(flag));
  assert.match(launch.at(-1), /\$\(touch injected\)/);
  assert.ok(!existsSync(join(f.cwd, "injected")));
  assert.equal(status().state, "blocked");
  record({ wrong: true });
  update({ missing: false, old: true });
  await until(() => progress().stage === "process");
  update({ old: false, wrongWindow: true });
  await until(() => progress().stage === "window");
  update({ wrongWindow: false });
  await until(() => progress().stage === "receipt");
  record({ wrongSandbox: true });
  await delay(500);
  assert.equal(status().state, "blocked");
  assert.deepEqual(status().failure, { stage: "receipt", code: "receipt-mismatch" });
  record();
  assert.equal((await exit)[0], 0);
  const task = JSON.parse(out);
  assert.equal(task.state, "running");
  assert.equal(task.label, "draft-docs · 开发 · Codex");
  assert.equal(task.failure, undefined);
  assert.equal(dispatch().attempt, task.attempt);
  assert.equal(lines("launches").length, 1);
  assert.equal(lines("adds").length, 1);
  env.CODEX_THREAD_ID = randomUUID();
  assert.throws(() => status(), /Wrong coordinator/);
  update({ question: true });
  await until(() => lines("queue").length === 1);
  assert.ok(lines("queue")[0].includes(original));
  update({ question: false, old: true });
  await until(() => progress().stage === "process" && lines("queue").length === 2);
  update({ old: false, moved: true });
  await until(() => progress().stage === "disconnected");
  await until(() => lines("queue").length === 3);
  update({ moved: false, question: true });
  await until(() => progress().stage === "question");
  assert.equal(lines("queue").length, 3);
  update({ question: false, status: "done" });
  await until(() => progress().stage === "result" && lines("queue").length === 4);
  assert.equal(progress().state, "blocked");
  assert.deepEqual(progress().failure, { stage: "receipt", code: "missing-completion" });
  update({ moved: true });
  await stop();
  env.CODEX_THREAD_ID = original;
  assert.equal(status().stage, "listener");
  record({ done: true });
  const stopAgain = await f.start();
  await until(() => progress().delivery === "queued" && progress().report);
  await stopAgain();
  await f.start();
  const result = status();
  assert.equal(result.state, "pending-review");
  assert.equal(lines("queue").filter((a) => a.at(-1).includes("待复核")).length, 1);
  assert.ok(lines("queue").every((a) => a.includes(original) && !a.at(-1).includes("injected")));
  const path = result.workspace.path;
  const commit = () => git("-C", path, "rev-parse", "HEAD").trim();
  const verify = () => cmd("verify", "--commit", commit(), "--checks", "Reviewed heading");
  assert.throws(verify, /new commit/);
  git("-C", path, "commit", "--allow-empty", "-qm", "empty");
  assert.throws(verify, /Empty/);
  writeFileSync(join(path, "guide.md"), "# Draft");
  assert.throws(verify, /dirty/);
  git("-C", path, "add", "guide.md");
  git("-C", path, "commit", "-qm", "guide");
  assert.match(cmd("review", "--commit", commit()).diff, /guide|1 file/);
  assert.equal(verify().state, "completed");
  assert.equal(dispatch().state, "completed");
  update({ moved: false });
  writeFileSync(join(path, "notes"), "human change");
  assert.equal(f.terminal("cleanup", "draft-docs").resource.reason, "workspace-changed");
  assert.equal(readFileSync(join(path, "notes"), "utf8"), "human change");
  assert.equal(f.lines("closes").length, 0);
  assert.equal(lines("launches").length, 1);
});

test("Worker keeps a worktree on uncertain launch and never silently relaunches", async (t) => {
  const f = workerProject(t);
  await f.start();
  f.update({ failure: true });
  assert.throws(() => f.dispatch(), /window/);
  f.update({ failure: false });
  await until(() => f.progress().stage === "registration");
  assert.throws(
    () => f.dispatch(),
    (e) => {
      const state = JSON.parse(e.stdout);
      assert.equal(state.stage, "window");
      return true;
    },
  );
  assert.ok(existsSync(f.status().workspace.path));
  assert.equal(f.lines("launches").length, 1);
  assert.equal(f.cmd("cancel").state, "cancelled");
  assert.equal(f.dispatch().state, "cancelled");
});

test("Worker labels bind the first title to the attempt, never to the prompt or checkout", async (t) => {
  const f = workerProject(t);
  const stop = await f.start();
  const title = "R1 回执诊断";
  const label = title + " · 开发 · Codex";
  f.update({ failure: true });
  assert.throws(() => f.dispatch("--title", title), /blocked at window/);
  const task = f.status();
  assert.equal(task.label, label);
  assert.equal(task.workspace.name, "wm-draft-docs");
  const [call] = f.lines("launches");
  assert.equal(call[call.indexOf(f.config.sid) + 1], label);
  assert.ok(call.includes("--focus=false"));
  assert.ok(!call.at(-1).includes(title));
  await stop();
  f.record({ done: true });
  f.update({ recovered: true, failure: false });
  await f.start();
  await until(() => f.progress().report);
  assert.equal(f.cmd("review").label, label);
  assert.equal(f.dispatch("--title", "其他标题").label, label);
  assert.equal(f.dispatch().attempt, task.attempt);
  assert.equal(f.lines("launches").length, 1);
  assert.ok(!f.lines("queue")[0].at(-1).includes(title));
});

test("Worker labels reject unsafe titles before reservation or provisioning", async (t) => {
  const f = workerProject(t);
  await f.start();
  const help = f.run(cli, "--help");
  assert.match(help, /worker dispatch .*\[--title TITLE\]/);
  assert.match(help, /github dispatch .*\[--title TITLE\]/);
  assert.throws(() => f.cmd("status", "--title", "test"), /workmux-callback/);
  for (const title of ["", "  ", "abc\n", "a\tb", "x\u202ey", "x\u200by", "foo · 02",
    "PR#7 修复", "a/b", "a\\b", "a|b", "密钥", "ghp_example", "测试sk-example", "ASIA" + "Q".repeat(16), "token x", "题".repeat(29)]) {
    const result = spawnSync(process.execPath,
      [cli, "worker", "dispatch", "draft-docs", ...f.args, "--title", title], f.options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid Worker title/);
    assert.doesNotMatch(result.stderr, /ghp_example/);
  }
  assert.equal(existsSync(join(f.inbox, "draft-docs.worker")), false);
  assert.throws(() => f.run(cli, "worker", "dispatch", "secret-test", ...f.args),
    /Invalid Worker title/);
  assert.equal(f.lines("adds").length + f.lines("launches").length, 0);
});

test("Worker labels reject an uncertain focus before cleanup", async (t) => {
  const f = await finishedWorker(t);
  f.verify();
  f.update({ invalidFocus: true });
  f.cleanup();
  assert.equal(f.lines("closes").length, 0);
});

test("Worker labels keep a recovered and renamed pane managed across sessions", async (t) => {
  const { run, cwd, env, watch, observe, queued } = callbackProject(t);
  mkdirSync(join(cwd, "one"));
  run(cli, "bind");
  const task = {
    id: "recovered", attempt: randomUUID(), session: "session:" + randomUUID(),
    label: "已领取 · 开发 · Codex",
  };
  const progress = { attempt: task.attempt, pane: env.PANE, window: "window:" + randomUUID() };
  for (const [suffix, data] of [[".worker", task], [".progress", progress]])
    writeFileSync(join(cwd, ".local/workmux-callback/recovered" + suffix), JSON.stringify(data), { mode: 0o600 });
  await watch("watch", "--session", env.SID, "--auto-choose");
  await observe(["working", "working"], 0, { kind: "question", menu: true });
  assert.equal(queued().length, 0);
});

test("Worker labels handle a concurrent retry during exclusive link publication", async (t) => {
  const f = workerProject(t);
  await f.start();
  f.update({ failure: true, holdLink: true });
  const args = [cli, "worker", "dispatch", "draft-docs", ...f.args, "--title"];
  const proc = spawn(process.execPath, [...args, "首发"], f.options);
  const ended = once(proc, "close");
  await until(() => existsSync(join(f.home, "linked")));
  const retry = spawnSync(process.execPath, [...args, "重试"], f.options);
  await ended;
  assert.equal(JSON.parse(retry.stdout || "{}").label, "首发 · 开发 · Codex");
  assert.equal(f.lines("launches").length, 1);
});

test("Worker labels reserve concurrent names atomically, honoring existing Rex tabs", async (t) => {
  const f = workerProject(t);
  const stop = await f.start();
  const label = "并发 · 只读 · Codex";
  f.update({ failure: true, label });
  const jobs = ["first", "second", "third"];
  await Promise.all(jobs.map(async (id) => {
    const proc = spawn(process.execPath,
      [cli, "worker", "dispatch", id, ...f.args, "--read-only", "--title", "并发"], f.options);
    assert.equal((await once(proc, "exit"))[0], 1);
  }));
  const names = () => jobs.map((id) => JSON.parse(f.run(cli, "worker", "status", id)).label);
  const allocated = names();
  assert.deepEqual([...allocated].sort(), ["02", "03", "04"].map((n) => label + " · " + n));
  await stop();
  f.update({ label: undefined });
  await f.start();
  assert.deepEqual(names(), allocated);
  assert.equal(f.lines("launches").length, 3);
});

test("Worker labels on a concurrent retry cannot change the reservation or open a second tab", async (t) => {
  const f = workerProject(t);
  await f.start();
  f.update({ failure: true });
  const titles = ["命名甲", "命名乙", "命名丙"];
  const receipts = await Promise.all(titles.map(async (title) => {
    const proc = spawn(process.execPath,
      [cli, "worker", "dispatch", "draft-docs", ...f.args, "--title", title], f.options);
    const output = [];
    proc.stdout.on("data", (data) => output.push(data));
    assert.equal((await once(proc, "close"))[0], 1);
    if (output.length) return JSON.parse(Buffer.concat(output));
  }));
  const { attempt, label } = f.status();
  assert.equal(f.lines("adds").length, 1);
  assert.equal(f.lines("launches").length, 1);
  const [call] = f.lines("launches");
  assert.ok(call.includes(label));
  assert.ok(call.at(-1).includes(attempt));
  assert.ok(titles.some((title) => label === title + " · 开发 · Codex"));
  assert.deepEqual(receipts.filter(Boolean).map((r) => [r.attempt, r.label]),
    [[attempt, label], [attempt, label]]);
});

test("Worker labels use the UUID with a legacy listener and remain reviewable after upgrade", async (t) => {
  const f = workerProject(t);
  const stop = await f.start();
  const marker = join(f.inbox, "worker-listener");
  const { session, pid, labels } = JSON.parse(readFileSync(marker));
  assert.equal(labels, 1);
  writeFileSync(marker, JSON.stringify({ session, pid, labels }));
  assert.throws(() => f.dispatch("--interactive", "--read-only", "--agent", "dst"), /Restart the Worker listener/);
  assert.equal(f.lines("launches").length, 0);
  assert.equal(f.lines("adds").length, 0);
  writeFileSync(marker, JSON.stringify({ session, pid }));
  const proc = spawn(process.execPath,
    [cli, "worker", "dispatch", "draft-docs", ...f.args, "--read-only", "--title", "交接"], f.options);
  const exit = once(proc, "exit");
  await until(() => f.lines("launches").length);
  const { attempt, label } = f.status();
  assert.equal(label, "Worker-" + attempt);
  assert.ok(f.lines("launches")[0].includes(label));
  f.record({ done: true });
  assert.equal((await exit)[0], 0);
  await stop();
  await f.start();
  assert.equal(f.dispatch("--read-only").label, label);
  assert.equal(f.cmd("review").label, label);
  assert.equal(f.cmd("verify", "--checks", "Reviewed").state, "completed");
  assert.equal(f.terminal("cleanup", "draft-docs").resource.state, "cleaned");
  assert.equal(f.lines("closes").length, 1);
  assert.equal(f.lines("launches").length, 1);
});

test("Worker labels stop before opening if the listener changes capability mid-dispatch", async (t) => {
  const f = workerProject(t);
  await f.start();
  f.update({ downgrade: true });
  assert.throws(() => f.dispatch("--read-only"), /blocked at listener/);
  assert.equal(f.status().stage, "listener");
  assert.equal(f.lines("launches").length, 0);
});

test("Worker labels never select a lost, ambiguous or renamed development pane", async (t) => {
  const f = workerProject(t);
  await f.start();
  f.update({ failure: true });
  assert.throws(() => f.dispatch(), /blocked at window/);
  f.record();
  f.update({ recovered: true, duplicate: true, question: true });
  await until(() => f.progress().stage === "window");
  assert.equal(f.progress().accepted, undefined);
  for (const patch of [
    { duplicate: false, duplicateAgent: true },
    { duplicateAgent: false, label: "人工改名" },
    { agentLabel: "人工改名" },
  ]) {
    f.update(patch);
    await delay(650);
    assert.equal(f.progress().accepted, undefined);
    assert.equal(f.lines("queue").length, 0);
  }
  f.update({ label: undefined, agentLabel: undefined, question: false });
  await until(() => f.progress().accepted);
  f.update({ label: "人工接管", agentLabel: "人工接管", question: true });
  await until(() => f.progress().stage === "window");
  assert.equal(f.status().pane, f.config.pane);
  assert.equal(f.lines("launches").length, 1);
  assert.ok(f.lines("queue").every((a) => a.at(-1).includes("worker status")));
  assert.equal(f.lines("keys").length + f.lines("closes").length, 0);
  // Completion from the already pinned turn remains usable after process exit,
  // even if Workmux has not yet removed the agent.
  f.update({ label: undefined, agentLabel: undefined, question: false, old: true });
  f.record({ done: true });
  await until(() => f.progress().report);
  assert.equal(f.status().state, "pending-review");
});

test("Worker timeout with an empty tab stays blocked, cancellation suppresses late callbacks", async (t) => {
  const f = workerProject(t);
  await f.start();
  f.update({ missing: true });
  assert.throws(
    () => f.dispatch("--read-only"),
    (e) => JSON.parse(e.stdout).state === "blocked",
  );
  assert.equal(f.status().stage, "registration");
  assert.equal(f.lines("adds").length, 0);
  assert.equal(f.cmd("cancel").state, "cancelled");
  f.record({ done: true });
  f.update({ missing: false });
  await delay(700);
  assert.equal(f.lines("queue").length, 0);
});

for (const failure of ["none", "failed", "badExit", "badReadOnly"])
  test("instant Worker completion on baseline: " + failure, async (t) => {
    const f = workerProject(t);
    const stop = await f.start();
    const task = spawn(
      process.execPath,
      [
        cli,
        "worker",
        "dispatch",
        "draft-docs",
        ...f.args,
        ...(failure === "badExit" ? [] : ["--read-only"]),
      ],
      f.options,
    );
    const exit = once(task, "exit");
    await until(() => f.lines("launches").length === 1);
    await stop();
    await exit;
    f.record({ done: true, badExit: failure === "badReadOnly", longOutput: true, [failure]: true });
    await f.start();
    await until(() => f.lines("queue").length === 1);
    const result = f.status();
    if (failure === "none") {
      assert.equal(result.state, "pending-review");
      assert.equal(f.cmd("review").report.checked, true);
      assert.equal(f.cmd("verify", "--checks", "Reviewed guide").state, "completed");
      assert.equal(f.lines("adds").length, 0);
    } else {
      assert.equal(result.state, "blocked");
      assert.deepEqual(result.failure, failure === "failed"
        ? { stage: "report", code: "reported-failure" }
        : { stage: "command", code: "command-failed" });
      assert.throws(() => f.cmd("review"), /active Worker review/);
      assert.throws(() => f.cmd("verify", "--checks", "Checked"), /evidence|successful/);
    }
    assert.equal(f.lines("queue").length, 1);
  });

test("Worker with lost Rex receipt recovers by label only after matching the exact read-only turn", async (t) => {
  const f = workerProject(t);
  writeFileSync(join(f.inbox, "broken.worker"), "", { mode: 0o600 });
  await f.start();
  f.update({ failure: true });
  assert.throws(() => f.dispatch("--read-only"), /window/);
  f.record({ done: true, wrong: true });
  f.update({ recovered: true });
  await until(() => f.progress().stage === "receipt");
  assert.equal(f.status().state, "blocked");
  f.record({ done: true });
  await until(() => f.progress().report);
  const task = f.status();
  assert.equal(task.pane, f.config.pane);
  assert.equal(task.window, f.config.window);
  assert.equal(task.state, "pending-review");
  assert.equal(f.lines("launches").length, 1);
  assert.equal(f.lines("queue").length, 1);
});

function fakeAgent({ home, env }, agent) {
  const file = join(home, agent === "agy" ? "agy" : "dsh");
  env.PATH = home + ":" + env.PATH;
  writeFileSync(
    file,
    `#!/usr/bin/env node
    const fs = require("node:fs");
    const args = process.argv.slice(2), agy = process.argv[1].endsWith("agy");
    const resume = args.indexOf(agy ? "--conversation" : "--session-id");
    const cwd = process.cwd(), fault = process.env.FAULT;
    const id = resume < 0 || fault === "wrong" ? (agy ? "" : "session-") + require("node:crypto").randomUUID() : args[resume+1];
    const prompt = fs.readFileSync(0,"utf8");
    if (process.env.CODEX_THREAD_ID || process.env.REX_BLOCK || !prompt || args.includes(prompt)) process.exit(4);
    if (agy) {
      if (!JSON.parse(prompt).message.content || !args.includes("--sandbox") ||
          !JSON.parse(args[args.indexOf("--settings")+1]).permissions.deny.includes("command(*)")) process.exit(5);
    } else if (!args.includes("headless") || !args.includes("never") || !args.includes("read-only") ||
        !args.some(a=>a.endsWith("dsh-read-only.json"))) process.exit(6);
    fs.appendFileSync(process.env.HOME+"/runs", JSON.stringify({args,prompt,cwd})+"\\n");
    const send = row=>console.log(JSON.stringify(row));
    const answer = resume >= 0 ? "请回到终端核对。" : process.env.PROPOSAL || JSON.stringify({result:"Review",tests:"Read guide",passed:true});
    if (fault==="json") { console.log("PRIVATE invalid"); process.exit(0); }
    if (fault==="init") send({type:"PRIVATE"});
    if (fault==="nothing") process.exit(0);
    if (agy) {
      send({event:"init",conversation_id:id,init:{cwd,permission_mode:fault==="unsafe"?"always-proceed":"request-review"}});
      const step = data=>send({event:"step_update",step_update:{conversation_id:id,state:"DONE",...data}});
      step({step_type:"user_input",step_index:0});
      if (process.env.HOLD) {
        for(let i=0; i<150 && !fs.existsSync(process.env.HOME+"/release"); i++)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
      }
      if (fault==="tool") step({step_type:"tool",tool_name:"run_command",step_index:1});
      if (resume < 0) {
        const read = {step_type:"tool",tool_name:"view_file",step_index:1};
        step({...read,state:"ACTIVE"});
        step({...read,tool_info:{name:"view_file",...(fault==="read-error"?{error:{type:"UNKNOWN",message:"PRIVATE"}}:{output:"PRIVATE"})}});
      }
      send({event:"result",result:{conversation_id:id,status:"SUCCESS",response:answer}});
    } else {
      send({type:"session",sessionId:id,cwd:fault==="cwd"?"/":cwd});
      if (fault==="no-start") process.exit(0);
      send({type:"status",phase:"turn_start",turn:1});
      send({type:"status",phase:"step_start",turn:1,step:1});
      if (resume < 0 || fault==="tool") {
        send({type:"tool_call",tool:fault==="bash"?"bash":"read",callId:"one",input:{file_path:"guide"}});
        if (fault!=="missing") send({type:"tool_result",status:"completed",callId:"one",
          ...(fault==="read-error"?{error:"PRIVATE"}:{}),truncated:true,
          result:fault==="truncated"?"PRIVATE":"PRIVATE [exit code: 1]".padEnd(8192,"x")});
      }
      if (fault==="mismatch") send({type:"tool_result",status:"completed",callId:"PRIVATE",result:"PRIVATE"});
      if (fault==="error") send({type:"error",message:"PRIVATE"});
      send({type:"status",phase:"step_end",turn:1,step:1});
      send({type:"status",phase:"turn_end",turn:1,reason:{kind:"completed"}});
      if (fault!=="no-final") send({type:"final",sessionId:id,reason:{kind:"completed"},text:answer});
    }
    if (fault==="exit") process.exitCode = 1;
  `,
    { mode: 0o700 },
  );
}

for (const agent of ["agy", "dst"]) {
  test(
    agent + " read-only Worker requires a fresh one-shot receipt, never relaunches",
    async (t) => {
      const f = workerProject(t);
      f.update({ headless: true, missing: true });
      fakeAgent(f, agent);
      f.terminal("enable", "--auto-review", "--auto-cleanup");
      await f.start();
      assert.throws(() => f.dispatch("--agent", agent), /read-only/);
      assert.throws(() => f.dispatch("--agent", agent, "--read-only"), /--interactive or --headless/);
      assert.throws(() => f.dispatch("--agent", agent, "--interactive", "--headless", "--read-only"), /--interactive or --headless/);
      assert.throws(() => f.dispatch("--agent", "codex", "--headless"), /Codex uses neither/);
      assert.throws(() => f.dispatch("--agent", "shell"), /Expected codex/);
      assert.equal(f.lines("launches").length, 0);
      const dispatch = () => f.dispatch("--read-only", "--headless", "--agent", agent);
      const task = dispatch();
      assert.equal(task.agent, agent);
      assert.equal(task.label, "draft-docs · 只读 · " + agent);
      assert.ok(["running", "pending-review"].includes(task.state));
      await until(() => f.progress().report && f.lines("queue").length);
      assert.equal(dispatch().state, "pending-review");
      assert.throws(() => f.dispatch("--read-only"), /different parameters/);
      assert.equal(f.lines("launches").length, 1);
      assert.equal(f.lines("runs").length, 1);
      assert.equal(f.lines("adds").length, 0);
      assert.equal(f.lines("queue").length, 1);
      assert.equal(f.cmd("review", "--request", task.attempt).state, "pending-review");
      const file = join(f.inbox, "draft-docs.runner");
      const original = readFileSync(file);
      assert.doesNotMatch(original.toString(), /PRIVATE|step_update|tool_info|callId/);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(original), pid: 0 }));
      assert.throws(() => f.cmd("review"), /changed Worker/);
      assert.throws(() => f.cmd("verify", "--checks", "Checked guide"), /evidence/);
      writeFileSync(file, original);
      assert.equal(f.cmd("verify", "--checks", "Checked guide").state, "completed");
      assert.equal(f.terminal("cleanup", "draft-docs").resource.reason, "headless-runner");
      assert.equal(f.lines("closes").length, 0);
    },
  );

  test(agent + " binding is explicit, scoped, separate from Codex and advice-only", async (t) => {
    const f = project(t);
    const { run, env, cwd, home, options } = f;
    simulatedTools(f);
    fakeAgent(f, agent);
    const thread = (agent === "agy" ? "" : "session-") + randomUUID();
    const update = (status, wrongOwner = false) => {
      writeFileSync(
        join(cwd, "next"),
        JSON.stringify({ time: Date.now(), mixed: true, status, wrongOwner }),
      );
      renameSync(join(cwd, "next"), join(cwd, "fixture"));
    };
    update(["working", "working"]);
    assert.throws(() => run(cli, "bind", "--agent", agent), /UUID/);
    run(cli, "bind", "--agent", agent, "--thread", thread);
    assert.throws(
      () => run(cli, "bind", "--thread", thread.replace("session-", "")),
      /already bound/,
    );
    const args = [cli, "watch", "--session", env.SID, "--thread", thread, "--include", "agy,dst"];
    assert.throws(() => run(...args, "--auto-choose"), /Auto-choice/);
    assert.throws(() => run(cli, "worker", "status", "test", "--thread", thread), /terminal/);
    const doctor = (...extra) =>
      spawnSync(process.execPath, [cli, "doctor", "--session", env.SID, ...extra], options).stderr;
    assert.match(doctor(), /0 scoped agents/);
    assert.match(doctor("--include", "agy,dst"), /2 scoped agents/);
    update(["working", "working"], true);
    assert.match(doctor("--include", "dst"), /0 scoped agents/);
    update(["working", "working"]);
    const child = spawn(process.execPath, args, options);
    const exit = once(child, "exit");
    f.watchers.push(async () => {
      child.kill();
      await exit;
    });
    let logs = "";
    child.stderr.on("data", (d) => {
      logs += d;
    });
    await until(
      () => logs.includes("ready ·"),
      () => logs,
    );
    update(["done", "blocked"]);
    const notices = join(cwd, "notifications");
    await until(
      () => existsSync(notices) && readFileSync(notices, "utf8").trim().split("\n").length === 2,
      () => logs,
    );
    const calls = readFileSync(join(home, "runs"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(calls.length, 2);
    assert.ok(
      calls.every((c) => c.args.includes(thread) && !c.prompt.includes("private raw pane")),
    );
    assert.match(calls[0].prompt, /done/);
    assert.match(calls[1].prompt, /question/);
    assert.ok(!existsSync(join(cwd, "queued")));
    assert.doesNotMatch(logs, /private raw pane/);
  });
}

test("headless rejects missing results, shell calls, wrong identity, unsafe mode and nonzero exit", (t) => {
  const f = project(t);
  const url = new URL("../src/headless.mjs", import.meta.url).href;
  for (const agent of ["agy", "dst"]) {
    fakeAgent(f, agent);
    const resume = (agent === "agy" ? "" : "session-") + randomUUID();
    for (const fault of [
      "wrong",
      "exit",
      "tool",
      ...(agent === "agy" ? ["unsafe"] : ["missing", "bash", "cwd"]),
    ]) {
      f.env.FAULT = fault;
      const opts = ["wrong", "tool"].includes(fault) ? JSON.stringify({ resume }) : "{}";
      assert.throws(
        () =>
          f.evaluate(
            `import { headless } from "${url}"; await headless("${agent}", "test", ${opts});`,
          ),
        /Worker turn unconfirmed/,
      );
    }
  }
});

test("a terminal can dispatch a read-only dst Worker under an agy advisor without exposing its report", async (t) => {
  const f = workerProject(t);
  f.update({ headless: true, missing: true, terminal: true });
  fakeAgent(f, "agy");
  fakeAgent(f, "dst");
  const id = randomUUID();
  delete f.env.CODEX_THREAD_ID;
  f.run(cli, "rebind", "--agent", "agy", "--thread", id);
  await f.start();
  assert.throws(() => f.dispatch("--thread", id), /read-only/);
  assert.throws(
    () =>
      f.dispatch("--thread", id, "--headless", "--agent", "dst", "--edit", "a", "--test-file", "test/a.test.mjs"),
    /read-only/,
  );
  assert.throws(() => f.dispatch("--read-only", "--thread", randomUUID()), /terminal/);
  const result = f.dispatch("--read-only", "--headless", "--agent", "dst", "--thread", id);
  assert.equal(result.agent, "dst");
  await until(() => f.lines("notifications").length === 1);
  assert.equal(f.lines("runs").length, 2);
  const call = f.lines("runs")[1];
  assert.ok(call.args.includes(id));
  assert.match(call.prompt, /pending-review/);
  assert.doesNotMatch(call.prompt, /Read guide|touch injected/);
  assert.deepEqual(f.lines("notifications"), ["请回到终端核对。"]);
  assert.equal(f.lines("queue").length, 0);
  assert.equal(f.cmd("verify", "--thread", id, "--checks", "Reviewed").state, "completed");
});

function finishedWorker(t, ...flags) {
  return finishTurn(t, {}, ...flags);
}

async function finishTurn(t, result, ...flags) {
  const f = workerProject(t);
  if (flags.length) f.terminal("enable", ...flags);
  f.stop = await f.start();
  const child = spawn(
    process.execPath,
    [cli, "worker", "dispatch", "draft-docs", ...f.args, "--read-only"],
    f.options,
  );
  const exit = once(child, "exit");
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  await until(() => f.lines("launches").length && existsSync(join(f.inbox, "worker-change")));
  f.record({ done: true, ...result });
  assert.equal((await exit)[0], result.failed ? 1 : 0, output);
  await until(() => f.progress().delivery === "queued");
  f.verify = () => f.cmd("verify", "--checks", "Independently compared heading");
  f.cleanup = () => f.terminal("cleanup", "draft-docs").resource;
  return f;
}

test("Worker policies require an operator, default to notification only and never enroll past attempts", async (t) => {
  const f = await finishedWorker(t);
  assert.deepEqual(f.terminal("policy"), { enabled: false });
  assert.throws(() => f.run(cli, "worker", "enable", "--auto-cleanup"), /maintainer/);
  assert.throws(() => f.cmd("cleanup"), /maintainer/);
  assert.throws(() => f.terminal("enable", "--auto-review", "--delay", "1"), /delay/);
  assert.throws(() => f.terminal("enable", "--auto-cleanup", "--delay", "0"), /delay/);
  assert.equal(f.terminal("enable", "--auto-review", "--auto-cleanup").delay, 60);
  assert.match(f.lines("queue")[0].at(-1), /worker status/);
  assert.throws(() => f.cmd("review", "--request", f.status().attempt), /active Worker review/);
  assert.equal(f.cleanup().reason, "pending-review");
  assert.equal(f.cmd("review").report.checked, true);
  assert.equal(f.verify().resource.reason, "automatic-cleanup-disabled");
  assert.equal(f.lines("closes").length, 0);
});

test("Worker review request is attempt-bound, read-only and revocable before delivery", async (t) => {
  const f = await finishedWorker(t, "--auto-review", "--auto-cleanup");
  const { attempt } = f.status();
  const message = f.lines("queue")[0].at(-1);
  assert.ok(message.includes("worker review draft-docs --request " + attempt));
  assert.doesNotMatch(message, /injected|Guide|--checks/);
  assert.throws(() => f.cmd("review", "--request", randomUUID()), /active Worker review/);
  assert.equal(f.cmd("review", "--request", attempt).state, "pending-review");
  assert.equal(f.status().state, "pending-review");
  f.terminal("disable");
  f.terminal("enable", "--auto-review", "--auto-cleanup");
  assert.throws(() => f.cmd("review", "--request", attempt), /active Worker review/);
  f.record({ done: true, extra: true });
  assert.throws(() => f.cmd("review"), /changed Worker/);
  assert.throws(f.verify, /evidence/);
  assert.equal(f.lines("closes").length, 0);
});

test("Worker cleanup waits across listener restart and removes only the exact pane once", async (t) => {
  const f = await finishedWorker(t, "--auto-review", "--auto-cleanup", "--delay", "2");
  f.update({ sibling: "block:" + randomUUID() });
  const { resource } = f.verify();
  assert.equal(resource.state, "pending");
  await f.stop();
  assert.equal(f.status().report.result, "Guide");
  assert.equal(f.lines("closes").length, 0);
  await f.start();
  await until(() => existsSync(join(f.home, "closed")));
  const result = f.status();
  assert.equal(result.state, "completed");
  assert.equal(result.resource.state, "cleaned");
  assert.ok(result.resource.at >= resource.due);
  assert.equal(f.cleanup().state, "cleaned");
  assert.deepEqual(f.lines("closes"), [
    [
      "--autostart=false",
      "block",
      "close",
      "-s",
      f.config.sid,
      "-w",
      f.config.window,
      f.config.pane,
    ],
  ]);
  assert.equal(f.lines("queue").length, 1);
  assert.equal(f.lines("launches").length, 1);
});

test("A young done record defers a due cleanup without taking over the Worker", async (t) => {
  const f = await finishedWorker(t, "--auto-cleanup", "--delay", "1");
  f.update({ age: 0 });
  f.verify();
  await delay(2000);
  assert.equal(f.lines("closes").length, 0);
  assert.equal(existsSync(join(f.inbox, "draft-docs.intent")), false);
  assert.equal(f.status().state, "completed");
  f.update({ age: 1 });
  await until(() => existsSync(join(f.home, "closed")));
  assert.equal(f.lines("closes").length, 1);
});

test("Native cleanup requires explicit engine selection and is independent from watch", (t) => {
  const f = workerProject(t);
  assert.throws(() => f.terminal("enable", "--auto-review", "--include", "dst"), /include/);
  for (const bad of ["", "dst,dst", "codex", "agy,", "any"])
    assert.throws(() => f.terminal("enable", "--auto-cleanup", "--include", bad), /include/);
  f.terminal("enable", "--auto-cleanup", "--include", "agy,dst");
  assert.deepEqual(f.terminal("policy").include, ["agy", "dst"]);
  assert.equal(f.terminal("enable", "--auto-cleanup").include, undefined);
});

test("Retirement is opt-in and never promotes a cancelled task or an active review", async t => {
  const f = await finishedWorker(t, "--auto-cleanup", "--delay", "1");
  const preview = () => f.terminal("resources", "--session", f.config.sid, "--retire")[0].retirement;
  assert.equal(preview().state, "retained");
  assert.throws(() => f.terminal("enable", "--auto-review", "--auto-retire"));
  assert.equal(f.cmd("cancel").state, "cancelled");
  await delay(1600);
  assert.equal(f.status().resource.state, "retained");
  assert.equal(preview().state, "ready");
  assert.throws(() => f.cmd("sweep", "--retire"), /maintainer/);
  assert.throws(() => f.terminal("sweep", "draft-docs"));
  const task = JSON.parse(readFileSync(join(f.inbox, "draft-docs.worker")));
  const native = { ...task, id: "native", agent: "dst", interactive: true, attempt: randomUUID() };
  writeFileSync(join(f.inbox, "native.worker"), JSON.stringify(native), { mode: 0o600 });
  assert.throws(() => f.terminal("sweep", "draft-docs,native", "--retire"), /Codex/);
  assert.equal(f.lines("closes").length, 0);
  assert.equal(f.terminal("sweep", "draft-docs", "--retire")[0].resource.state, "cleaned");
  assert.equal(f.status().state, "cancelled");
  assert.equal(f.lines("closes").length, 1);
  assert.throws(() => f.verify());
});

test("Retirement waits triple the configured delay for a failed report and preserves it", async t => {
  const f = await finishTurn(t, { failed: true }, "--auto-cleanup", "--auto-retire", "--delay", "1");
  const original = f.progress();
  assert.equal(f.terminal("policy").retire, true);
  assert.equal(f.status().state, "blocked");
  await delay(1400);
  assert.equal(f.lines("closes").length, 0);
  assert.equal(f.status().resource.due, original.at + 3000);
  await until(() => f.status().resource.state === "cleaned");
  assert.equal(f.lines("closes").length, 1);
  assert.deepEqual(f.progress(), original);
  assert.equal(f.status().state, "blocked");
  assert.equal(existsSync(join(f.inbox, "draft-docs.decision")), false);
});

test("Worker sweep stops if the listener changes during the screen read", async t => {
  const f = await finishedWorker(t, "--auto-review");
  f.verify();
  f.terminal("enable", "--auto-cleanup", "--delay", "1");
  f.update({ swapListener: true });
  await delay(1500);
  assert.equal(f.terminal("sweep", "draft-docs")[0].resource.reason, "listener-changed");
  assert.equal(f.lines("closes").length, 0);
});

test("Only the maintainer can sweep an explicit list of older completed local Workers", async (t) => {
  const f = await finishedWorker(t, "--auto-review");
  f.verify();
  f.terminal("enable", "--auto-cleanup", "--delay", "1");
  assert.throws(() => f.cmd("sweep"), /maintainer/);
  assert.throws(() => f.terminal("sweep", "draft-docs,draft-docs"));
  assert.throws(() => f.terminal("sweep", "draft-docs,unknown"));
  await delay(1500);
  assert.equal(f.status().resource.reason, "automatic-cleanup-disabled");
  const list = () => f.terminal("resources", "--session", f.config.sid);
  assert.throws(() => f.terminal("resources", "--session", "other"));
  const inventory = list();
  assert.deepEqual(inventory.map((w) => w.id), ["draft-docs"]);
  assert.equal(inventory[0].resource.reason, "automatic-cleanup-disabled");
  assert.doesNotMatch(JSON.stringify(inventory), /"report"|"attempt"|"checks"|"workspace"|"pane"/);
  assert.equal(f.lines("closes").length, 0);
  assert.equal(f.terminal("sweep", "draft-docs")[0].resource.state, "cleaned");
  assert.deepEqual(list(), []);
  assert.equal(f.lines("closes").length, 1);
  assert.equal(f.terminal("sweep", "draft-docs")[0].resource.state, "cleaned");
  assert.equal(f.lines("closes").length, 1);
});

test("Worker labels cannot be substituted in the reservation and the live tab together", async (t) => {
  const f = await finishedWorker(t);
  f.verify();
  const file = join(f.inbox, "draft-docs.worker");
  const task = JSON.parse(readFileSync(file));
  task.label = "其他 · 只读 · Codex";
  writeFileSync(file, JSON.stringify(task));
  assert.equal(f.status().label, undefined);
  assert.equal(f.cleanup().reason, "missing-identity");
  assert.equal(f.lines("closes").length, 0);
});

test("Worker manual retry handles preflight failure, uncertain close and a replaced process", async (t) => {
  const f = await finishedWorker(t);
  f.verify();
  f.update({ offline: true });
  assert.equal(f.cleanup().state, "failed");
  f.update({ offline: false, instance: "different-service" });
  assert.equal(f.cleanup().state, "failed");
  assert.equal(f.lines("closes").length, 0);
  f.update({ instance: "fixture", lost: true });
  assert.equal(f.cleanup().state, "unconfirmed");
  await f.stop();
  f.update({ old: true, lost: false });
  await f.start();
  assert.equal(f.cleanup().state, "unconfirmed");
  f.update({ missing: true, moved: true });
  assert.equal(f.cleanup().state, "unconfirmed");
  f.update({ exited: true });
  assert.equal(f.cleanup().state, "cleaned");
  assert.equal(f.lines("closes").length, 1);
  assert.equal(f.lines("queue").length, 1);
  assert.equal(f.status().state, "completed");
});

for (const [reason, patch] of [
  ["takeover", {}],
  ["cancelled", { cancelled: true }],
  ["already-absent", { missing: true, moved: true, exited: true }],
  ["process-or-input-changed", { input: true }],
  ["process-or-input-changed", { old: true }],
  ["window-or-focus-changed", { focus: true }],
  ["window-or-focus-changed", { label: "交接" }],
  ["window-or-focus-changed", { duplicate: true }],
  ["agent-changed", { agentLabel: "手动改名" }],
  ["window-or-focus-changed", { takeFocus: true }],
  ["owner-changed", { started: "reused" }],
  ["turn-or-evidence-changed", { extra: true }],
])
  test("Worker preserves other work on " + JSON.stringify(patch), async (t) => {
    const f = await finishedWorker(t, "--auto-cleanup");
    f.verify();
    if (reason === "takeover") f.terminal("keep", "draft-docs");
    if (patch.cancelled) f.cmd("cancel");
    f.update(patch);
    if (patch.started || patch.extra) f.record({ done: true, extra: patch.extra });
    assert.equal(f.cleanup().reason, reason);
    assert.equal(f.status().state, "completed");
    assert.equal(f.lines("closes").length, 0);
  });

const editArgs = ["--edit", "value.mjs", "--test-file", "test/value.test.mjs"];

async function developmentProject(t, agent, after = "42") {
  const f = workerProject(t);
  f.update({ headless: true, missing: true });
  fakeAgent(f, agent);
  f.env.PROPOSAL = JSON.stringify({
    result: "Fix the value",
    passed: true,
    before: "41",
    after,
    tests: "untrusted success",
    checked: true,
  });
  if (process.env.NATIVE_SANDBOX) f.env.NATIVE_SANDBOX = "1";
  mkdirSync(join(f.cwd, "test"));
  writeFileSync(join(f.cwd, "value.mjs"), "export default 41;\n");
  writeFileSync(
    join(f.cwd, "test/value.test.mjs"),
    `
    import assert from "node:assert/strict";
    import {test} from "node:test";
    import {writeFileSync} from "node:fs";
    import value from "../value.mjs";
    test("checks the changed file", ()=>{
      assert.equal(value,42);
      assert.equal(process.env.HOME,undefined);
      assert.equal(process.env.PROPOSAL,undefined);
      assert.throws(()=>writeFileSync("bad","1"));
    });
  `,
  );
  f.git("add", "value.mjs", "test/value.test.mjs");
  f.git("commit", "-qm", "fixture");
  f.develop = () => f.dispatch("--headless", "--agent", agent, ...editArgs);
  await f.start();
  return f;
}

for (const agent of ["agy", "dst"]) {
  test(
    agent + " development binds one edit and a real Node test to the delivered commit",
    async (t) => {
      const f = await developmentProject(t, agent, "42");
      f.terminal("enable", "--auto-review");
      const task = f.develop();
      const { path } = task.workspace;
      assert.notEqual(path, f.cwd);
      await until(() => f.progress().report && f.lines("queue").length);
      assert.equal(f.develop().state, "pending-review");
      assert.throws(
        () => f.dispatch("--headless", "--agent", agent, ...editArgs.slice(0, -1), "test/x.test.mjs"),
        /different parameters/,
      );
      const review = f.cmd("review", "--request", task.attempt);
      assert.equal(review.reason, "needs-authorized-commit");
      assert.equal(review.report.checked, true);
      assert.equal(review.report.tests, "node --test test/value.test.mjs (exit 0)");
      assert.equal(review.dirty, true);
      assert.equal(f.lines("runs")[0].cwd, path);
      assert.equal(f.lines("runs").length, 1);
      assert.equal(f.lines("adds").length, 1);
      assert.equal(f.lines("tests").length, 1);
      const testRun = f.lines("tests")[0];
      assert.deepEqual(testRun.env, {});
      assert.equal(testRun.cwd, path);
      assert.equal(testRun.args.at(-1), task.testFile);
      assert.equal(testRun.timeout, 30000);
      assert.equal(readFileSync(join(f.cwd, task.edit), "utf8"), "export default 41;\n");
      assert.equal(readFileSync(join(path, task.edit), "utf8"), "export default 42;\n");
      const git = (...args) => f.git("-C", path, ...args).trim();
      const verify = () =>
        f.cmd(
          "verify",
          "--checks",
          "Rechecked independently",
          "--commit",
          git("rev-parse", "HEAD"),
        );
      assert.throws(verify, /new commit/);
      writeFileSync(join(path, task.edit), "export default 43;\n");
      git("commit", "-qam", "wrong");
      assert.throws(verify, /tested edit/);
      writeFileSync(join(path, task.edit), "export default 42;\n");
      git("commit", "-qam", "tested");
      const file = join(f.inbox, "draft-docs.runner");
      const record = JSON.parse(readFileSync(file));
      writeFileSync(file, JSON.stringify({ ...record, check: { ...record.check, exit: 1 } }));
      assert.throws(verify, /evidence/);
      writeFileSync(file, JSON.stringify(record));
      assert.equal(f.cmd("review", "--commit", git("rev-parse", "HEAD")).dirty, false);
      assert.equal(verify().state, "completed");
      assert.equal(f.lines("queue").length, 1);
      assert.equal(f.lines("closes").length, 0);
    },
  );
}

test("development refuses implicit, conflicting, unsafe or linked paths", async (t) => {
  const f = await developmentProject(t, "dst");
  for (const args of [[], ["--headless", "--agent", "agy", "--read-only"], ["--agent", "codex"]])
    assert.throws(() => f.dispatch(...args, ...editArgs), /development Worker/);
  for (const file of [
    "../file",
    "/tmp/file",
    ".git/config",
    "a//b",
    "test/value.test.mjs",
    "-p",
    "a/../b",
  ])
    assert.throws(
      () => f.dispatch("--headless", "--agent", "dst", "--edit=" + file, ...editArgs.slice(2)),
      /distinct/,
    );
  assert.throws(() => f.dispatch("--headless", "--agent", "dst", "--edit", "foo"), /distinct/);
  assert.throws(() => f.dispatch("--headless", "--agent", "dst", ...editArgs, "--edit", "foo"), /exactly one/);
  for (const agent of ["agy", "dst"]) {
    const mode = ["--interactive", "--agent", agent];
    assert.throws(() => f.dispatch(...mode, "--read-only", ...editArgs), /development Worker/);
    assert.throws(() => f.dispatch(...mode, ...editArgs, "--edit", "VALUE.mjs"), /distinct/);
    assert.throws(() => f.dispatch(...mode, ...editArgs, "--test-file", "test/x.test.mjs"), /Duplicate/);
  }
  assert.equal(f.lines("adds").length, 0);
  symlinkSync("value.mjs", join(f.cwd, "link.mjs"));
  f.git("add", "link.mjs");
  f.git("commit", "-qm", "linked");
  assert.throws(
    () => f.dispatch("--headless", "--agent", "dst", "--edit", "link.mjs", ...editArgs.slice(2)),
    /workspace/,
  );
  assert.equal(f.lines("launches").length, 0);
  assert.deepEqual(f.status().failure, { stage: "worker", code: "workspace-changed" });
});

test("a missing engine on PATH reports engine-launch without opening Rex", async (t) => {
  const f = workerProject(t);
  f.env.PATH = f.home + ":/usr/bin:/bin";
  const stop = await f.start();
  assert.throws(() => f.dispatch("--read-only", "--headless", "--agent", "agy"), /window/);
  assert.equal(f.lines("launches").length, 0);
  await stop();
  assert.deepEqual(f.status().failure, { stage: "engine", code: "engine-launch" });
});

test("development refuses a failed test despite a model success claim and preserves changes", async (t) => {
  const f = await developmentProject(t, "dst", "43");
  // A fast failure can reach the listener before dispatch returns.
  const dispatch = spawnSync(
    process.execPath,
    [cli, "worker", "dispatch", "draft-docs", ...f.args, "--headless", "--agent", "dst", ...editArgs],
    f.options,
  );
  const { state, workspace } = JSON.parse(dispatch.stdout);
  assert.ok(state === "running" || state === "blocked");
  assert.equal(dispatch.status, state === "blocked" ? 1 : 0);
  await until(() => f.progress().report);
  const result = f.status();
  assert.equal(result.state, "blocked");
  assert.equal(result.report.checked, false);
  assert.deepEqual(result.failure, { stage: "test", code: "test-failed" });
  assert.match(result.report.tests, /exit 1/);
  assert.equal(readFileSync(join(workspace.path, "value.mjs"), "utf8"), "export default 43;\n");
  assert.throws(() => f.cmd("verify", "--checks", "Manual"), /evidence/);
});

for (const action of ["cancel", "keep", "rename", "dirty", "late edit", "ambiguous"]) {
  test("development leaves the worktree alone after " + action, async (t) => {
    const f = await developmentProject(t, "agy");
    f.env.HOLD = "1";
    if (action === "late edit") f.update({ lateEdit: true });
    if (action === "ambiguous")
      f.env.PROPOSAL = JSON.stringify({
        result: "Bad edit",
        passed: true,
        before: "e",
        after: "E",
      });
    const { workspace } = f.develop();
    const file = join(workspace.path, "value.mjs");
    if (action === "cancel") f.cmd("cancel");
    if (action === "keep") f.terminal("keep", "draft-docs");
    if (action === "rename") f.update({ label: "维护者接管" });
    if (action === "dirty") writeFileSync(file, "human work");
    writeFileSync(join(f.home, "release"), "");
    await until(() => JSON.parse(readFileSync(join(f.inbox, "draft-docs.runner"))).failed);
    if (action === "ambiguous") {
      await until(() => f.progress().stage === "failed");
      assert.deepEqual(f.status().failure, { stage: "replacement", code: "replacement-not-unique" });
    }
    assert.equal(
      readFileSync(file, "utf8"),
      action === "dirty" || action === "late edit" ? "human work" : "export default 41;\n",
    );
    assert.equal(f.lines("tests").length, 0);
    assert.throws(() => f.cmd("verify", "--checks", "Manual"), /evidence/);
  });
}

test("development rechecks takeover during commit verification", async (t) => {
  const f = await developmentProject(t, "dst");
  const { workspace } = f.develop();
  await until(() => f.progress().report);
  f.git("-C", workspace.path, "commit", "-qam", "tested");
  const sha = f.git("-C", workspace.path, "rev-parse", "HEAD").trim();
  f.update({ lateKeep: true });
  assert.throws(() => f.cmd("verify", "--checks", "Reviewed", "--commit", sha), /taken over/);
  assert.equal(f.status().state, "pending-review");
  assert.equal(f.status().resource.reason, "takeover");
});

// Failures may arrive on either side of the dispatch response.
async function blockedWorker(f, ...flags) {
  const child = spawnSync(
    process.execPath, [cli, "worker", "dispatch", "draft-docs", ...f.args, ...flags], f.options,
  );
  assert.doesNotMatch(child.stdout + child.stderr, /PRIVATE/);
  const first = JSON.parse(child.stdout);
  assert.ok(["blocked", "running"].includes(first.state));
  assert.equal(child.status, first.state === "blocked" ? 1 : 0);
  await until(() => f.progress().delivery === "queued");
  const result = f.status();
  assert.equal(result.state, "blocked");
  assert.equal(result.resource.state, "retained");
  assert.equal(result.delivery, "queued");
  assert.equal(f.lines("queue").length, 1);
  assert.doesNotMatch(JSON.stringify([result, f.progress(), f.lines("queue")]), /PRIVATE/);
  assert.throws(() => f.cmd("review"), /active Worker review/);
  assert.throws(() => f.cmd("verify", "--checks", "Checked"), /evidence/);
  return result;
}

test("replaying legacy failed reports never invents a diagnostic", () => {
  for (const report of [
    { result: "No proposal", tests: "No test", passed: false },
    { passed: false },
  ]) {
    for (const t of [{}, { edit: "value.mjs" }]) {
      const result = runnerReport(t, { report });
      assert.equal(result.passed, false);
      assert.equal(result.failure, undefined);
    }
  }
});

for (const [agent, fault, stage, code] of [
  ["agy", "absent", "engine", "engine-launch"],
  ["dst", "nothing", "init", "missing-init"],
  ["dst", "no-start", "protocol", "missing-start"],
  ["dst", "error", "protocol", "event-error"],
  ["dst", "mismatch", "tool", "tool-mismatch"],
  ["agy", "unsafe", "init", "unsafe-mode"],
  ["dst", "cwd", "init", "wrong-directory"],
  ["agy", "init", "init", "invalid-init"],
  ["dst", "json", "protocol", "event-invalid"],
  ["agy", "read-error", "tool", "tool-failed"],
  ["dst", "read-error", "tool", "tool-failed"],
  ["dst", "bash", "tool", "tool-denied"],
  ["agy", "tool", "tool", "tool-denied"],
  ["dst", "missing", "tool", "tool-incomplete"],
  ["dst", "truncated", "protocol", "event-truncated"],
  ["dst", "no-final", "protocol", "missing-final"],
  ["agy", "exit", "engine", "engine-exit"],
  ["dst", "bad-report", "report", "invalid-json"],
]) {
  test("safe failure for " + agent + " " + fault, async (t) => {
    const f = workerProject(t);
    f.update({ headless: true, missing: true });
    fakeAgent(f, agent);
    f.env.FAULT = fault;
    if (fault === "absent") f.update({ engineMissing: true });
    if (fault === "bad-report") f.env.PROPOSAL = "PRIVATE invalid answer";
    const stop = await f.start();
    const result = await blockedWorker(f, "--read-only", "--headless", "--agent", agent);
    assert.deepEqual(result.failure, { stage, code });
    const runner = readFileSync(join(f.inbox, "draft-docs.runner"), "utf8");
    assert.doesNotMatch(runner, /PRIVATE|step_update|tool_info|callId|stack/);
    if (fault === "unsafe") {
      const path = join(f.inbox, "draft-docs.runner");
      const old = JSON.parse(runner);
      delete old.failure;
      writeFileSync(path, JSON.stringify(old));
      await until(() => !f.progress().failure);
      assert.equal(f.status().state, "blocked");
      writeFileSync(path, JSON.stringify({ ...old, failure: { stage, code, raw: "PRIVATE" } }));
      await until(() => f.progress().failure);
      assert.deepEqual(f.progress().failure, { stage, code });
      writeFileSync(path, JSON.stringify({ ...old, failure: { stage, code: "PRIVATE" } }));
      await until(() => f.progress().failure?.code === "unconfirmed");
      assert.deepEqual(f.status().failure, { stage: "worker", code: "unconfirmed" });
      assert.equal(f.lines("queue").length, 1);
      writeFileSync(path, runner);
      await until(() => f.progress().failure?.code === code);
    }
    await stop();
    assert.deepEqual(f.status().failure, { stage, code });
  });
}

test("development reports workspace-changed before starting the engine", async (t) => {
  const f = await developmentProject(t, "agy");
  f.update({ editBeforeStart: true });
  const result = await blockedWorker(f, "--headless", "--agent", "agy", ...editArgs);
  assert.deepEqual(result.failure, { stage: "worker", code: "workspace-changed" });
  assert.equal(readFileSync(join(result.workspace.path, "value.mjs"), "utf8"), "human work");
  assert.equal(f.lines("tests").length, 0);
});

for (const [testFault, code] of [
  ["launch", "test-launch"],
  ["signal", "test-unconfirmed"],
  ["changed", "test-changed"],
]) {
  test("safe failure for sandbox " + code, async (t) => {
    const f = await developmentProject(t, "dst");
    f.update({ testFault });
    const result = await blockedWorker(f, "--headless", "--agent", "dst", ...editArgs);
    assert.deepEqual(result.failure, { stage: "test", code });
    const runner = readFileSync(join(f.inbox, "draft-docs.runner"), "utf8");
    assert.doesNotMatch(runner, /PRIVATE|Fix the value|stack/);
    assert.equal(f.lines("tests").length, 1);
  });
}

for (const [answer, stage, code] of [
  ["PRIVATE invalid", "proposal", "proposal-json"],
  [JSON.stringify({ passed: true, result: "OK" }), "proposal", "proposal-fields"],
  [JSON.stringify({ passed: true, result: "OK", before: "41", after: "\0PRIVATE" }),
    "replacement", "replacement-invalid"],
]) {
  test("safe failure for development " + code, async (t) => {
    const f = await developmentProject(t, "agy");
    f.env.PROPOSAL = answer;
    const result = await blockedWorker(f, "--headless", "--agent", "agy", ...editArgs);
    assert.deepEqual(result.failure, { stage, code });
    assert.doesNotMatch(readFileSync(join(f.inbox, "draft-docs.runner"), "utf8"), /PRIVATE/);
    assert.equal(f.lines("tests").length, 0);
    assert.equal(readFileSync(join(result.workspace.path, "value.mjs"), "utf8"), "export default 41;\n");
  });
}

for (const [answer, code] of [
  ["PRIVATE", "invalid-json"],
  [JSON.stringify({ result: "PRIVATE" }), "invalid-fields"],
  [JSON.stringify({ result: "PRIVATE".repeat(200), tests: "ok", passed: true }), "too-long"],
  [JSON.stringify({ result: "PRIVATE password", tests: "ok", passed: true }), "sensitive-content"],
  [JSON.stringify({ result: "PRIVATE " + "a".repeat(40), tests: "ok", passed: true }), "sensitive-content"],
]) {
  test("safe failure for Codex report " + code + " length " + answer.length, async (t) => {
    const f = workerProject(t);
    const stop = await f.start();
    const child = spawn(process.execPath,
      [cli, "worker", "dispatch", "draft-docs", ...f.args, "--read-only"], f.options);
    const exit = once(child, "exit");
    await until(() => f.lines("launches").length === 1);
    f.record({ done: true, answer });
    await exit;
    await until(() => f.progress().delivery === "queued");
    await stop();
    const result = f.status();
    assert.deepEqual(result.failure, { stage: "report", code });
    assert.deepEqual(result.report, { passed: false });
    assert.equal(result.state, "blocked");
    assert.doesNotMatch(JSON.stringify([result, f.progress(), f.lines("queue")]), /PRIVATE/);
    const path = join(f.inbox, "draft-docs.progress");
    const old = f.progress();
    delete old.failure;
    writeFileSync(path, JSON.stringify(old));
    assert.equal(f.status().state, "blocked");
    assert.equal(f.status().failure, undefined);
    const forged = {
      ...old, failure: { stage: "PRIVATE", code: "PRIVATE", details: "PRIVATE" },
      report: { ...old.report, failure: "PRIVATE", raw: "PRIVATE" },
    };
    writeFileSync(path, JSON.stringify(forged));
    assert.doesNotMatch(JSON.stringify(f.status()), /PRIVATE/);
    assert.deepEqual(f.progress(), forged);
    forged.report = { passed: false, result: "PRIVATE password", tests: "a".repeat(40) };
    writeFileSync(path, JSON.stringify(forged));
    assert.deepEqual(f.status().report, { passed: false });
    writeFileSync(path, "PRIVATE corrupt");
    assert.throws(() => f.status(), (error) => {
      assert.doesNotMatch(error.stderr, /PRIVATE/);
      return true;
    });
  });
}

test("planned Worker events coalesce while busy and drop already verified deliveries", async (t) => {
  const f = workerProject(t);
  f.update({ headless: true, missing: true });
  fakeAgent(f, "dst");
  f.terminal("enable", "--auto-review");
  await f.start();
  const call = (...args) => JSON.parse(f.run(cli, "worker", ...args));
  call("plan", "sprint", "--steps", "draft-docs,audit,deploy:draft-docs+audit", "--minutes", "20", "--parallel", "2");
  const dispatch = (id) => call("dispatch", id, ...f.args, "--plan", "sprint", "--agent", "dst", "--headless", "--read-only");
  for (const id of ["draft-docs", "audit"]) {
    if (id === "audit") f.update({ pane: "block:" + randomUUID(), window: "window:" + randomUUID(), workerId: id });
    dispatch(id);
    await until(() => call("status", id).delivery === "queued");
  }
  assert.throws(() => dispatch("deploy"), /not ready/);
  f.cmd("verify", "--checks", "Compared title");
  assert.equal(f.lines("queue").length, 1);
  const message = f.lines("queue")[0].at(-1);
  const batch = message.match(/worker collect ([a-f0-9-]{36})/)[1];
  assert.doesNotMatch(message, /draft-docs|audit|touch injected|Read guide/);
  assert.throws(() => call("ack", batch), /Collect/);
  const events = call("collect", batch);
  assert.equal(events.length, 1);
  const { attempt } = call("status", "audit");
  assert.deepEqual(events, [{ plan: "sprint", id: "audit", attempt, state: "pending-review", request: attempt }]);
  assert.deepEqual(call("collect", batch), []);
  assert.deepEqual(call("ack", batch), { received: true });
  assert.equal(call("pending", "sprint").steps[2].ready, false);
  assert.equal(call("review", "audit", "--request", attempt).state, "pending-review");
  call("verify", "audit", "--checks", "Read guide");
  assert.equal(call("pending", "sprint").steps[2].ready, true);
});

async function plannedFixture(t, { automatic = false, short = false, queued = true, steps = "draft-docs,audit,extra" } = {}) {
  const f = workerProject(t);
  f.update({ headless: true, missing: true, queueFail: !queued });
  fakeAgent(f, "dst");
  if (automatic || short) f.terminal("enable", ...(automatic ? ["--auto-review"] : []), ...(short ? ["--short-handoff"] : []));
  const stop = await f.start();
  const call = (...args) => JSON.parse(f.run(cli, "worker", ...args));
  call("plan", "sprint", "--steps", steps, "--minutes", "15", "--parallel", "2");
  const dispatch = (id) => {
    f.update({ workerId: id, window: "window:" + randomUUID(), pane: "block:" + randomUUID() });
    return call("dispatch", id, ...f.args, "--plan", "sprint", "--agent", "dst", "--headless", "--read-only");
  };
  const wake = (n = 0) => f.lines("queue")[n].at(-1).match(/worker collect ([a-f0-9-]{36})/)[1];
  return { ...f, call, dispatch, stop, wake };
}

test("a terminal resource hold freezes ordinary dependencies without a manual keep", async t => {
  const f = await plannedFixture(t, { steps: "draft-docs,audit:draft-docs" });
  const { attempt } = f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  f.call("verify", "draft-docs", "--checks", "Reviewed");
  const ready = () => f.call("pending", "sprint").steps[1].ready;
  assert.equal(ready(), true);
  const file = join(f.inbox, "draft-docs.resource");
  writeFileSync(file, JSON.stringify({ attempt, automatic: true, state: "retained",
    reason: "turn-or-evidence-changed" }), { mode: 0o600 });
  assert.equal(ready(), false);
  assert.throws(() => f.dispatch("audit"));
  assert.equal(existsSync(join(f.inbox, "draft-docs.intent")), false);
});

test("planned Worker notification-only batches survive restart, overlapping claims and a late delivery", async (t) => {
  const f = await plannedFixture(t);
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  const batch = f.wake();
  await f.stop();
  await f.start();
  const claim = async () => {
    const child = spawn(process.execPath, [cli, "worker", "collect", batch], f.options);
    let output = "";
    child.stdout.on("data", data => { output += data; });
    assert.equal((await once(child, "close"))[0], 0);
    return JSON.parse(output);
  };
  const events = (await Promise.all([claim(), claim()])).flat();
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "draft-docs");
  assert.equal(events[0].request, undefined);
  assert.throws(() => f.cmd("review", "--request", events[0].attempt), /active Worker review/);
  f.dispatch("audit");
  await until(() => f.lines("queue").length === 2);
  assert.throws(() => f.dispatch("extra"), /not ready/);
  f.call("ack", batch);
  f.call("ack", batch);
  assert.deepEqual(f.call("collect", batch), []);
  assert.equal(f.call("pending", "sprint").batches.length, 1);
  assert.equal(f.call("collect", f.wake(1))[0].id, "audit");
  assert.equal(f.lines("launches").length, 2);
});

test("planned Worker rejects wrong binding, reused IDs and expired dispatch before opening a tab", async (t) => {
  const f = await plannedFixture(t);
  const bad = ["plan", "bad", "--steps", "a", "--parallel", "1", "--minutes", "1"];
  assert.throws(() => f.call(...bad, "--steps", "b"), /Duplicate/);
  assert.throws(() => f.call(...bad, "--thread", f.env.CODEX_THREAD_ID));
  assert.throws(() => f.call("pending", "unknown"), /Unknown/);
  const thread = f.env.CODEX_THREAD_ID;
  f.env.CODEX_THREAD_ID = randomUUID();
  assert.throws(() => f.call("pending", "sprint"), /Wrong coordinator/);
  f.env.CODEX_THREAD_ID = thread;
  f.dispatch("draft-docs");
  assert.throws(() => f.call("dispatch", "draft-docs", ...f.args, "--agent", "dst", "--headless", "--read-only"), /different parameters/);
  f.db("UPDATE plans SET created=created-1000000");
  assert.equal(f.call("pending", "sprint").active, false);
  assert.throws(() => f.dispatch("audit"), /not ready/);
  assert.equal(f.lines("launches").length, 1);
});

test("cancel, takeover and revocation invalidate queued Worker items without triggering review", async (t) => {
  const f = await plannedFixture(t, { automatic: true });
  f.dispatch("draft-docs");
  f.dispatch("audit");
  await until(() => f.call("status", "audit").delivery === "queued");
  f.terminal("keep", "draft-docs");
  f.call("cancel", "audit");
  assert.deepEqual(f.call("collect", f.wake()), []);
  assert.equal(f.call("pending", "sprint").batches.length, 0);
  f.call("plan", "later", "--steps", "another", "--minutes", "5", "--parallel", "1");
  f.update({ workerId: "another", window: "window:" + randomUUID(), pane: "block:" + randomUUID() });
  f.call("dispatch", "another", ...f.args, "--agent", "dst", "--read-only", "--headless", "--plan", "later");
  await until(() => f.lines("queue").length === 2);
  f.terminal("disable");
  f.terminal("enable", "--auto-review");
  assert.deepEqual(f.call("collect", f.wake(1)), []);
  assert.equal(f.call("pending", "later").active, false);
  assert.equal(f.lines("closes").length, 0);
});

test("unconfirmed Worker batch never resends and reminds locally once after restart", async (t) => {
  const f = await plannedFixture(t, { queued: false });
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "unconfirmed");
  assert.equal(f.lines("notifications").length, 1);
  await f.stop();
  f.db("UPDATE batches SET since=since-301000");
  const stop = await f.start();
  await until(() => f.lines("notifications").length === 2);
  await stop();
  await f.start();
  f.dispatch("audit");
  await until(() => f.call("status", "audit").delivery === "unconfirmed");
  assert.equal(f.lines("notifications").length, 2);
  assert.equal(f.lines("queue").length, 1);
  assert.equal(f.call("collect", f.wake()).length, 2);
});

test("Worker plan rejects unsafe SQLite sidecars and an old listener", async (t) => {
  const f = await plannedFixture(t);
  const sidecar = join(f.inbox, "worker-plans.sqlite-journal");
  symlinkSync(join(f.home, "config.json"), sidecar);
  assert.throws(() => f.call("pending", "sprint"), /private Worker/);
  rmSync(sidecar);
  const marker = join(f.inbox, "worker-listener");
  const { plans, ...old } = JSON.parse(readFileSync(marker));
  assert.equal(plans, 1);
  writeFileSync(marker, JSON.stringify(old));
  assert.throws(() => f.dispatch("draft-docs"), /plan support/);
  assert.equal(f.lines("launches").length, 0);
});

test("planned IDs cannot be reserved by another plan or dispatched outside that plan", async (t) => {
  const f = await plannedFixture(t);
  assert.throws(() => f.call("plan", "second", "--steps", "audit", "--minutes", "5", "--parallel", "1"), /reserved/);
  assert.throws(() => f.call("dispatch", "draft-docs", ...f.args, "--agent", "dst", "--headless", "--read-only"), /reserved/);
  assert.equal(f.lines("launches").length, 0);
});

test("planned batch isolates a replaced attempt and rechecks live receipts before returning a request", async (t) => {
  const f = await plannedFixture(t, { automatic: true });
  f.dispatch("draft-docs");
  f.dispatch("audit");
  await until(() => f.call("status", "audit").delivery === "queued");
  await f.stop();
  const file = join(f.inbox, "draft-docs.worker");
  const old = JSON.parse(readFileSync(file));
  writeFileSync(file, JSON.stringify({ ...old, attempt: randomUUID() }));
  const [event] = f.call("collect", f.wake());
  assert.equal(event.id, "audit");
  assert.equal(event.request, event.attempt);
  assert.equal(f.call("review", "audit", "--request", event.request).state, "pending-review");
  assert.throws(() => f.call("verify", "audit", "--checks", "Checked guide"), /mismatch/);
  assert.throws(() => f.call("pending", "sprint"), /mismatch/);
  writeFileSync(file, JSON.stringify(old));
  assert.equal(f.lines("queue").length, 1);
});

test("planned batch provides only status if a completed dependency was retained", async (t) => {
  const f = await plannedFixture(t, { automatic: true, steps: "draft-docs,audit:draft-docs" });
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  f.cmd("verify", "--checks", "Compared title");
  f.dispatch("audit");
  await until(() => f.call("status", "audit").delivery === "queued");
  f.terminal("keep", "draft-docs");
  const [event] = f.call("collect", f.wake());
  assert.equal(event.id, "audit");
  assert.equal(event.request, undefined);
  assert.throws(() => f.call("review", "audit", "--request", event.attempt), /dependencies/);
});

test("expired Worker plan stops new reviews, verification and dispatch, preserving status and cancellation", async (t) => {
  const f = await plannedFixture(t, { automatic: true });
  const { attempt } = f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  f.db("UPDATE plans SET created=created-1000000");
  assert.deepEqual(f.call("collect", f.wake()), []);
  assert.throws(() => f.cmd("review", "--request", attempt), /Inactive/);
  assert.throws(() => f.cmd("verify", "--checks", "Read docs"), /Inactive/);
  assert.equal(f.status().state, "pending-review");
  assert.equal(f.cmd("cancel").state, "cancelled");
});

test("planned Worker stops at the final window boundary if cancelled", async (t) => {
  const f = await plannedFixture(t);
  f.update({ cancelAtWindow: true });
  assert.throws(() => f.dispatch("draft-docs"), /blocked at window/);
  assert.equal(f.lines("launches").length, 0);
  assert.equal(f.status().state, "cancelled");
});

test("planned batch recovers an interrupted final event without repeating an uncertain wake", async (t) => {
  const f = await plannedFixture(t);
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  await f.stop();
  const base = join(f.inbox, "draft-docs.");
  const task = JSON.parse(readFileSync(base + "worker"));
  const p = f.progress();
  // Simulate interruption after saving the terminal receipt but before SQL reservation.
  writeFileSync(base + "worker", JSON.stringify({ ...task, interactive: true }));
  f.call("collect", f.wake());
  writeFileSync(base + "progress", JSON.stringify({ ...p, state: "blocked", stage: "receipt",
    failure: { stage: "receipt", code: "turn-changed" }, delivery: "sending", event: randomUUID() }));
  const stop = await f.start();
  await until(() => f.lines("queue").length === 2);
  await stop();
  writeFileSync(base + "progress", JSON.stringify({ ...f.progress(), delivery: "sending" }));
  f.db("UPDATE batches SET delivery='sending' WHERE claimed IS NULL");
  await f.start();
  await until(() => f.progress().delivery === "unconfirmed");
  assert.equal(f.lines("queue").length, 2);
  assert.deepEqual(f.call("collect", f.wake(1)), [
    { plan: "sprint", id: task.id, attempt: task.attempt, state: "blocked" },
  ]);
});

test("planned Worker batch excludes a receipt changed between observation and collection", async (t) => {
  const f = await plannedFixture(t, { automatic: true });
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  const file = join(f.inbox, "draft-docs.runner");
  const original = JSON.parse(readFileSync(file));
  writeFileSync(file, JSON.stringify({ ...original, pid: 0 }));
  assert.deepEqual(f.call("collect", f.wake()), []);
  assert.equal(f.status().state, "pending-review");
  assert.equal(f.lines("queue").length, 1);
});

test("planned batch rechecks earlier decisions after reading the last receipt", async (t) => {
  const f = await plannedFixture(t, { automatic: true });
  f.dispatch("draft-docs");
  f.dispatch("audit");
  await until(() => f.call("status", "audit").delivery === "queued");
  f.update({ cancelDuringCollect: true });
  const events = f.call("collect", f.wake());
  assert.equal(f.status().state, "cancelled");
  assert.deepEqual(events.map(event => event.id), ["audit"]);
});

test("a rejected first plan leaves ordinary local dispatch usable", async (t) => {
  const f = workerProject(t);
  f.update({ headless: true, missing: true });
  fakeAgent(f, "dst");
  await f.start();
  assert.throws(() => f.run(cli, "worker", "plan", "bad", "--steps", "a:b,b",
    "--minutes", "5", "--parallel", "1"), /earlier Worker plan/);
  const task = f.dispatch("--agent", "dst", "--headless", "--read-only");
  await until(() => f.progress().delivery === "queued");
  assert.equal(task.plan, undefined);
  assert.match(f.lines("queue")[0].at(-1), /worker status draft-docs/);
});

async function auditFixture(t, audit = "draft-docs+audit+revise+again", extra = false, retirement = false, short = false) {
  const f = workerProject(t);
  f.terminal("enable", "--auto-review", ...(short ? ["--short-handoff"] : []), ...(retirement ? ["--auto-cleanup", "--auto-retire", "--delay", "1"] : []));
  const stop = await f.start();
  const call = (...args) => JSON.parse(f.run(cli, "worker", ...args));
  call("plan", "sprint", "--steps", "draft-docs,finish:draft-docs" + (extra ? ",publish:finish" : ""),
    "--minutes", "15", "--parallel", extra ? "2" : "1", "--audit", audit);
  const pending = () => call("pending", "sprint");
  const step = id => pending().steps.find(s => s.id === id);
  const inspections = new Map();
  const dispatch = async (id, ...flags) => {
    f.update({ workerId: id, thread: randomUUID(), turn: randomUUID(), status: "working",
      pane: "block:" + randomUUID(), window: "window:" + randomUUID() });
    const child = spawn(process.execPath, [cli, "worker", "dispatch", id, ...f.args, "--plan", id === "plain" ? "normal" : "sprint", ...flags], f.options);
    const exit = once(child, "close");
    let out = "", err = "";
    child.stdout.on("data", data => out += data);
    child.stderr.on("data", data => err += data);
    const file = join(f.inbox, id + ".worker");
    await until(() => child.exitCode !== null || (existsSync(file) && JSON.parse(readFileSync(file)).pane));
    if (child.exitCode === null) f.record();
    assert.equal((await exit)[0], 0, err + out);
    const status = JSON.parse(out);
    assert.equal(status.state, "running");
    if (status.auditSource) {
      inspections.set(id, execFileSync(process.execPath, [cli, "worker", "inspect", id, "--repo", f.cwd], {
        ...f.options, cwd: status.workspace.path, env: { ...f.env, CODEX_THREAD_ID: f.config.thread },
      }).toString());
    }
    return status;
  };
  const done = async (id, fields = {}, fault) => {
    let inspect = inspections.get(id);
    if (fault === "skip") inspect = undefined;
    if (fault === "cut") inspect = inspect.slice(0, inspect.indexOf('"files"')) + "...";
    if (fault === "pin") inspect = JSON.stringify(JSON.parse(readFileSync(join(f.inbox, id + ".worker"))).pin);
    if (fault === "tests") inspect = JSON.stringify({ ...JSON.parse(inspect), tests: undefined });
    f.record({ done: true, inspect, skipTest: fault === "test", answer: JSON.stringify({ result: "Read guide", tests: "Checked title", passed: true, ...fields }) });
    await until(() => call("status", id).delivery === "queued");
  };
  const source = async () => {
    const { workspace } = await dispatch("draft-docs");
    writeFileSync(join(workspace.path, "guide.md"), "Guide draft\n");
    await done("draft-docs");
    return workspace.path;
  };
  const commit = (path) => {
    f.git("-C", path, "add", "guide.md");
    f.git("-C", path, "commit", "-qm", "guide");
    return f.git("-C", path, "rev-parse", "HEAD").trim();
  };
  const verify = (id, sha) => call("verify", id, "--checks", "Checked title", ...(sha ? ["--commit", sha] : []));
  return { ...f, call, pending, dispatch, done, source, step, commit, verify, stop };
}

for (const change of [false, true])
test("Retirement of expired local work requires receipt of the batch and a stable worktree " + change, async t => {
  const f = await auditFixture(t, undefined, false, true);
  const path = await f.source();
  const batch = f.pending().batches[0].id;
  f.call("next", batch);
  const preview = () => f.terminal("resources", "--session", f.config.sid, "--retire")[0].retirement;
  await delay(1200);
  assert.equal(preview().state, "retained");
  if (change) writeFileSync(join(path, "guide.md"), "Unrelated edit\n");
  f.db("UPDATE plans SET created=created-950000");
  assert.equal(preview().state, "retained");
  assert.equal(f.lines("closes").length, 0);
  f.call("ack", batch);
  if (change) {
    assert.equal(preview().state, "retained");
    assert.equal(f.terminal("sweep", "draft-docs", "--retire")[0].resource.state, "retained");
    assert.equal(f.lines("closes").length, 0);
  } else {
    await until(() => f.status().resource.state === "cleaned");
    assert.equal(f.lines("closes").length, 1);
    assert.equal(f.status().state, "pending-review");
    assert.equal(f.step("finish").ready, false);
  }
  assert.equal(readFileSync(join(path, "guide.md"), "utf8"), change ? "Unrelated edit\n" : "Guide draft\n");
});

test("Retirement records a cancelled plan's late finish without delivering a result", async t => {
  const f = await auditFixture(t, undefined, false, true);
  await f.dispatch("draft-docs");
  f.cmd("cancel");
  const before = f.progress();
  assert.equal(before.state, "running");
  assert.equal(f.lines("closes").length, 0);
  f.record({ done: true });
  await until(() => f.status().resource.state === "cleaned");
  assert.equal(f.lines("closes").length, 1);
  assert.deepEqual(f.progress(), before);
  assert.equal(f.status().state, "cancelled");
  assert.equal(f.lines("queue").length, 0);
  assert.equal(f.step("finish").ready, false);
});

test("Retirement of a cancelled plan still checks acknowledgment and the reservation", async t => {
  const f = await auditFixture(t);
  await f.source();
  const batch = f.pending().batches[0].id;
  f.call("next", batch);
  f.cmd("cancel");
  f.terminal("enable", "--auto-cleanup", "--delay", "1");
  await delay(1200);
  const preview = () => f.terminal("resources", "--session", f.config.sid, "--retire")[0].retirement;
  assert.equal(preview().state, "retained");
  f.call("ack", batch);
  assert.equal(preview().state, "ready");
  f.db("UPDATE members SET invalid=1");
  assert.equal(preview().state, "retained");
  assert.equal(f.lines("closes").length, 0);
});

test("Retirement preview of a verified commit never invokes a Git clean filter", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  const original = { ...f.config };
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { verdict: "pass", candidate });
  f.verify("audit");
  f.update(original);
  f.verify("draft-docs", f.commit(path));
  f.terminal("enable", "--auto-cleanup", "--delay", "1");
  const attrs = f.git("rev-parse", "--absolute-git-dir").trim();
  writeFileSync(join(attrs, "info", "attributes"), "guide.md filter=check\n");
  f.git("config", "filter.check.clean", 'touch "$HOME/filter-triggered" && cat');
  await delay(1300);
  writeFileSync(join(path, "guide.md"), "Guide draft\n");
  const result = f.terminal("resources", "--session", f.config.sid, "--retire");
  assert.equal(existsSync(join(f.env.HOME, "filter-triggered")), false);
  assert.equal(result.find(r => r.id === "draft-docs").retirement.state, "ready");
  assert.equal(f.lines("closes").length, 0);
});

test("Retirement of a rejected original does not accept it or revoke the repair", async t => {
  const f = await auditFixture(t, undefined, false, true);
  const path = await f.source();
  const original = { ...f.config };
  const batch = f.pending().batches[0].id;
  f.call("next", batch);
  f.call("ack", batch);
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { verdict: "changes", candidate });
  // The fixture models only one visible tab. Show the original before verification.
  f.update(original);
  f.verify("audit");
  await until(() => f.status().resource.state === "cleaned");
  assert.equal(f.lines("closes").length, 1);
  assert.equal(f.status().state, "pending-review");
  assert.equal(f.step("revise").ready, true);
  assert.equal(f.step("finish").ready, false);
  assert.equal(readFileSync(join(path, "guide.md"), "utf8"), "Guide draft\n");
});

test("audited development gates the downstream slot on independent evidence and the reviewed commit", async t => {
  const f = await auditFixture(t);
  assert.throws(() => f.call("dispatch", "audit", ...f.args, "--read-only", "--plan", "sprint"), /not ready/);
  assert.throws(() => f.call("dispatch", "draft-docs", ...f.args, "--read-only", "--plan", "sprint"), /development/);
  const path = await f.source();
  assert.equal(f.step("audit").ready, true);
  assert.equal(f.step("finish").ready, false);
  assert.throws(() => f.call("dispatch", "audit", ...f.args, "--plan", "sprint"), /read-only/);
  const reviewer = await f.dispatch("audit", "--read-only");
  const view = f.call("inspect", "audit");
  assert.equal(view.files[0].after, "Guide draft\n");
  assert.equal(view.files[0].before, null);
  assert.doesNotMatch(f.lines("launches").at(-1).at(-1), /Guide draft/);
  await f.done("audit", { verdict: "pass", candidate: view.candidate });
  const batch = f.pending().batches[0].id;
  assert.equal(f.lines("queue").length, 1);
  assert.match(f.lines("queue")[0].at(-1), /worker next /);
  assert.doesNotMatch(f.lines("queue")[0].at(-1), /Guide draft|draft-docs|touch injected/);
  assert.throws(() => f.call("collect", batch));
  const items = f.call("next", batch);
  assert.deepEqual(items.map(item => item.id), ["audit"]);
  assert.ok(items.every(item => !item.request));
  assert.deepEqual(f.call("next", batch), []);
  f.call("ack", batch);
  assert.equal(f.call("review", "audit").report.verdict, "pass");
  assert.throws(() => f.call("review", "audit", "--request", reviewer.attempt));
  f.verify("audit");
  assert.equal(f.step("finish").ready, false);
  assert.equal(f.step("revise").ready, false);
  assert.equal(f.verify("draft-docs", f.commit(path)).state, "completed");
  assert.equal(f.step("finish").ready, true);
});

test("audited changes require a fresh repair and recheck before releasing the logical step", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  const view = f.call("inspect", "audit");
  await f.done("audit", { candidate: view.candidate, verdict: "changes", result: "Fix heading" });
  assert.equal(f.step("revise").ready, false);
  f.verify("audit");
  assert.equal(f.step("revise").ready, true);
  assert.equal(f.step("finish").ready, false);
  assert.throws(() => f.verify("draft-docs"), /Inactive/);
  const fix = await f.dispatch("revise");
  const requested = f.call("inspect", "revise");
  assert.equal(requested.feedback, "Fix heading");
  assert.equal(requested.candidate, view.candidate);
  assert.notEqual(path, fix.workspace.path);
  writeFileSync(join(fix.workspace.path, "guide.md"), "Fixed\n");
  await f.done("revise");
  assert.equal(f.step("again").ready, true);
  await f.dispatch("again", "--read-only");
  const changed = f.call("inspect", "again");
  assert.notEqual(changed.candidate, view.candidate);
  await f.done("again", { candidate: changed.candidate, verdict: "pass" });
  f.verify("again");
  assert.equal(f.step("finish").ready, false);
  const commit = f.commit(fix.workspace.path);
  f.verify("revise", commit);
  assert.equal(f.step("finish").ready, true);
  assert.equal(f.step("draft-docs").state, "completed");
  assert.equal(f.call("status", "draft-docs").state, "pending-review");
  assert.throws(() => f.verify("draft-docs", commit));
  assert.equal(f.lines("launches").length, 4);
});

test("audited plan refuses a changed candidate before or after the review", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  const view = f.call("inspect", "audit");
  const file = join(path, "private.md");
  writeFileSync(file, "PRIVATE");
  assert.throws(() => f.call("inspect", "audit"), /audit evidence/);
  await f.done("audit", { verdict: "pass", candidate: view.candidate });
  assert.throws(() => f.verify("audit"));
  rmSync(file);
  f.verify("audit");
  writeFileSync(join(path, "guide.md"), "Someone edited this");
  assert.throws(() => f.verify("draft-docs", f.commit(path)), /audit evidence/);
  assert.equal(f.step("finish").ready, false);
});

test("audited reviewers must return a matching structured verdict and a checked command", async t => {
  const f = await auditFixture(t);
  await f.source();
  await f.dispatch("audit", "--read-only");
  await f.done("audit", { verdict: "pass", candidate: "0".repeat(64) });
  assert.equal(f.call("status", "audit").state, "blocked");
  assert.throws(() => f.verify("audit"));
  assert.equal(f.step("revise").ready, false);
  assert.equal(f.step("finish").ready, false);
});

test("audited plan checks caller, takeover, policy and deadline at inspection and verification", async t => {
  const f = await auditFixture(t);
  await f.source();
  await f.dispatch("audit", "--read-only");
  const owner = f.env.CODEX_THREAD_ID;
  f.env.CODEX_THREAD_ID = randomUUID();
  assert.throws(() => f.call("inspect", "audit"));
  f.env.CODEX_THREAD_ID = f.config.thread;
  const view = f.call("inspect", "audit");
  f.env.CODEX_THREAD_ID = owner;
  await f.done("audit", { verdict: "pass", candidate: view.candidate });
  f.terminal("keep", "draft-docs");
  assert.throws(() => f.verify("audit"));
  assert.throws(() => f.call("inspect", "audit"));
  assert.equal(f.step("finish").ready, false);
});

test("audited and ordinary batches are isolated even when the ordinary receiver is delayed", async t => {
  const f = await auditFixture(t, "draft-docs+audit");
  f.call("plan", "normal", "--steps", "plain", "--parallel", "1", "--minutes", "5");
  await f.dispatch("plain", "--read-only");
  await f.done("plain");
  await f.source();
  assert.equal(f.lines("queue").length, 2);
  const batches = f.pending().batches;
  const normal = batches.find(b => b.action === "collect").id;
  const next = batches.find(b => b.action === "next").id;
  assert.throws(() => f.call("next", normal));
  assert.throws(() => f.call("collect", next));
  const [event] = f.call("collect", normal);
  assert.equal(event.id, "plain");
  assert.equal(event.request, event.attempt);
  f.call("ack", normal);
  assert.equal(f.pending().batches.length, 1);
  const [item] = f.call("next", next);
  assert.equal(item.id, "draft-docs");
  assert.equal(item.request, undefined);
  assert.equal(f.step("audit").ready, true);
});

test("audited decisions resume once after restart and skip work already picked up", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "pass" });
  const [batch] = f.pending().batches;
  f.call("next", batch.id);
  f.call("ack", batch.id);
  await f.stop();
  f.verify("audit");
  const stop = await f.start();
  await until(() => f.lines("queue").length === 2);
  await stop();
  await f.start();
  const [follow] = f.pending().batches;
  const results = f.call("next", follow.id);
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].ready, ["draft-docs"]);
  f.call("ack", follow.id);
  assert.equal(f.lines("queue").length, 2);
  f.verify("draft-docs", f.commit(path));
  await until(() => f.lines("queue").length === 3);
  const [released] = f.pending().batches;
  assert.deepEqual(f.call("next", released.id)[0].ready, ["finish"]);
  assert.equal(f.lines("launches").length, 2);
});

test("audited plan policy changes block reads and writes before starting another task", async t => {
  const f = await auditFixture(t);
  await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "changes" });
  f.terminal("disable");
  f.terminal("enable", "--auto-review");
  assert.throws(() => f.call("inspect", "audit"));
  assert.throws(() => f.verify("audit"));
  assert.equal(f.pending().active, false);
  assert.deepEqual(f.call("next", f.pending().batches[0].id), []);
  assert.equal(f.lines("launches").length, 2);
});

test("audited reads require an actual inspect command and the original author turn", async t => {
  const f = await auditFixture(t);
  await f.source();
  const first = f.config.thread;
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "pass" }, "skip");
  assert.equal(f.call("status", "audit").state, "blocked");
  assert.throws(() => f.verify("audit"));
  changeTurn(f, first);
  assert.throws(() => f.call("inspect", "audit"));
  assert.deepEqual(f.call("next", f.pending().batches[0].id), []);
  assert.equal(f.step("finish").ready, false);
});

function changeTurn(f, thread) {
  const file = readdirSync(f.env.CODEX_HOME, { recursive: true }).find(p => p.endsWith(thread + ".jsonl"));
  writeFileSync(join(f.env.CODEX_HOME, file), '{"type":"turn_context","payload":{}}\n', { flag: "a" });
}

test("audited dependencies freeze when a delivered reviewer has started a new turn", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "pass" });
  f.verify("audit");
  f.verify("draft-docs", f.commit(path));
  assert.equal(f.step("finish").ready, true);
  changeTurn(f, f.config.thread);
  assert.equal(f.step("finish").ready, false);
  assert.throws(() => f.call("dispatch", "finish", ...f.args, "--plan", "sprint"), /not ready/);
});

test("audited rechecks require both original and repaired candidates", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "changes" });
  f.verify("audit");
  const repair = await f.dispatch("revise");
  writeFileSync(join(repair.workspace.path, "guide.md"), "Fixed\n");
  await f.done("revise");
  const late = join(path, "late");
  writeFileSync(late, "late");
  assert.throws(() => f.call("dispatch", "again", ...f.args, "--read-only", "--plan", "sprint"));
  rmSync(late);
  await f.dispatch("again", "--read-only");
  const view = f.call("inspect", "again");
  await f.done("again", { candidate: view.candidate, verdict: "pass" });
  writeFileSync(late, "late");
  assert.throws(() => f.call("inspect", "again"));
  assert.throws(() => f.verify("again"));
  assert.equal(f.step("finish").ready, false);
});

test("audited expiration blocks inspection, verdict and continuation", async t => {
  const f = await auditFixture(t);
  await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "changes" });
  f.db("UPDATE plans SET created=1");
  assert.throws(() => f.call("inspect", "audit"));
  assert.throws(() => f.verify("audit"));
  assert.equal(f.pending().active, false);
  assert.deepEqual(f.call("next", f.pending().batches[0].id), []);
});

test("audited pass wake remains valid across an authorized commit before author verification", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "pass" });
  const [batch] = f.pending().batches;
  f.call("next", batch.id);
  f.call("ack", batch.id);
  f.verify("audit");
  await until(() => f.lines("queue").length === 2);
  const sha = f.commit(path);
  const [follow] = f.pending().batches;
  assert.deepEqual(f.call("next", follow.id).map(e => e.ready), [["draft-docs"]]);
  assert.equal(f.verify("draft-docs", sha).state, "completed");
  assert.equal(f.step("finish").ready, true);
});

test("audited viewer loses access on a new turn even while the listener still sees running", async t => {
  const f = await auditFixture(t);
  await f.source();
  await f.dispatch("audit", "--read-only");
  f.env.CODEX_THREAD_ID = f.config.thread;
  assert.ok(f.call("inspect", "audit").candidate);
  await f.stop();
  const file = join(f.inbox, "audit.progress");
  const progress = readFileSync(file);
  const missing = JSON.parse(progress);
  delete missing.accepted.turn;
  writeFileSync(file, JSON.stringify(missing));
  assert.throws(() => f.call("inspect", "audit"));
  writeFileSync(file, progress);
  changeTurn(f, f.config.thread);
  assert.throws(() => f.call("inspect", "audit"));
});

for (const fault of ["cut", "pin", "tests"]) {
  test("audited inspector must return the complete candidate packet " + fault, async t => {
    const f = await auditFixture(t);
    await f.source();
    await f.dispatch("audit", "--read-only");
    const { candidate } = f.call("inspect", "audit");
    await f.done("audit", { candidate, verdict: "pass" }, fault);
    assert.equal(f.call("status", "audit").state, "blocked");
    assert.throws(() => f.verify("audit"));
  });
}

test("audited repair cannot count the inspection itself as the final validation", async t => {
  const f = await auditFixture(t);
  await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "changes" });
  f.verify("audit");
  await f.dispatch("revise");
  await f.done("revise", {}, "test");
  assert.equal(f.call("status", "revise").state, "blocked");
  assert.equal(f.step("again").ready, false);
});

test("audited dependencies propagate invalidation through completed intermediate steps", async t => {
  const f = await auditFixture(t, "draft-docs+audit", true);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  const reviewer = f.config.thread;
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "pass" });
  f.verify("audit");
  f.verify("draft-docs", f.commit(path));
  await f.dispatch("finish", "--read-only");
  await f.done("finish");
  f.verify("finish");
  assert.equal(f.step("publish").ready, true);
  changeTurn(f, reviewer);
  assert.equal(f.step("publish").ready, false);
  assert.throws(() => f.call("dispatch", "publish", ...f.args, "--plan", "sprint"), /not ready/);
  assert.deepEqual(f.call("next", f.pending().batches[0].id), []);
});

test("audited plans stop if an older listener takes over while creating the worktree", async t => {
  const f = await auditFixture(t);
  f.update({ dropAudits: true });
  assert.throws(() => f.call("dispatch", "draft-docs", ...f.args, "--plan", "sprint"));
  assert.equal(f.lines("adds").length, 1);
  assert.equal(f.lines("launches").length, 0);
});

for (const next of [false, true]) {
  test("a claimed " + (next ? "continuation" : "ordinary batch") +
    " tracks only verified progress across the 310/444 second timeline", async t => {
    const f = next ? await auditFixture(t) : await plannedFixture(t);
    if (next) {
      await f.source();
      await f.dispatch("audit", "--read-only");
      await f.done("audit", { candidate: f.call("inspect", "audit").candidate, verdict: "pass" });
    } else {
      f.dispatch("draft-docs");
      await until(() => f.progress().delivery === "queued");
    }
    await f.stop();
    const current = () => f.call("pending", "sprint");
    const batch = current().batches[0].id;
    const deadline = current().deadline;
    assert.ok(f.call(next ? "next" : "collect", batch).length);
    const start = current().batches[0].claimed;
    const module = pathToFileURL(resolve(import.meta.dirname, "../src/worker-inbox.mjs")).href;
    const check = seconds => f.evaluate(`
      import { remindBatches } from "${module}";
      Date.now = () => ${start + seconds * 1000};
      remindBatches(process.env.CODEX_THREAD_ID);`);
    const task = next ? "audit" : "draft-docs";
    const worker = pathToFileURL(resolve(import.meta.dirname, "../src/workers.mjs")).href;
    f.evaluate(`import { workerCommand } from "${worker}";
      Date.now = () => ${start + 200000};
      await workerCommand("verify", "${task}", { checks: "Independent review" });`);
    check(310);
    check(444);
    assert.equal(current().batches[0].reminded, null);
    assert.equal(current().deadline, deadline);
    f.call("ack", batch);
    check(800);
    assert.deepEqual(current().batches, []);
    assert.equal(f.lines("notifications").length, 0);
  });
}

test("a stalled claim reminds only once after restart and ACK only records receipt", async t => {
  const f = await plannedFixture(t);
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  await f.stop();
  const batch = f.wake();
  f.call("collect", batch);
  f.db("UPDATE batches SET claimed=claimed-310000");
  const m = pathToFileURL(resolve(import.meta.dirname, "../src/worker-inbox.mjs")).href;
  const check = () => f.evaluate(`import { remindBatches } from "${m}";
    remindBatches(process.env.CODEX_THREAD_ID);`);
  check();
  check();
  assert.equal(f.lines("notifications").length, 1);
  f.call("ack", batch);
  check();
  assert.equal(f.lines("notifications").length, 1);
  assert.equal(f.call("status", "draft-docs").state, "pending-review");
  assert.equal(f.lines("queue").length, 1);
});

test("a continuation after audit tracks verified progress on its ready author", async t => {
  const f = await auditFixture(t);
  const path = await f.source();
  await f.dispatch("audit", "--read-only");
  await f.done("audit", { candidate: f.call("inspect", "audit").candidate, verdict: "pass" });
  const first = f.pending().batches[0].id;
  f.call("next", first);
  f.call("ack", first);
  f.verify("audit");
  await until(() => f.pending().batches.length === 1);
  await f.stop();
  const id = f.pending().batches[0].id;
  assert.deepEqual(f.call("next", id)[0].ready, ["draft-docs"]);
  const claimed = f.pending().batches[0].claimed;
  const src = new URL("../src/", import.meta.url);
  const commit = f.commit(path);
  f.evaluate(`import { workerCommand } from "${src}workers.mjs";
    import { remindBatches } from "${src}worker-inbox.mjs";
    Date.now = () => ${claimed + 200000};
    await workerCommand("verify", "draft-docs", { checks: "Independent review", commit: "${commit}" });
    Date.now = () => ${claimed + 310000};
    remindBatches(process.env.CODEX_THREAD_ID);`);
  assert.equal(f.pending().batches[0].reminded, null);
});

function shortRef(f, channel, index = 0) {
  const line = f.lines("queue")[index].at(-1);
  const kind = { single: "单项", collect: "普通批次", next: "续接" }[channel];
  const match = line.match(new RegExp("^\\[" + kind + " ([A-Z2-9]{8})" +
    (channel === "single" ? "" : " 首项快照") + "\\] "));
  assert.ok(match, line);
  assert.doesNotMatch(line, /[\/\\]|--|worker |draft-docs|plain|Guide|injected|[a-f0-9-]{30}/i);
  assert.equal(line.split("｜").length, 4);
  return match[1];
}

test("short single callback exposes no command and grants no action without an original request", async t => {
  const f = await finishedWorker(t, "--short-handoff");
  const ref = shortRef(f, "single");
  const call = (...args) => JSON.parse(f.run(cli, "worker", "handoff", ...args));
  assert.equal(f.terminal("policy").handoff, true);
  assert.throws(() => call("collect", ref));
  assert.throws(() => call("single", ref, "--thread", f.env.CODEX_THREAD_ID));
  assert.throws(() => call("single", ref.toLowerCase().replace(/^./, "!")));
  const { action, items } = call("single", ref);
  assert.equal(action, "single");
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "draft-docs");
  assert.equal(items[0].state, "pending-review");
  assert.equal(items[0].request, undefined);
  assert.ok(items[0].summary.includes("待复核"));
  assert.throws(() => call("single", ref));
  assert.equal(f.status().state, "pending-review");
  assert.equal(f.lines("queue").length, 1);
});

test("short callbacks reject a different coordinator and recheck changed original evidence", async t => {
  const f = await finishedWorker(t, "--auto-review", "--short-handoff");
  const ref = shortRef(f, "single");
  const call = () => JSON.parse(f.run(cli, "worker", "handoff", "single", ref));
  const saved = f.env.CODEX_THREAD_ID;
  f.env.CODEX_THREAD_ID = randomUUID();
  assert.throws(call);
  f.env.CODEX_THREAD_ID = saved;
  f.record({ done: true, extra: true });
  assert.deepEqual(call().items, []);
  assert.throws(call);
  assert.equal(f.lines("queue").length, 1);
});

test("short batches isolate audited next from collect, seal once and preserve ACK", async t => {
  const f = await auditFixture(t, "draft-docs+audit", false, false, true);
  f.call("plan", "normal", "--steps", "plain", "--parallel", "1", "--minutes", "5");
  await f.dispatch("plain", "--read-only");
  await f.done("plain");
  await f.source();
  const ordinary = shortRef(f, "collect");
  const next = shortRef(f, "next", 1);
  assert.notEqual(ordinary, next);
  assert.throws(() => f.call("handoff", "next", ordinary));
  assert.throws(() => f.call("handoff", "collect", next));
  const first = f.call("handoff", "collect", ordinary);
  assert.equal(first.items[0].request, first.items[0].attempt);
  assert.equal(first.items[0].id, "plain");
  assert.equal(first.action, "collect");
  assert.throws(() => f.call("handoff", "collect", ordinary));
  assert.deepEqual(f.call("collect", first.batch), []);
  f.call("ack", first.batch);
  const second = f.call("handoff", "next", next);
  assert.equal(second.items[0].request, undefined);
  assert.equal(second.items[0].id, "draft-docs");
  f.call("ack", second.batch);
  assert.equal(f.pending().batches.length, 0);
  assert.equal(f.lines("queue").length, 2);
});

test("first item expires before short claim, but another plan in the same batch still arrives", async t => {
  const f = await plannedFixture(t, { short: true, automatic: true });
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  const ref = shortRef(f, "collect");
  f.call("plan", "later", "--steps", "second", "--minutes", "15", "--parallel", "1");
  f.update({ workerId: "second", window: "window:" + randomUUID(), pane: "block:" + randomUUID() });
  f.call("dispatch", "second", ...f.args, "--plan", "later", "--agent", "dst", "--headless", "--read-only");
  await until(() => f.call("status", "second").delivery === "queued");
  f.db("UPDATE plans SET created=created-1000000 WHERE name='sprint'");
  await f.stop();
  assert.equal(f.lines("queue").length, 1);
  const { items, batch } = f.call("handoff", "collect", ref);
  assert.deepEqual(items.map(e => e.id), ["second"]);
  assert.equal(items[0].request, items[0].attempt);
  assert.equal(f.call("ack", batch).received, true);
  assert.throws(() => f.call("handoff", "collect", ref));
});

for (const reason of ["expiry", "revoke", "prior-claim", "takeover"])
test("short claim cannot survive " + reason, async t => {
  const f = await plannedFixture(t, { short: true });
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  const ref = shortRef(f, "collect");
  const [batch] = f.call("pending", "sprint").batches;
  if (reason === "expiry") f.db("UPDATE handoffs SET expires=0");
  if (reason === "revoke") f.terminal("disable");
  if (reason === "prior-claim") f.call("collect", batch.id);
  if (reason === "takeover") f.terminal("keep", "draft-docs");
  const claim = () => f.call("handoff", "collect", ref);
  if (reason === "takeover") assert.deepEqual(claim().items, []);
  assert.throws(claim);
  if (reason === "expiry") assert.equal(f.call("collect", batch.id).length, 1);
});

test("an uncertain short wake keeps one permanent reference after restart and a racing claim", async t => {
  const f = await plannedFixture(t, { short: true, queued: false });
  f.dispatch("draft-docs");
  await until(() => ["failed", "unconfirmed"].includes(f.progress().delivery));
  const ref = shortRef(f, "collect");
  await f.stop();
  await f.start();
  const receive = async () => {
    const child = spawn(process.execPath, [cli, "worker", "handoff", "collect", ref], f.options);
    let data = "";
    child.stdout.on("data", b => data += b);
    const [code] = await once(child, "close");
    return code === 0 ? JSON.parse(data).items : [];
  };
  const items = (await Promise.all([receive(), receive()])).flat();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "draft-docs");
  assert.equal(f.lines("queue").length, 1);
});

test("short handoffs require a compatible listener and explicit local opt-in before launch", async t => {
  const f = workerProject(t);
  assert.throws(() => f.run(cli, "worker", "enable", "--short-handoff"), /maintainer/);
  f.terminal("enable", "--short-handoff");
  await f.start();
  const marker = join(f.inbox, "worker-listener");
  const live = JSON.parse(readFileSync(marker));
  assert.equal(live.handoff, 1);
  delete live.handoff;
  writeFileSync(marker, JSON.stringify(live));
  assert.throws(() => f.run(cli, "worker", "dispatch", "draft-docs", ...f.args, "--read-only"), /handoff/);
  assert.equal(f.lines("launches").length, 0);
});

for (const change of ["expired", "replaced", "legacy"])
test("a new short batch never joins an incompatible " + change + " wake", async t => {
  const f = await plannedFixture(t, { short: change !== "legacy" });
  f.dispatch("draft-docs");
  await until(() => f.progress().delivery === "queued");
  const [old] = f.call("pending", "sprint").batches;
  if (change === "expired") f.db("UPDATE handoffs SET expires=0");
  else f.terminal("enable", "--short-handoff");
  f.call("plan", "later", "--steps", "second", "--minutes", "15", "--parallel", "1");
  f.update({ workerId: "second", window: "window:" + randomUUID(), pane: "block:" + randomUUID() });
  f.call("dispatch", "second", ...f.args, "--plan", "later", "--agent", "dst", "--headless", "--read-only");
  await until(() => f.call("status", "second").delivery === "queued");
  assert.equal(f.lines("queue").length, 2);
  const ref = shortRef(f, "collect", 1);
  assert.equal(f.call("collect", old.id).some(e => e.id === "second"), false);
  const { items } = f.call("handoff", "collect", ref);
  assert.deepEqual(items.map(e => e.id), ["second"]);
});

test("short next distinguishes an accepted changes verdict from successful development", async t => {
  const f = await auditFixture(t, "draft-docs+audit+revise+again", false, false, true);
  await f.source();
  await f.dispatch("audit", "--read-only");
  const { candidate } = f.call("inspect", "audit");
  await f.done("audit", { candidate, verdict: "changes" });
  const first = f.call("handoff", "next", shortRef(f, "next"));
  f.call("ack", first.batch);
  f.verify("audit");
  await until(() => f.lines("queue").length === 2);
  assert.match(f.lines("queue")[1].at(-1), /审核退回｜协调员核对修复条件/);
  const second = f.call("handoff", "next", shortRef(f, "next", 1));
  assert.equal(second.items[0].verdict, "changes");
  assert.match(second.items[0].summary, /审核退回/);
  assert.deepEqual(second.items[0].ready, ["revise"]);
  assert.equal(f.step("finish").ready, false);
});

test("a short single claim survives delivery confirmation during its original evidence check", async t => {
  const f = await finishedWorker(t, "--short-handoff", "--auto-review");
  await f.stop();
  const ref = shortRef(f, "single");
  const path = join(f.inbox, "draft-docs.progress");
  const original = f.progress();
  writeFileSync(path, JSON.stringify({ ...original, delivery: "sending" }));
  const result = f.evaluate(`
    import { planCommand } from "${pathToFileURL(resolve(import.meta.dirname, "../src/worker-inbox.mjs")).href}";
    import { evidence } from "${pathToFileURL(resolve(import.meta.dirname, "../src/worker-receipt.mjs")).href}";
    import { save } from "${pathToFileURL(resolve(import.meta.dirname, "../src/worker-state.mjs")).href}";
    const claim = planCommand("handoff", "single", { ref: "${ref}" }, process.env.CODEX_THREAD_ID, (t,p) => {
      save(t.id + ".progress", { ...p, delivery: "queued" });
      return evidence(t, p);
    });
    process.stdout.write(JSON.stringify(claim));`);
  assert.equal(JSON.parse(result).items[0].request, original.attempt);
});
