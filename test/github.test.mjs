import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const cli = resolve(import.meta.dirname, "../bin/workmux-callback.mjs");
const start = Date.parse("2026-01-02T00:00:00Z");
const iso = (offset) => new Date(start + offset * 1000).toISOString();
const head = "a".repeat(40);

function project(t, slug = "example/tool", id = 17) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "github-callback-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fixture = { slug, id, pages: {}, time: start };
  const loader = join(home, "fixture.mjs");
  const env = { PATH: process.env.PATH, HOME: home, CODEX_THREAD_ID: randomUUID() };
  const options = { cwd: home, env, encoding: "utf8", stdio: "pipe" };
  const git = (...args) => execFileSync("git", args, options);
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:" + slug + ".git");
  // All external calls except git are intercepted, including notification and queue failures.
  writeFileSync(
    loader,
    `
    import cp from "node:child_process";
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const f=JSON.parse(fs.readFileSync("input"));
    Date.now=()=>f.time;
    const log=(name,args)=>fs.appendFileSync("calls",JSON.stringify([name,...args])+"\\n");
    const exec=cp.execFileSync;
    cp.execFileSync=(name,args,opts)=>{
      if(name==="git")return exec(name,args,opts);
      if(name==="codex" && args[1]==="--help")return "queue --resume";
      if(name==="/usr/bin/osascript"){log("notify",args);return "";}
      throw Error("Unexpected program "+name);
    };
    cp.spawnSync=(name,args)=>{
      log(name,args);
      if(name==="codex")return {status:f.queueFailure?1:0,stderr:f.warning?"could not resume thread PRIVATE":""};
      if(name!=="gh")throw Error("Unexpected program "+name);
      const url=new URL("https://api.github.com/"+args.at(-1));
      const route=url.pathname.slice(("/repos/"+f.slug).length);
      const pg=url.searchParams.get("page")||1;
      const feed=route==="/pulls" ? route+"/"+url.searchParams.get("state") : route;
      const reply=f.pages[feed+":"+pg] || {};
      if (reply.offline) return {status:null,error:new Error("PRIVATE")};
      const status=reply.status || 200;
      const headers=["HTTP/2.0 "+status+" response",...(reply.headers||[])];
      if(reply.next)headers.push('Link: <https://untrusted.invalid/path>; rel="next"');
      const data=reply.data ?? (route?[]:{id:f.id,full_name:f.slug});
      return {status:status>=400?1:0,stderr:"PRIVATE",stdout:headers.join("\\r\\n")+"\\r\\n\\r\\n"+JSON.stringify(data)};
    };
    syncBuiltinESMExports();
  `,
  );
  env.NODE_OPTIONS = "--import=" + pathToFileURL(loader).href;
  const path = join(home, ".local/workmux-callback/github.sqlite");
  const run = (...args) => {
    writeFileSync(join(home, "input"), JSON.stringify(fixture));
    const result = spawnSync(process.execPath, [cli, ...args], { ...options, timeout: 10000 });
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/);
    if (result.status !== 0) throw Error(result.stderr + result.stdout);
    return result.stdout && JSON.parse(result.stdout);
  };
  const calls = (name) =>
    existsSync(join(home, "calls"))
      ? readFileSync(join(home, "calls"), "utf8")
          .trim()
          .split("\n")
          .map((row) => JSON.parse(row))
          .filter((c) => c[0] === name)
      : [];
  const gh = (...args) => run("github", ...args);
  return { home, env, git, path, run, gh, calls, fixture };
}

function issue(id, number = 7) {
  return {
    id,
    number,
    created_at: iso(1),
    updated_at: iso(2),
    user: { login: "author" },
    title: "PRIVATE",
    body: "PRIVATE",
  };
}

function pull(number, sha = head, created = 1) {
  return {
    ...issue(100 + number, number),
    created_at: iso(created),
    head: { sha, ref: "PRIVATE" },
    html_url: "https://untrusted.invalid/PRIVATE",
    diff_url: "PRIVATE",
  };
}

