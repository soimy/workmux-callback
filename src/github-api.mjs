import { spawnSync } from "node:child_process";
import { run } from "./runtime.mjs";
import { sensitive } from "./prompt.mjs";

export function checkOrigin(host, slug) {
  if (
    !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z0-9][a-z0-9-]*$/i.test(host) ||
    !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(slug) ||
    /\/\.{1,2}$/.test(slug)
  )
    throw new Error("Expected a GitHub hostname and OWNER/REPO.");
  let origin;
  try {
    origin = run("git", ["remote", "get-url", "origin"]).trim().toLowerCase();
  } catch {
    throw Object.assign(new Error("Cannot verify Git origin."), { pause: true });
  }
  const paths = [`https://${host}/`, `ssh://git@${host}/`, `git@${host}:`];
  if (!paths.some((prefix) => origin === prefix + slug || origin === prefix + slug + ".git"))
    throw Object.assign(new Error("Git origin does not match the requested GitHub repository."), {
      pause: true,
    });
}

export function validHead(sha) {
  if (typeof sha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return null;
  return /^0+$/.test(sha) ? null : sha;
}

export function positive(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid GitHub object ID.");
  return value;
}

export function timestamp(value) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("Invalid GitHub event time.");
  return time;
}

export function get({ host, slug }, path = "", etag) {
  return request(host, `repos/${slug}${path}`, etag);
}

export function viewer({ host }) {
  const { data, until } = request(host, "user");
  if (until) throw Object.assign(new Error("GitHub quota exhausted."), { until });
  if (data?.type !== "User" || !/^[a-z0-9-]+$/i.test(data.login ?? ""))
    throw new Error("Cannot verify GitHub user.");
  return { login: data.login.toLowerCase(), id: positive(data.id) };
}

