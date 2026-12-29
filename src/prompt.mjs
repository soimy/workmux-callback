import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const sensitive =
  /password|passphrase|credential|secret|token|api[ _-]?key|authorization|bearer|私钥|密钥|口令|密码|验证码|凭证|https?:\/\/|[\w.+-]+@[\w.-]+\.|[a-z0-9_-]{32,}|\d{6,}|(?!\n)\p{Cc}|\p{Bidi_Control}/iu;

// The terminal is untrusted. Only a bounded, recognizable prompt can leave it.
export function readQuestion(screen, kind) {
  const lines = screen
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const start = lines.findLastIndex((line) => /^Question \d+\/\d+\b/.test(line));
  const end = lines.findLastIndex((line) => /to submit (answer|all)\b/.test(line));
  let prompt;
  if (kind === "permission") {
    const header = lines.findLastIndex((line) =>
      /^(Would you like to|Do you want to approve)/.test(line),
    );
    if (header < 0) {
      return null;
    }
    const reason = lines[header + 1]?.match(/^Reason: (.+)$/)?.[1];
    prompt = [lines[header], reason].filter(Boolean).join("\n");
  } else if (kind === "question") {
    if (start < 0 || end <= start) {
      return null;
    }
    const body = lines.slice(start + 1, end);
    const editor = body.findIndex((line) =>
      /^(?:›(?!\s*\d+\.)|tab to add notes|Type your answer|Select an option to add notes|option \d+\/)/i.test(
        line,
      ),
    );
    prompt = body.slice(0, editor < 0 ? undefined : editor).join("\n");
  } else {
    const last = lines.findLastIndex((line) => /^•\s/.test(line));
    if (last < 0) {
      return null;
    }
    const answer = lines.slice(last);
    // shortcut: ordinary chat has no question event, so only recognize a final explicit question.
    if (!answer.some((line) => /^[›❯]/.test(line))) {
      return null;
    }
    const footer = answer.findIndex((line) => /^(?:[›❯]|─{3,}|Worked for \d)/.test(line));
    prompt = answer
      .slice(0, footer)
      .join("\n")
      .replace(/^•\s*/, "");
    if (!/[?？]\s*$/.test(prompt)) {
      return null;
    }
  }
  if (!prompt || prompt.length > 1200 || sensitive.test(prompt)) {
    return null;
  }
  const single =
    kind === "question" &&
    /^Question 1\/1(?: \(1 unanswered\))?$/.test(lines[start]) &&
    /^›\s+\d+\./m.test(prompt) &&
    /tab to add notes/i.test(lines[end]) &&
    !/clear notes|to page|…|submit all/i.test(screen.slice(screen.lastIndexOf(lines[start])));
  return { prompt, single };
}

// A recommendation alone never authorizes a keypress. Require an independent repo fact.
export function repositoryFacts(root) {
  try {
    const path = join(root, "package.json");
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 1024 * 1024) return {};
    const { packageManager, scripts } = JSON.parse(readFileSync(path, "utf8"));
    return {
      manager: /^(npm|pnpm|yarn|bun)@\d+\./.exec(packageManager)?.[1],
      test: /^(vitest|jest|mocha)(?: |$)/.exec(scripts?.test)?.[1],
      format: /^(oxfmt|prettier)(?: |$)/.exec(scripts?.format)?.[1],
    };
  } catch {
    return {};
  }
}

export function obviousChoice(question, facts) {
  if (!question?.single) {
    return;
  }
  const [title, ...rows] = question.prompt.split("\n");
  if (
    !/^(?:(?:本仓库|本项目|当前仓库|当前项目)(?:的)?(?:默认|使用的|默认使用的)?(?:包管理器|测试框架|格式化工具)(?:是什么|是哪个|是哪一个)?|(?:what|which) is (?:the )?(?:default )?(?:package manager|test framework|formatter) (?:for|in) this (?:repo|project))[?？]$/i.test(
      title,
    ) ||
    /删除|授权|更换|切换|替换|迁移|安装|运行|执行|部署|发布|推送|登录|上传|下载|允许|approve|allow|switch|replace|install|delete|run\b|execute|deploy|publish|push|login|upload|overwrite|\bnot\b|不|禁止/i.test(
      question.prompt,
    )
  ) {
    return;
  }
  const expected = [
    [/包管理器|package manager/i, facts.manager],
    [/测试框架|test framework/i, facts.test],
    [/格式化工具|formatter/i, facts.format],
  ].find(([pattern]) => pattern.test(title))?.[1];
  if (!expected || rows.length < 2 || rows.length > 9) {
    return;
  }
  const labels = rows.map((row, i) => {
    const match = row.match(
      /^(?:›\s*)?([1-9])\.\s+([a-z0-9.-]+|None of the above)(?: \((?:Recommended|推荐)\))?(?: {2,}\S.{0,79})?$/i,
    );
    return Number(match?.[1]) === i + 1 ? match[2].toLowerCase() : undefined;
  });
  if (labels.every(Boolean) && labels.filter((label) => label === expected).length === 1) {
    return labels.indexOf(expected) + 1;
  }
}

export function sharedFacts(agent, root = process.cwd()) {
  const facts = repositoryFacts(root);
  const child = repositoryFacts(agent.workdir);
  for (const key of Object.keys(facts)) {
    if (facts[key] !== child[key]) delete facts[key];
  }
  return facts;
}

export function canChoose(event, choice, agent, current, record, facts) {
  return (
    event.kind === "question" &&
    Date.now() - event.now < 60000 &&
    typeof choice === "string" &&
    /^[1-9]$/.test(choice) &&
    Number(choice) === event.allowedChoice &&
    event.allowedChoice === obviousChoice(event.question, facts) &&
    agent?.pane_id === event.agent.pane_id &&
    agent.workdir === event.agent.workdir &&
    agent.status === "working" &&
    event.agent.status === "working" &&
    agent.updated_ts === event.agent.updated_ts &&
    record?.state === "blocked" &&
    record.kind === "question" &&
    Boolean(record.updated_at) &&
    record.updated_at === event.stamp &&
    record.owner?.pid === event.pid &&
    current?.single === true &&
    current.prompt === event.question.prompt
  );
}

export function stateOf(agent, record) {
  if (record?.state === "error") {
    return "error";
  }
  if (record?.state === "blocked" && record.kind === "auth") {
    return "auth";
  }
  if (record?.state === "blocked") {
    return record.kind === "question" ? "question" : "permission";
  }
  if (agent.status === "waiting") {
    return "permission";
  }
  if (agent.status === "done") {
    return "done";
  }
  return "working";
}