test("new PR and repeated head transitions survive duplicate pages, retries, restarts and ack", (t) => {
  const { gh, run, env, calls, fixture: f, path } = project(t);
  run("bind");
  gh("subscribe", f.slug);
  f.time += 10000;
  const historical = pull(6, head, -10);
  const pr = pull(7);
  f.pages["/issues:1"] = { data: [{ ...issue(8), pull_request: {}, state: "open" }] };
  f.pages["/pulls/open:1"] = { data: [historical, pr], next: true };
  f.pages["/pulls/open:2"] = { data: [pr] };
  assert.equal(gh("poll").pending, 1);
  f.time += 60000;
  assert.equal(gh("poll", "--deliver").pending, 1);
  assert.equal(calls("codex").length, 0);
  gh("route");
  const take = () => {
    const { id } = gh("poll", "--deliver").outstanding;
    const items = gh("read", id).flatMap((group) => group.items);
    assert.equal(items.length, 1);
    assert.equal(items[0].number, 7);
    assert.equal(items[0].url, "https://github.com/example/tool/pull/7");
    gh("ack", id);
    return items[0];
  };
  const opened = take();
  assert.equal(opened.kind, "pr-opened");
  assert.equal(opened.author, "author");
  assert.equal(opened.head, head);
  pr.updated_at = iso(65);
  pr.labels = [{ name: "PRIVATE" }];
  assert.equal(gh("poll", "--deliver").pending, 0);

  const next = "b".repeat(40);
  for (const [before, after] of [[head, next], [next, head], [head, next]]) {
    f.time += 60000;
    pr.head.sha = after;
    f.pages["/pulls/open:2"] = { status: 503 };
    assert.throws(() => gh("poll", "--deliver"), /deferred/);
    assert.equal(gh("status").pending, 1);
    f.time += 80000;
    f.pages["/pulls/open:2"] = { data: [pull(7, before)] };
    const update = take();
    assert.equal(update.kind, "pr-head");
    assert.equal(update.before, before);
    assert.equal(update.head, after);
    assert.equal(update.author, undefined);
    f.pages["/pulls/open:2"] = { data: [pr] };
    assert.equal(gh("poll", "--deliver").pending, 0);
  }
  assert.equal(calls("codex").length, 4);
  for (const call of calls("codex")) {
    assert.equal(call[3], env.CODEX_THREAD_ID);
    assert.match(call.at(-1), /初审.*复审/);
  }
  assert.ok(calls("gh").every((args) => args[4] === "--method" && args[5] === "GET"));
  assert.doesNotMatch(JSON.stringify([...calls("codex"), ...calls("notify")]), /PRIVATE|aaaaaaa/);
  assert.ok(!readFileSync(path).includes("PRIVATE"));
});

test("head changes ignore PR authors while comments and reviews respect author filters", (t) => {
  const { gh, run, fixture: f } = project(t);
  run("bind");
  gh("subscribe", f.slug, "--ignore-author", "me", "--ignore-bots");
  gh("route");
  f.time += 10000;
  const users = [{ login: "Me" }, { login: "ci[bot]", type: "Bot" }, { login: "other" }];
  const pr = { ...pull(7), user: users[0] };
  f.pages["/pulls/open:1"] = { data: [pr, { ...pull(8), user: users[1] }] };
  assert.equal(gh("poll").pending, 0);
  f.time += 60000;
  pr.head.sha = "b".repeat(40);
  const api = "https://api.github.com/repos/" + f.slug;
  f.pages["/issues/comments:1"] = {
    data: users.map((user, i) => ({
      ...issue(i + 1),
      user,
      issue_url: api + "/issues/7",
      html_url: `https://github.com/${f.slug}/pull/7#issuecomment-${i + 1}`,
    })),
  };
  f.pages["/pulls/comments:1"] = {
    data: [{ ...issue(5), pull_request_url: api + "/pulls/7", pull_request_review_id: 44 }],
  };
  f.pages["/pulls/7/reviews:1"] = {
    data: [{ ...issue(44), state: "APPROVED", submitted_at: iso(60), commit_id: head }],
  };
  assert.equal(gh("poll", "--deliver").pending, 4);
  f.time += 60000;
  const batch = gh("poll", "--deliver").outstanding;
  const items = gh("read", batch.id).flatMap((group) => group.items);
  assert.deepEqual(items.map((i) => i.kind).sort(), ["line", "pr-comment", "pr-head", "review"]);
  assert.equal(items.find((i) => i.kind === "pr-comment").author, "other");
  assert.equal(items.find((i) => i.kind === "review").current, false);
  gh("ack", batch.id);
  assert.equal(gh("poll", "--deliver").pending, 0);
});