function request(host, endpoint, etag) {
  const args = ["api", "--hostname", host, "--method", "GET", "--include"];
  if (etag && /^(W\/)?"[\w:-]+"$/.test(etag)) args.push("-H", "If-None-Match: " + etag);
  const res = spawnSync("gh", [...args, endpoint], {
    timeout: 20000,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Never forward gh stderr or an API response body to a log or notification.
  if (res.error || res.signal) throw new Error("GitHub CLI unavailable or request interrupted.");
  const raw = res.stdout.replaceAll("\r\n", "\n");
  const split = raw.indexOf("\n\n");
  const lines = raw.slice(0, split < 0 ? raw.length : split).split("\n");
  const status = Number(lines.shift().match(/^HTTP\/\S+ (\d{3})/)?.[1]);
  const headers = new Map(
    lines.map((line) => {
      const i = line.indexOf(":");
      return [line.slice(0, i).toLowerCase(), line.slice(i + 1).trim()];
    }),
  );
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
  const retry = Number(headers.get("retry-after")) * 1000;
  const limited =
    status === 429 ||
    (status === 403 &&
      (remaining === "0" || retry > 0 || /rate limit|abuse detection/i.test(raw.slice(split + 2))));
  if (limited || (status >= 500 && retry > 0)) {
    const until = Math.max(Date.now() + (retry || 60000), (remaining === "0" && reset) || 0);
    throw Object.assign(new Error("GitHub requested a retry delay."), { until });
  }
  if ([401, 403, 404].includes(status))
    throw Object.assign(new Error("GitHub access denied or repository unavailable."), {
      pause: true,
    });
  const until = remaining === "0" ? reset || Date.now() + 60000 : 0;
  if (status === 304 && etag) return { unchanged: true, until };
  if (res.status !== 0 || status !== 200 || split < 0) throw new Error("GitHub GET failed.");
  let data;
  try {
    data = JSON.parse(raw.slice(split + 2));
  } catch {
    throw new Error("Invalid GitHub response.");
  }
  // Follow page numbers on the original endpoint, never a URL from Link.
  return {
    data,
    next: /rel="next"/.test(headers.get("link") || ""),
    etag: headers.get("etag"),
    until,
  };
}

export function identity(config) {
  checkOrigin(config.host, config.slug);
  const { data, until } = get(config);
  if (data?.full_name?.toLowerCase() !== config.slug || (config.id && data.id !== config.id))
    throw Object.assign(new Error("GitHub repository identity changed."), { pause: true });
  return { id: positive(data.id), until, repo: data };
}

export function verifyIssue(sub, row, number) {
  const root = sub.host === "github.com" ? "https://api.github.com" : `https://${sub.host}/api/v3`;
  if (
    row?.number !== number ||
    row.pull_request ||
    row.repository_url?.toLowerCase() !== root + "/repos/" + sub.slug
  )
    throw new Error("GitHub Issue repository mismatch.");
}

function objectNumber(url, kind, config) {
  const expected =
    config.host === "github.com" ? "https://api.github.com" : `https://${config.host}/api/v3`;
  const prefix = `${expected}/repos/${config.slug}/${kind}/`;
  if (
    typeof url !== "string" ||
    !url.toLowerCase().startsWith(prefix) ||
    !/^\d+$/.test(url.slice(prefix.length))
  )
    throw new Error("Mismatched GitHub event source.");
  return positive(Number(url.slice(prefix.length)));
}

export function eventFor(config, source, row, pr) {
  if (source === "issue" && row.pull_request) return;
  const at = timestamp(source === "review" ? row.submitted_at : row.created_at);
  const opened = source === "pr-opened";
  if (at <= (opened ? config.pullBaseline : config.baseline)) return;
  const author = row.user?.login;
  if (
    (config.ignoreBots && row.user?.type === "Bot") ||
    (config.ignoreAuthor && author?.toLowerCase() === config.ignoreAuthor) ||
    (!opened &&
      source !== "issue" &&
      config.ignoreComments &&
      author?.toLowerCase() === config.ignoreComments)
  )
    return;
  const id = positive(opened ? row.number : row.id);
  const base = `https://${config.host}/${config.slug}`;
  const event = {
    id,
    authorId: Number.isSafeInteger(row.user?.id) ? positive(row.user.id) : undefined,
    bot: row.user?.type === "Bot" || undefined,
    at,
    kind: source,
    action: source === "review" ? "submitted" : source === "issue" || opened ? "opened" : "created",
    author: typeof author === "string" && /^[a-z0-9-]+(\[bot\])?$/i.test(author) ? author : null,
  };
  if (opened) {
    event.number = id;
    event.head = row.head.sha;
    event.url = `${base}/pull/${id}`;
  } else if (source === "issue") {
    event.number = positive(row.number);
    event.url = `${base}/issues/${event.number}`;
  } else if (source === "comment") {
    event.number = objectNumber(row.issue_url, "issues", config);
    const suffix = `${event.number}#issuecomment-${id}`;
    const url = row.html_url?.toLowerCase();
    if (url === `${base}/pull/${suffix}`) event.kind = "pr-comment";
    else if (url !== `${base}/issues/${suffix}`) throw new Error("Invalid GitHub comment URL.");
    event.url = url;
  } else {
    if (source === "line") {
      event.number = objectNumber(row.pull_request_url, "pulls", config);
      if (row.pull_request_review_id) event.review = positive(row.pull_request_review_id);
      if (row.in_reply_to_id) event.replyTo = positive(row.in_reply_to_id);
      if (
        typeof row.path === "string" &&
        row.path.length <= 240 &&
        !/[\r\n]/.test(row.path) &&
        !sensitive.test(row.path)
      )
        event.path = row.path;
      if (row.line != null) event.line = positive(row.line);
      event.url = `${base}/pull/${event.number}#discussion_r${id}`;
    } else {
      if (!["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"].includes(row.state))
        throw new Error("Invalid GitHub review state.");
      event.number = positive(pr);
      event.review = id;
      event.state = row.state;
      event.url = `${base}/pull/${pr}#pullrequestreview-${id}`;
    }
    if (/^[a-f0-9]{40,64}$/.test(row.commit_id)) event.commit = row.commit_id;
  }
  return event;
}
