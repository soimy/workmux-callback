import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canChoose, obviousChoice, readQuestion, stateOf } from "../src/prompt.mjs";
import { scopedAgents } from "../src/runtime.mjs";

const facts = { manager: "pnpm", test: "vitest", format: "oxfmt" };
const pane = "block:01234567-89ab-cdef-0123-456789abcdef";
const agent = {
  pane_id: pane,
  session: "development",
  agent_kind: "codex",
  project_path: "/project",
  workdir: "/project/.worktrees/feature",
  worktree: "feature",
  updated_ts: 123,
  status: "working",
};
const screen = [
  "previous output",
  "Question 1/1 (1 unanswered)",
  "本仓库默认包管理器？",
  "› 1. npm (Recommended)",
  "  2. pnpm",
  "  3. None of the above",
  "tab to add notes · enter to submit answer · esc to interrupt",
].join("\n");
const record = { state: "blocked", kind: "question", updated_at: "t1", owner: { pid: 132 } };
const question = readQuestion(screen, "question");
const event = {
  allowedChoice: 2,
  kind: "question",
  agent,
  question,
  stamp: "t1",
  pid: 132,
  now: Date.now(),
};

describe("Workmux callbacks", () => {
  it("admits only the requested Rex session and exact linked checkout", () => {
    const snapshot = {
      context: { backend: "rex" },
      scope: { repository: "/project" },
      agents: [
        agent,
        { ...agent, workdir: "/project" },
        { ...agent, workdir: "/project/.worktrees/unregistered" },
        { ...agent, worktree: "../outside" },
        { ...agent, project_path: "/other" },
        { ...agent, pane_id: "block:11234567-89ab-cdef-0123-456789abcdef" },
        { ...agent, agent_kind: "other" },
      ],
    };
    const blocks = new Set([pane]);
    assert.deepEqual(scopedAgents(snapshot, blocks, "/project", new Set([agent.workdir])), [agent]);
    assert.throws(() => scopedAgents(snapshot, blocks, "/other", new Set()));
  });

  it("treats waiting as an approval even if Rex still reports working", () => {
    assert.equal(stateOf({ status: "waiting" }, { state: "working" }), "permission");
    assert.equal(stateOf(agent, record), "question");
    assert.equal(stateOf(agent, { ...record, kind: "auth" }), "auth");
    assert.equal(stateOf({ status: "done" }, { state: "idle" }), "done");
    assert.equal(stateOf(agent, { state: "error" }), "error");
  });

  it("keeps only the question and options and ignores recommendation order", () => {
    assert.doesNotMatch(question.prompt, /previous|enter to submit/);
    assert.equal(obviousChoice(question, facts), 2);
    assert.equal(canChoose(event, "2", agent, question, record, facts), true);
    assert.equal(canChoose(event, "1", agent, question, record, facts), false);
  });

  it("understands a Codex menu with descriptions in a second column", () => {
    const menu = [
      "Question 1/1 (1 unanswered)",
      "本仓库默认包管理器？",
      "› 1. npm                 npm 包工具",
      "  2. pnpm (Recommended)  与锁文件保持一致",
      "  3. None of the above   Optionally, add details in notes (tab)",
      "tab to add notes | enter to submit answer | esc to interrupt",
    ].join("\n");
    assert.equal(obviousChoice(readQuestion(menu, "question"), facts), 2);
    assert.equal(
      obviousChoice(readQuestion(menu.replace("与锁文件保持一致", "发布版本"), "question"), facts),
      undefined,
    );
  });

  it("extracts a freeform question without returning the draft", () => {
    const plain = readQuestion(
      "Question 1/1\n如何处理冲突？\n› private draft\nenter to submit answer",
      "question",
    );
    assert.equal(plain.prompt, "如何处理冲突？");
    assert.equal(obviousChoice(plain, facts), undefined);
  });

  it("recognizes a question at the end of a normal assistant reply", () => {
    const text = readQuestion(
      "other\n• 需要哪种格式？\n\n  Worked for 3s • 20:51\n──────\n› user draft\nfooter",
      "done",
    );
    assert.deepEqual(text, { prompt: "需要哪种格式？", single: false });
    assert.equal(readQuestion("• 测试结束。\n› prompt", "done"), null);
  });

  it("excludes commands and secret-bearing prompts", () => {
    const req = "Would you like to run the following command?\nReason: 需要运行测试\n$ raw args";
    assert.ok(!readQuestion(req, "permission").prompt.includes("raw args"));
    assert.equal(readQuestion(screen.replace("包管理器", "登录密码"), "question"), null);
    assert.equal(readQuestion("incomplete\n" + screen.slice(0, 62), "question"), null);
  });

  for (const [from, to] of [
    ["Question 1/1", "Question 1/2"],
    ["本仓库默认包管理器", "是否要更换本仓库默认包管理器"],
    ["本仓库默认包管理器", "你个人喜欢哪款包管理器"],
    ["npm (Recommended)", "pnpm"],
    ["2. pnpm", "2. pnpm publish"],
    ["tab to add notes", "tab or esc to clear notes"],
  ])
    it("declines: " + to, () => {
      assert.equal(
        obviousChoice(readQuestion(screen.replace(from, to), "question"), facts),
        undefined,
      );
    });

  it("refuses stale, changed, or permission prompts before a keypress", () => {
    assert.equal(
      canChoose({ ...event, now: Date.now() - 60001 }, "2", agent, question, record, facts),
      false,
    );
    assert.equal(
      canChoose({ ...event, kind: "permission" }, "2", agent, question, record, facts),
      false,
    );
    assert.equal(canChoose(event, ["2"], agent, question, record, facts), false);
    for (const changed of [
      { ...record, state: "idle" },
      { ...record, kind: "permission" },
      { ...record, updated_at: "t2" },
      { ...record, owner: { pid: 133 } },
    ]) {
      assert.equal(canChoose(event, "2", agent, question, changed, facts), false);
    }
    assert.equal(
      canChoose(event, "2", { ...agent, status: "waiting" }, question, record, facts),
      false,
    );
    assert.equal(
      canChoose(event, "2", { ...agent, updated_ts: 124 }, question, record, facts),
      false,
    );
    assert.equal(
      canChoose(event, "2", agent, { ...question, prompt: "unrelated" }, record, facts),
      false,
    );
  });
});

it("uses this project's declarations and rechecks the allowed option", () => {
  assert.equal(obviousChoice(question, {}), undefined);
  assert.equal(obviousChoice(question, { manager: "npm" }), 1);
  assert.equal(canChoose(event, "2", agent, question, record, { manager: "npm" }), false);
  assert.equal(
    canChoose({ ...event, allowedChoice: null }, "2", agent, question, record, facts),
    false,
  );
  const test = { ...question, prompt: "本项目的测试框架是什么？\n› 1. jest\n2. vitest" };
  assert.equal(obviousChoice(test, facts), 2);
  assert.equal(
    obviousChoice({ ...test, prompt: "本项目格式化工具？\n› 1. oxfmt\n2. prettier" }, facts),
    1,
  );
});

it("accepts only registered linked worktrees, including external paths", () => {
  const sibling = { ...agent, workdir: "/elsewhere/feature" };
  const snapshot = {
    context: { backend: "rex" },
    scope: { repository: "/project" },
    agents: [agent, sibling],
  };
  assert.deepEqual(
    scopedAgents(snapshot, new Set([pane]), "/project", new Set([sibling.workdir])),
    [sibling],
  );
});