test("upgrading adds a PR baseline without losing previous heads, route, pending or confirmed work", (t) => {
  const { gh, run, fixture: f, path } = project(t);
  run("bind");
  const { baseline } = gh("subscribe", f.slug);
  gh("route");
  f.time += 10000;
  f.pages["/issues:1"] = { data: [issue(1, 11)] };
  gh("poll");
  f.time += 60000;
  const batch = gh("poll", "--deliver").outstanding;
  gh("ack", batch.id);
  f.pages["/issues:1"].data.push(issue(2, 12));
  assert.equal(gh("poll").pending, 1);

  const db = new DatabaseSync(path);
  db.exec(`UPDATE settings SET value=json_remove(value,'$.pullBaseline') WHERE key='subscription'`);
  const insert = db.prepare("INSERT INTO pulls(number,head,active,scan) VALUES(?,?,1,?)");
  insert.run(7, head, start);
  insert.run(8, null, start);
  insert.run(9, "a".repeat(41), start);
  db.close();

  f.time += 60000;
  const prs = [7, 8, 9, 10].map((n) => pull(n));
  f.pages["/pulls/open:1"] = { data: prs };
  const upgraded = gh("poll");
  assert.equal(upgraded.baseline, baseline);
  assert.equal(upgraded.routed, true);
  assert.equal(upgraded.pending, 1);
  assert.throws(() => gh("read", batch.id), /closed/);
  f.time += 60000;
  prs[0].head.sha = "b".repeat(40);
  prs.push(pull(13, head, 150));
  gh("poll");
  assert.deepEqual(
    gh("pending").groups.flatMap((g) => g.items.map((i) => [i.number, i.kind])),
    [[12, "issue"], [7, "pr-head"], [13, "pr-opened"]],
  );
});

test("only adjacent valid heads count, with a fresh baseline after an observed closure", (t) => {
  const { gh, fixture: f } = project(t);
  gh("subscribe", f.slug);
  const pr = pull(7, null);
  f.pages["/pulls/open:1"] = { data: [pr] };
  const next = "b".repeat(40);
  for (const sha of [null, head, [next], "c".repeat(41), "0".repeat(40), null, next]) {
    f.time += 10000;
    pr.head.sha = sha;
    assert.equal(gh("poll").pending, sha === next ? 1 : 0);
  }
  const [event] = gh("pending").groups[0].items;
  assert.equal(event.before, head);
  assert.equal(event.head, next);
  f.time += 10000;
  f.pages["/pulls/open:1"].data = [];
  f.pages["/pulls/closed:1"] = { data: [pull(7, head)] };
  assert.equal(gh("poll").pending, 1);
  f.time += 10000;
  f.pages["/issues:1"] = { data: [{ ...issue(8), pull_request: {}, state: "open" }] };
  f.pages["/pulls/open:1"].data = [pull(7, null)];
  f.pages["/pulls/closed:1"].data = [];
  assert.equal(gh("poll").pending, 1);
  f.time += 10000;
  f.pages["/pulls/open:1"].data = [pr];
  assert.equal(gh("poll").pending, 1);
});

