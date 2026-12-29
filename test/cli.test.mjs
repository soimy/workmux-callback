import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
