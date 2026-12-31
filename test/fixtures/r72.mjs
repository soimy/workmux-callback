import { once } from "node:events";
import { tmpdir } from "node:os";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { replayUsage } from "../../src/workflow-usage.mjs";

// The only change in 820b01c is the final four-part boundary test.
export function historicalProject(root) {
  const source = join(import.meta.dirname, "../..");
  const file = "test/worker-plan.test.mjs";
  const final = readFileSync(join(source, file), "utf8");
  const start = final.indexOf('test("a four-part audit chain accepts 32 total names and rejects 33"');
  assert.ok(start > 0);
  const base = final.slice(0, start).trimEnd() + "\n";
  const draft = final.replace(/^  assert\.throws\(.+steps \+ ",s29".+\n/m, "");
  assert.notEqual(draft, final);
  if (process.env.R8_REAL_LAB === "1") {
    const before = "f2a55e57dd0d97e1e8015a0a36ffffc09bffbb01";
    const after = "820b01cc7b137e1e68ac44e8a489731385db751e";
    const git = (...args) => execFileSync("git", ["-C", source, ...args], { maxBuffer: 8 * 1024 * 1024 });
    execFileSync("/usr/bin/tar", ["-xf", "-", "-C", root], { input: git("archive", before) });
    assert.equal(readFileSync(join(root, file), "utf8"), base);
    assert.equal(git("show", after + ":" + file).toString(), final);
    const tree = ref => git("rev-parse", ref + "^{tree}").toString().trim();
    return { file, base, draft, final, target: "test/worker-candidate.test.mjs", before: tree(before), after: tree(after) };
  }
  const target = "test/target.test.mjs";
  cpSync(join(source, "src"), join(root, "src"), { recursive: true,
    filter: name => !name.includes("/.git") && (name.endsWith("/src") || name.endsWith(".mjs")) });
  writeFileSync(join(root, file), base);
  writeFileSync(join(root, target), 'import "./worker-plan.test.mjs";\n');
  writeFileSync(join(root, ".workmux.yaml"), "base_branch: main\nworktree_dir: .worktrees\n");
  writeFileSync(join(root, ".gitignore"), ".worktrees/\n");
  return { file, base, draft, final, target };
}

export function exerciseBoundary(directory, data, text) {
  mkdirSync(join(directory, "test"), { recursive: true });
  if (text === data.base) cpSync("src", join(directory, "src"), { recursive: true });
  const module = join(directory, "src/worker-plan.mjs");
  const original = readFileSync(module, "utf8");
  const mutant = original.replace("seen.size >= maxSteps", "seen.size >= maxSteps + Number(ids.length === 4)");
  assert.notEqual(mutant, original);
  writeFileSync(join(directory, data.file), text);
  let verdict;
  try {
    for (const mutated of [false, true]) {
      writeFileSync(module, mutated ? mutant : original);
      const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", data.file], {
        cwd: directory, encoding: "utf8", timeout: 15000, env: { HOME: directory, PATH: process.env.PATH },
      });
      assert.match(run.stdout, text === data.base ? /^# tests 11$/m : /^# tests 12$/m);
      if (mutated && run.status === 1) {
        assert.match(run.stdout, /^# fail 1$/m);
        assert.match(run.stdout, /^not ok 12 - a four-part audit chain/m);
        verdict = "pass";
      } else {
        assert.equal(run.status, 0, run.stdout);
        verdict = "changes";
      }
    }
    return verdict;
  } finally {
    writeFileSync(module, original);
  }
}

// These are test responses. They establish coverage and attribution, never actual model cost.
export function sampleUsage(path, records) {
  if (existsSync(path)) return replayUsage(path);
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE turns(thread,turn,role,started,batch);" +
      "CREATE TABLE callbacks(id,sent,ack,expires);" +
      "CREATE TABLE token_usage_record(thread,turn,response,input,cached,output);");
    for (const { task, progress, proof } of records.values()) {
      const { id, turn } = progress.accepted;
      db.prepare("INSERT INTO turns VALUES(?,?,'worker',?,NULL)").run(id, turn, task.started);
      db.prepare("INSERT INTO token_usage_record VALUES(?,?,?,0,0,0)").run(id, turn, proof);
    }
  } finally {
    db.close();
  }
  return replayUsage(path);
}

// Optional integration uses an explicitly isolated server and only fixed local commands.
export function localTools(t, home) {
  assert.equal(process.platform, "darwin");
  assert.ok(!process.env.REX_SERVER && !process.env.REX_BLOCK && !process.env.CODEX_THREAD_ID);
  const root = mkdtempSync(join(tmpdir(), "tools-"));
  const socket = join(root, "rex.sock");
  const address = "unix://" + socket;
  const env = { HOME: root, TMPDIR: root, PATH: process.env.PATH, REX_SERVER: address };
  const rex = (args, json = true) => {
    const output = execFileSync("rex", ["-S", address, "--autostart=false", ...args],
      { cwd: root, env, timeout: 8000, encoding: "utf8", stdio: "pipe" });
    if (json) return JSON.parse(output);
  };
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  const wait = condition => {
    const end = Date.now() + 15000;
    while (!condition() && Date.now() < end) pause();
    assert.ok(condition());
  };
  const server = spawn("rex", ["-S", address, "server", "run", "--listen", address, "--restore=false",
    "--state-dir", join(root, "state"), "--exit-empty", "--tailscale=false"], { cwd: root, env, stdio: "ignore" });
  t.after(async () => {
    if (existsSync(socket)) rex(["server", "stop"], false);
    if (server.exitCode === null && !server.signalCode) await once(server, "exit");
    assert.ok(!existsSync(socket));
    rmSync(root, { recursive: true, force: true });
  });
  wait(() => existsSync(socket));
  const { session_id: sid } = rex(["new", "workflow-replay", "--json", "--shell=none", "--", "/bin/sleep", "900"]);
  const state = () => rex(["session", "inspect", sid, "--json"]);
  const focus = state().active_window_id;
  const script = join(root, "run.mjs");
  writeFileSync(script, [
    'import { execFileSync } from "node:child_process";',
    'import { writeFileSync, renameSync } from "node:fs";',
    'const [home,thread,file,...args]=process.argv.slice(2);',
    'const env = { HOME: home, CODEX_HOME: home, CODEX_THREAD_ID: thread, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };',
    'const data=execFileSync(process.execPath,args,{env,timeout:10000});',
    'writeFileSync(file+".tmp",data,{mode:0o600,flag:"wx"});',
    'renameSync(file+".tmp",file);',
    'console.log("Verified local command",args[0]==="--test"?"test":args[2]);',
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,350);',
  ].join("\n"));
  let pages = 0;
  return (label, cwd, args, thread = "") => {
    const out = join(root, "output-" + ++pages);
    assert.equal(state().windows.length, 1);
    rex(["window", "new", label, "-s", sid, "--json", "--focus=false", "--shell=none", "--cwd", cwd,
      "--", process.execPath, script, home, thread, out, ...args]);
    const opened = state();
    assert.equal(opened.active_window_id, focus);
    assert.equal(opened.windows.length, 2);
    wait(() => existsSync(out));
    wait(() => state().windows.length === 1);
    assert.equal(state().active_window_id, focus);
    t.diagnostic("Temporary Rex page " + pages + " " + label + " closed, original focus retained");
    return readFileSync(out, "utf8");
  };
}