test("a PR moving to an already scanned page retains its last open head", (t) => {
  const { gh, fixture: f } = project(t);
  gh("subscribe", f.slug);
  const pr = pull(7, head, -10);
  const other = pull(8, head, -10);
  f.pages["/pulls/open:1"] = { data: [other], next: true };
  f.pages["/pulls/open:2"] = { data: [pr] };
  assert.equal(gh("poll").pending, 0);
  f.time += 60000;
  f.pages["/pulls/open:2"].data = [other];
  assert.equal(gh("poll").pending, 0);
  f.time += 60000;
  pr.head.sha = "b".repeat(40);
  f.pages["/pulls/open:1"].data = [pr];
  assert.equal(gh("poll").pending, 1);
  const [event] = gh("pending").groups[0].items;
  assert.equal(event.number, 7);
  assert.equal(event.before, head);
  assert.equal(event.head, pr.head.sha);
});

test("explicit GitHub subscription isolates repositories, ignores historical edits, bots and PRs in issues", (t) => {
  const a = project(t),
    b = project(t, "example/other", 18);
  assert.throws(() => a.gh("subscribe", "example/other"), /origin/);
  assert.throws(
    () => a.gh("subscribe", "example/tool", "--host", "attacker.invalid/path"),
    /hostname/,
  );
  assert.equal(a.calls("gh").length, 0);
  for (const p of [a, b]) {
    p.gh("subscribe", p.fixture.slug, "--ignore-bots", "--ignore-author", "me");
    assert.equal(statSync(p.path).mode & 0o777, 0o600);
    p.fixture.time += 3000;
    p.fixture.pages["/issues:1"] = {
      data: [
        issue(1),
        { ...issue(2), created_at: iso(-100) },
        { ...issue(3), user: { login: "ME" } },
        { ...issue(4), user: { type: "Bot" } },
        { ...issue(5, 9), pull_request: {}, state: "open" },
      ],
    };
    assert.equal(p.gh("poll").pending, 1);
    assert.equal(p.gh("poll", "--deliver").pending, 1);
    const preview = p.gh("pending");
    assert.equal(preview.repositoryId, p.fixture.id);
    assert.equal(
      preview.groups[0].items[0].url,
      "https://github.com/" + p.fixture.slug + "/issues/7",
    );
    assert.ok(preview.duplicates >= 1);
    assert.equal(p.calls("codex").length, 0);
    assert.equal(p.calls("notify").length, 0);
    assert.doesNotMatch(p.git("status", "--porcelain", "-uall"), /workmux-callback/);
    assert.ok(!readFileSync(p.path).includes("PRIVATE"));
    for (const [, ...args] of p.calls("gh")) {
      assert.deepEqual(args.slice(0, 6), [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        "--include",
      ]);
      assert.ok(args.at(-1).startsWith("repos/" + p.fixture.slug));
    }
  }
  a.fixture.id = 99;
  assert.throws(() => a.gh("poll"), /paused/);
  assert.equal(a.gh("status").status, "paused");
  assert.equal(b.gh("status").status, "active");
});

test("page failure retains watermark, resumes same-second events, honors backoff and pause", (t) => {
  const { gh, fixture: f, calls } = project(t);
  gh("subscribe", f.slug);
  f.time += 10000;
  f.pages["/issues:1"] = { data: [issue(1)], next: true };
  f.pages["/issues:2"] = { status: 503 };
  assert.throws(() => gh("poll"), /deferred/);
  assert.equal(gh("status").pending, 1);
  assert.equal(gh("poll").requests, 0);
  f.time += 80000;
  f.pages["/issues:2"] = { data: [issue(2, 8), issue(1)] };
  assert.equal(gh("poll").pending, 2);
  const urls = calls("gh")
    .map((c) => c.at(-1))
    .filter((s) => s.includes("/issues?"));
  assert.equal(urls[1], urls[2]);
  assert.match(urls[1], /page=2&/);
  assert.ok(urls.every((x) => !x.includes("untrusted")));
  for (const [reply, wait] of [
    [{ status: 429, headers: ["Retry-After: 120"] }, 120000],
    [
      {
        status: 403,
        headers: ["X-RateLimit-Remaining: 0", "X-RateLimit-Reset: " + (f.time / 1000 + 240)],
      },
      120000,
    ],
    [{ offline: true }, 60000],
  ]) {
    f.pages["/issues:1"] = reply;
    assert.throws(() => gh("poll"), /deferred/);
    const until = Date.parse(gh("status").retryAfter);
    assert.ok(until - f.time >= wait);
    f.time = until - 1;
    assert.equal(gh("poll").requests, 0);
    f.time = until;
  }
  f.pages["/issues:1"] = { status: 403 };
  assert.throws(() => gh("poll"), /paused/);
  assert.throws(() => gh("poll"), /paused/);
  gh("resume");
  f.pages = {};
  assert.equal(gh("poll").pending, 2);
  gh("pause");
  const n = calls("gh").length;
  assert.throws(() => gh("poll"), /paused/);
  gh("unsubscribe");
  assert.throws(() => gh("poll"), /inactive/);
  assert.equal(calls("gh").length, n);
  assert.equal(gh("pending").pending, 2);
});

