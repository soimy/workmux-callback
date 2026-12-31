import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRolePrompt, roleSkill } from "../src/workflow-skill.mjs";

test("roleSkill loads bundled common + role guidance with strict role isolation", () => {
  const coordinator = roleSkill("coordinator");
  const developer = roleSkill("developer");
  const reviewer = roleSkill("reviewer");

  assert.throws(() => roleSkill("admin"));
  assert.throws(() => roleSkill("../common"));

  for (const s of [coordinator, developer, reviewer]) {
    assert.match(s.digest, /^[a-f0-9]{64}$/);
    assert.match(s.text, /Workmux Callback · 公共规则/);
    assert.doesNotMatch(s.text, /worker dispatch|github publish|codex queue/);
  }
  assert.match(coordinator.text, /角色：协调员/);
  assert.doesNotMatch(coordinator.text, /角色：开发 Worker|角色：独立审核 Worker/);
  assert.match(developer.text, /角色：开发 Worker/);
  assert.doesNotMatch(developer.text, /角色：协调员|角色：独立审核 Worker/);
  assert.match(reviewer.text, /角色：独立审核 Worker/);
  assert.doesNotMatch(reviewer.text, /角色：协调员|角色：开发 Worker/);

  assert.notEqual(coordinator.digest, developer.digest);
  assert.notEqual(developer.digest, reviewer.digest);
});

test("roleSkill ignores untrusted same-name skill files in target repo, HOME, and CODEX_HOME", t => {
  const cwd = process.cwd();
  const prevHome = process.env.HOME;
  const prevCodex = process.env.CODEX_HOME;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-skill-")));
  t.after(() => {
    process.chdir(cwd);
    process.env.HOME = prevHome;
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    rmSync(root, { recursive: true, force: true });
  });

  const expected = roleSkill("developer");
  for (const base of [join(root, "repo"), join(root, "home"), join(root, "codex")]) {
    const dir = join(base, "skills/workmux-callback/roles");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "common.md"), "POISONED COMMON");
    writeFileSync(join(dir, "developer.md"), "POISONED DEVELOPER");
  }

  process.chdir(join(root, "repo"));
  process.env.HOME = join(root, "home");
  process.env.CODEX_HOME = join(root, "codex");

  const loaded = roleSkill("developer");
  assert.equal(loaded.text, expected.text);
  assert.equal(loaded.digest, expected.digest);
  assert.doesNotMatch(loaded.text, /POISONED/);

  const built = buildRolePrompt({
    role: "developer",
    header: "[Workmux Worker task-1 / att-1] workspace-write",
    templatePrompt: "只改登录超时",
    body: "修改 src/server.mjs 和 src/client.mjs",
  });
  assert.equal(built.role, "developer");
  assert.equal(built.skillDigest, expected.digest);
  assert.match(built.promptHash, /^[a-f0-9]{64}$/);
  assert.match(built.prompt, /Workmux Callback · 公共规则/);
  assert.match(built.prompt, /角色：开发 Worker/);
  assert.match(built.prompt, /只改登录超时/);
  assert.match(built.prompt, /修改 src\/server\.mjs 和 src\/client\.mjs/);
});

test("roleSkill refuses symlinked roles directory or symlinked role files", async t => {
  const { copyFileSync, symlinkSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-skill-sym-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fakeRepo = join(root, "repo");
  mkdirSync(join(fakeRepo, "src"), { recursive: true });
  mkdirSync(join(fakeRepo, "skills/workmux-callback"), { recursive: true });
  const extRoles = join(root, "external-roles");
  mkdirSync(extRoles, { recursive: true });
  writeFileSync(join(extRoles, "common.md"), "EXTERNAL");
  writeFileSync(join(extRoles, "developer.md"), "EXTERNAL");
  copyFileSync(join(import.meta.dirname, "../src/workflow-skill.mjs"), join(fakeRepo, "src/workflow-skill.mjs"));

  // Case 1: roles directory itself is a symlink to an external directory.
  symlinkSync(extRoles, join(fakeRepo, "skills/workmux-callback/roles"));
  const mod1 = await import(pathToFileURL(join(fakeRepo, "src/workflow-skill.mjs")).href + "?case=dir");
  assert.throws(() => mod1.roleSkill("developer"), /Invalid repository role skill directory/);

  // Case 2: real roles dir, but developer.md is a symlink to an external file.
  rmSync(join(fakeRepo, "skills/workmux-callback/roles"));
  mkdirSync(join(fakeRepo, "skills/workmux-callback/roles"), { recursive: true });
  writeFileSync(join(fakeRepo, "skills/workmux-callback/roles/common.md"), "COMMON");
  symlinkSync(join(extRoles, "developer.md"), join(fakeRepo, "skills/workmux-callback/roles/developer.md"));
  assert.throws(() => mod1.roleSkill("developer"));

  // Case 3: whitespace-only role file is rejected.
  rmSync(join(fakeRepo, "skills/workmux-callback/roles/developer.md"));
  writeFileSync(join(fakeRepo, "skills/workmux-callback/roles/developer.md"), "   \n\t\n");
  assert.throws(() => mod1.roleSkill("developer"), /Empty repository role skill file/);
});