test("304 with exhausted quota stops before the next endpoint and persists reset", (t) => {
  const { gh, fixture: f, calls } = project(t);
  gh("subscribe", f.slug);
  f.pages["/pulls/open:1"] = { headers: ['ETag: "open"'] };
  gh("poll");
  const reset = f.time / 1000 + 500;
  f.pages["/pulls/open:1"] = {
    status: 304,
    headers: ["X-RateLimit-Remaining: 0", "X-RateLimit-Reset: " + reset],
  };
  assert.equal(Date.parse(gh("poll").retryAfter), reset * 1000);
  assert.ok(calls("gh").at(-1).includes('If-None-Match: "open"'));
  f.time = reset * 1000 - 1;
  assert.equal(gh("poll").requests, 0);
});

test("origin changes and authentication failures pause collection and fail the watcher", (t) => {
  const { gh, fixture: f, calls, git } = project(t);
  gh("subscribe", f.slug);
  git("remote", "set-url", "origin", "git@github.com:example/other.git");
  assert.throws(() => gh("poll"), /paused/);
  assert.equal(calls("gh").length, 1);
  assert.equal(gh("status").status, "paused");
  git("remote", "set-url", "origin", "git@github.com:" + f.slug + ".git");
  gh("resume");
  f.pages[":1"] = { status: 401 };
  assert.throws(() => gh("watch", "--deliver"), /paused/);
  assert.equal(gh("status").status, "paused");
  assert.equal(calls("codex").length, 0);
});

test("draft lines stay hidden across pages and restarts without holding unrelated replies", (t) => {
  const { gh, run, fixture: f, calls } = project(t);
  run("bind");
  gh("subscribe", f.slug);
  gh("route");
  f.time += 10000;
  f.pages["/pulls/comments:1"] = {
    data: [44, 45].map((id) => ({
      ...issue(id),
      pull_request_review_id: id,
      pull_request_url: "https://api.github.com/repos/" + f.slug + "/pulls/7",
      in_reply_to_id: id === 45 ? 9 : null,
    })),
  };
  const page = "/pulls/7/reviews:";
  f.pages[page + 1] = {
    data: [{ id: 45, state: "COMMENTED", submitted_at: iso(-10) }],
    next: true,
  };
  f.pages[page + 2] = { data: [{ id: 44, state: "PENDING", submitted_at: null }] };
  assert.equal(gh("poll", "--deliver").pending, 0);
  f.time += 60000;
  f.pages[page + 2].data.push({ id: 46, state: "CHANGES_REQUESTED", submitted_at: iso(60) });
  f.pages["/pulls/comments:1"].data.push({
    ...issue(46),
    pull_request_url: "https://api.github.com/repos/" + f.slug + "/pulls/7",
    pull_request_review_id: 46,
  });
  const reply = gh("poll", "--deliver").outstanding;
  const delivered = gh("read", reply.id);
  assert.deepEqual(
    delivered.map((g) => g.review),
    [46, 45],
  );
  assert.equal(delivered[0].items.length, 2);
  gh("ack", reply.id);
  f.pages[page + 1] = { data: [], headers: ['ETag: "draft"'] };
  for (const status of [200, 304]) {
    f.time += 60000;
    f.pages[page + 1].status = status;
    assert.equal(gh("poll", "--deliver").pending, 0);
    assert.deepEqual(gh("pending").groups, []);
    assert.equal(calls("codex").length, 1);
  }
  f.pages[page + 1] = { data: [{ id: 44, state: "CHANGES_REQUESTED", submitted_at: iso(180) }] };
  f.time += 60000;
  const submitted = gh("poll", "--deliver").outstanding;
  const groups = gh("read", submitted.id);
  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0].items.map((i) => i.kind),
    ["line", "review"],
  );
  assert.equal(calls("codex").length, 2);
});

test("unfinished reviews on closed PRs resume after the seven-day window", (t) => {
  const { gh, run, fixture: f, calls } = project(t);
  run("bind");
  gh("subscribe", f.slug);
  gh("route");
  f.time += 10000;
  f.pages["/pulls/closed:1"] = { data: [{ number: 7, updated_at: iso(5) }] };
  f.pages["/pulls/7/reviews:1"] = {
    data: [{ id: 44, state: "CHANGES_REQUESTED", submitted_at: iso(3) }],
    next: true,
  };
  assert.equal(gh("poll", "--deliver").pending, 1);
  assert.equal(calls("codex").length, 0);
  f.time += 8 * 86400000;
  const batch = gh("poll", "--deliver").outstanding;
  assert.match(calls("gh").at(-1).at(-1), /pulls\/7\/reviews\?.*page=2/);
  assert.equal(gh("read", batch.id)[0].review, 44);
  gh("ack", batch.id);
  assert.equal(gh("poll", "--deliver").requests, 6);
  assert.equal(calls("codex").length, 1);
});

test("review with three inline comments produces one read-only group with four links, never executes text", (t) => {
  const { run, gh, fixture: f, env, calls, path } = project(t);
  const thread = env.CODEX_THREAD_ID;
  run("bind");
  gh("subscribe", f.slug);
  gh("route");
  f.time += 10000;
  const api = "https://api.github.com/repos/" + f.slug;
  f.pages["/pulls/open:1"] = { data: [{ number: 7, updated_at: iso(1), head: { sha: head } }] };
  f.pages["/pulls/comments:1"] = {
    data: ["src/app.js", "PRIVATE\u001b[31m", "password: PRIVATE"].map((path, i) => ({
      ...issue(i + 10),
      pull_request_url: api + "/pulls/7",
      pull_request_review_id: 44,
      path,
      line: 8,
      commit_id: i ? head : "b".repeat(40),
      in_reply_to_id: i ? 10 : null,
    })),
  };
  f.pages["/pulls/7/reviews:1"] = {
    data: [
      { id: 44, submitted_at: iso(3), state: "CHANGES_REQUESTED", body: "PRIVATE; --choose 1" },
    ],
  };
  const first = gh("poll", "--deliver");
  assert.equal(first.outstanding.status, "queued");
  const id = first.outstanding.id;
  assert.equal(gh("poll", "--deliver").outstanding.id, id);
  assert.equal(calls("codex").length, 1);
  assert.equal(calls("notify").length, 1);
  assert.deepEqual(calls("codex")[0].slice(1, -1), [
    "queue",
    "--thread",
    thread,
    "--resume",
    "--message",
  ]);
  assert.doesNotMatch(
    JSON.stringify([...calls("codex"), ...calls("notify")]),
    /PRIVATE|--choose|app\.js/,
  );
  assert.equal(readFileSync(path).includes("PRIVATE"), false);
  env.CODEX_THREAD_ID = randomUUID();
  assert.throws(() => gh("read", id), /Wrong/);
  assert.throws(() => gh("ack", id), /Wrong/);
  env.CODEX_THREAD_ID = thread;
  const groups = gh("read", id);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].state, "CHANGES_REQUESTED");
  assert.equal(new Set(groups[0].items.map((i) => i.url)).size, 4);
  assert.equal(groups[0].items[0].current, false);
  assert.equal(groups[0].items[1].current, true);
  assert.equal(groups[0].items[1].replyTo, 10);
  assert.equal(groups[0].items[1].path, undefined);
  assert.throws(() => gh("ack", id, "--choose", "1"), /workmux-callback/);
  assert.deepEqual(gh("ack", id), { confirmed: true });
  assert.throws(() => gh("read", id), /closed/);
  assert.equal(gh("poll", "--deliver").pending, 0);
  assert.equal(calls("codex").length, 1);
});

test("unchanged open PR is rechecked for standalone reviews, draft submission and both comment kinds", (t) => {
  const { gh, fixture: f, calls } = project(t);
  gh("subscribe", f.slug);
  f.time += 5000;
  f.pages["/pulls/open:1"] = { data: [{ number: 7, updated_at: iso(-20), head: { sha: head } }] };
  const reviews = "/pulls/7/reviews:1";
  f.pages[reviews] = { data: [{ id: 44, state: "PENDING" }], headers: ['ETag: "sample"'] };
  assert.equal(gh("poll").pending, 0);
  f.time += 60000;
  f.pages[reviews] = { status: 304 };
  assert.equal(gh("poll").pending, 0);
  assert.ok(calls("gh").some((c) => c.includes('If-None-Match: "sample"')));
  f.time += 60000;
  f.pages[reviews] = { data: [{ id: 44, state: "APPROVED", submitted_at: iso(80) }] };
  f.pages["/issues/comments:1"] = {
    data: ["issues", "pull"].map((kind, i) => ({
      ...issue(60 + i),
      issue_url: `https://api.github.com/repos/${f.slug}/issues/${8 + i}`,
      html_url: `https://github.com/${f.slug}/${kind}/${8 + i}#issuecomment-${60 + i}`,
    })),
  };
  assert.equal(gh("poll").pending, 3);
  assert.deepEqual(
    gh("pending")
      .groups.flatMap((g) => g.items.map((i) => i.kind))
      .sort(),
    ["comment", "pr-comment", "review"],
  );
});

test("uncertain delivery survives restart, requires reconciliation and a confirmed replacement route", (t) => {
  const { run, gh, fixture: f, calls, env, path } = project(t);
  run("bind");
  gh("subscribe", f.slug);
  gh("route");
  f.time += 10000;
  f.pages["/issues:1"] = { data: [issue(1)] };
  assert.equal(gh("poll", "--deliver").pending, 1);
  f.time += 31000;
  f.queueFailure = true;
  const flight = gh("poll", "--deliver").outstanding;
  assert.equal(flight.status, "unknown");
  const db = new DatabaseSync(path);
  db.exec("UPDATE batches SET status='sending'");
  db.close();
  assert.equal(gh("poll", "--deliver").outstanding.status, "unknown");
  assert.equal(calls("codex").length, 1);
  env.CODEX_THREAD_ID = randomUUID();
  run("rebind");
  assert.equal(gh("status").routed, false);
  assert.throws(() => gh("retry", flight.id), /Inactive/);
  gh("route");
  assert.throws(() => gh("read", flight.id), /Wrong/);
  gh("retry", flight.id);
  f.queueFailure = false;
  f.warning = true;
  assert.equal(gh("poll", "--deliver").outstanding.status, "unconfirmed");
  gh("poll", "--deliver");
  assert.equal(calls("codex").length, 2);
  assert.equal(calls("codex")[1][3], env.CODEX_THREAD_ID);
});

test("GitHub database cannot follow symlinks or load tracked state", (t) => {
  const { gh, fixture: f, path, home, git } = project(t);
  gh("subscribe", f.slug);
  rmSync(path);
  symlinkSync(join(home, "input"), path);
  assert.throws(() => gh("pending"), /private/);
  rmSync(path);
  writeFileSync(path, "", { mode: 0o600 });
  git("add", "-f", "--", path);
  assert.throws(() => gh("subscribe", f.slug), /tracked/);
});

test("bounded pagination and review rotation let unrelated events advance while a large PR is incomplete", (t) => {
  const { gh, run, calls, fixture: f } = project(t);
  run("bind");
  gh("subscribe", f.slug);
  gh("route");
  f.time += 20000;
  f.pages["/pulls/open:1"] = {
    data: Array.from({ length: 14 }, (_, i) => ({
      number: i + 1,
      updated_at: iso(-60),
      head: { sha: head },
    })),
  };
  f.pages["/issues:1"] = { data: [issue(100, 20)] };
  f.pages["/pulls/1/reviews:1"] = {
    data: [{ id: 1, state: "COMMENTED", submitted_at: iso(10) }],
    next: true,
  };
  for (let page = 2; page <= 5; page++)
    f.pages["/pulls/1/reviews:" + page] = { data: [], next: true };
  f.pages["/pulls/14/reviews:1"] = { data: [{ id: 14, state: "APPROVED", submitted_at: iso(15) }] };
  assert.ok(gh("poll").requests <= 29);
  assert.equal(gh("pending").pending, 2);
  f.time += 60000;
  const second = gh("poll", "--deliver");
  assert.ok(second.requests <= 29);
  assert.equal(second.pending, 2);
  assert.deepEqual(
    gh("read", second.outstanding.id).map((g) => g.number),
    [20],
  );
  assert.ok(calls("gh").some((args) => args.at(-1).includes("/pulls/14/reviews?")));
  gh("ack", second.outstanding.id);
  f.time += 60000;
  gh("poll", "--deliver");
  assert.equal(calls("codex").length, 2);
  const audience = gh("pending");
  assert.equal(audience.inFlight.length, 1);
  assert.equal(audience.inFlight[0].number, 14);
  assert.equal(audience.groups[0].number, 1);
});

test("invalid coordinator holds delivery without blocking collection, including recent closed reviews", (t) => {
  const { home, gh, run, calls, fixture: f } = project(t);
  run("bind");
  gh("subscribe", f.slug);
  gh("route");
  const binding = join(home, ".local/workmux-callback/coordinator.json");
  const original = readFileSync(binding);
  writeFileSync(binding, "not JSON");
  f.time += 90000;
  f.pages["/pulls/closed:1"] = { data: [{ number: 31, updated_at: iso(35), head: { sha: head } }] };
  f.pages["/pulls/31/reviews:1"] = {
    data: [{ id: 51, state: "CHANGES_REQUESTED", submitted_at: iso(12) }],
  };
  const held = gh("poll", "--deliver");
  assert.equal(held.routed, false);
  assert.equal(held.pending, 1);
  assert.equal(calls("codex").length, 0);
  writeFileSync(binding, original);
  const active = gh("poll", "--deliver");
  assert.equal(active.routed, true);
  assert.equal(calls("codex").length, 1);
  gh("ack", active.outstanding.id);
  f.time += 31 * 86400000;
  assert.equal(gh("poll").pending, 0);
  assert.equal(calls("codex").length, 1);
});

test(
  "one foreground poller per checkout, pause stops the loop without new requests",
  { timeout: 12000 },
  async (t) => {
    const { gh, home, env, calls } = project(t);
    gh("subscribe", "example/tool");
    const watcher = spawn(process.execPath, [cli, "github", "watch"], {
      cwd: home,
      env,
      stdio: "pipe",
    });
    t.after(() => {
      if (watcher.exitCode === null) watcher.kill();
    });
    const finished = once(watcher, "exit");
    const ready = await Promise.race([once(watcher.stdout, "data"), finished]);
    assert.equal(JSON.parse(ready[0].toString()).requests, 6);
    assert.throws(() => gh("poll"), /already running/);
    const before = calls("gh").length;
    gh("pause");
    assert.equal((await finished)[0], 0);
    assert.equal(calls("gh").length, before);
    assert.equal(calls("codex").length, 0);
  },
);
