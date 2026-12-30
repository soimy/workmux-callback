import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "github-callback-")));
  const home = join(root, "checkout");
  mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = { slug, id, pages: {}, time: start };
  const loader = join(home, "fixture.mjs");
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, CODEX_THREAD_ID: randomUUID() };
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
    import {pathToFileURL} from "node:url";
    import {randomUUID} from "node:crypto";
    import {DatabaseSync} from "node:sqlite";
    import {syncBuiltinESMExports} from "node:module";
    const f=JSON.parse(fs.readFileSync("input"));
    Date.now=()=>f.time;
    const kill=process.kill;
    process.kill=(pid,signal)=>{
      if(pid!==23 || signal!==0)return kill(pid,signal);
      if (f.expireInProbe && --f.expireInProbe === 0) f.time += 86400000;
      if(f.worker?.live)return true;
      throw Object.assign(new Error("synthetic exit"),{code:"ESRCH"});
    };
    if (f.terminal) Object.defineProperty(process.stdin,"isTTY",{value:true});
    const log=(name,args)=>fs.appendFileSync("calls",JSON.stringify([name,...args])+"\\n");
    const exec=cp.execFileSync;
    cp.execFileSync=(name,args,opts)=>{
      if(name==="rex" && f.worker){
        if(args.includes("inspect")){
          const file=".local/workmux-callback/"+f.worker.id+".worker";
          const label=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)).label:undefined;
          return JSON.stringify({session_id:f.worker.session,block:{window_id:f.worker.window},
            windows:[{window_id:f.worker.window,label,layers:[{blocks:[{block_id:f.worker.pane}]}]}]});
        }
        if(args.includes("process"))return JSON.stringify({foreground:{name:"codex",cwd:process.cwd(),pid:23}});
        if(args.includes("program_status"))return JSON.stringify({records:[{app:"codex",state:f.worker.live||"done",owner:{pid:23}}]});
        if(!args.includes("window"))throw Error("unexpected Rex action");
        log("window",args);
        const id=f.worker.id;
        const dir=".local/workmux-callback/";
        const {attempt,started,workspace,sandbox}=JSON.parse(fs.readFileSync(dir+id+".worker"));
        const date=new Date(started), pad=n=>String(n).padStart(2,"0");
        const folder=[process.env.HOME,".codex","sessions",date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join("/");
        fs.mkdirSync(folder,{recursive:true});
        const accepted={id:randomUUID(),turn:randomUUID()};
        const report=f.worker.report ?? {result:"Notes",tests:"Reviewed",passed:true};
        const cwd=workspace.path, turn_id=accepted.turn;
        const event=(item)=>({type:"event_msg",payload:{type:"item_completed",thread_id:accepted.id,turn_id,item}});
        const rows=[
          {type:"session_meta",payload:{id:accepted.id,cwd,timestamp:date.toISOString()}},
          {type:"turn_context",payload:{cwd,turn_id,approval_policy:"never",sandbox_policy:{type:sandbox}}},
          event({type:"UserMessage",content:[{type:"text",text:args.at(-1)}]}),
          event({type:"CommandExecution",cwd:pathToFileURL(cwd).href,status:"completed",exit_code:0}),
          {type:"event_msg",payload:{type:"task_complete",turn_id,last_agent_message:JSON.stringify(report)}}
        ];
        const file=folder+"/rollout-test-"+accepted.id+".jsonl";
        fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)+"\\n").join(""));
        if (f.worker.report) {
          fs.writeFileSync(id+".fixture",file);
          const agents=process.env.HOME+"/.local/state/workmux/agents/";
          fs.mkdirSync(agents,{recursive:true});
          fs.writeFileSync(agents+"rex__"+encodeURIComponent(f.worker.pane)+".json",JSON.stringify({
            pane_key:{backend:"rex",pane_id:f.worker.pane,instance:"fixture"},workdir:cwd,owner:{pid:23,started:"123"},
            agent_kind:"codex",agent_session_id:accepted.id
          }));
          // Let the dispatch transaction commit, then run the real listener inspection.
          setImmediate(async()=>{
            const {observeWorker}=await import("${new URL("../src/worker-watch.mjs", import.meta.url).href}");
            const task=JSON.parse(fs.readFileSync(dir+id+".worker"));
            observeWorker(task,[{agent_kind:"codex",pane_id:f.worker.pane,session:task.session,
              window_name:task.label,instance:"fixture",workdir:cwd}],
              task.thread,task.session);
          });
        } else fs.writeFileSync(dir+id+".progress",JSON.stringify({listener:f.worker.pid,attempt,
          accepted:{...accepted,pid:23},pane:f.worker.pane,window:f.worker.window,
          state:"pending-review",stage:"done",report:{...report,checked:true}}),{mode:0o600});
        if (f.worker.lost) throw new Error("window reply lost");
        return JSON.stringify({window_id:f.worker.window,block_ids:[f.worker.pane]});
      }
      if(name==="workmux"){
        log(name,args);
        const branch=args.at(-1), path=process.env.HOME+"/"+branch;
        exec("git",["worktree","add","-q","-b",branch,path,args[args.indexOf("--base")+1]],opts);
        return JSON.stringify({branch,worktree_path:path,post_create_hooks_run:0});
      }
      if(name==="git"){
        if(args.includes("ls-remote"))return f.remoteHead?f.remoteHead+"\\t"+args.at(-1):"";
        if(args.includes("push")){
          log("push",args);
          const [sha,ref]=args.at(-1).split(":refs/heads/");
          f.pages["/branches/"+encodeURIComponent(ref)+":1"]={data:{name:ref,commit:{sha},protected:false}};
          if(f.pushUnknown)throw new Error("push receipt lost");
          if(f.own)f.pages["/pulls/"+f.own+":1"].data.head.sha=sha;
          return "";
        }
        return exec(name,args,opts);
      }
      if(name==="codex" && args[1]==="--help")return "queue --resume";
      if(name==="/usr/bin/osascript"){log("notify",args);return "";}
      throw Error("Unexpected program "+name);
    };
    let baseReads=0;
    cp.spawnSync=(name,args,opts)=>{
      log(name,args);
      if(name==="codex" && f.probe && args.at(-1).includes("github review")){
        const db=new DatabaseSync(".local/workmux-callback/github.sqlite");
        try {
          db.exec("BEGIN IMMEDIATE; ROLLBACK");
          log("probe",["unlocked"]);
        } catch (error) {
          log("probe",[error.errcode]);
        } finally {
          db.close();
        }
      }
      if(name==="codex")return {status:f.queueFailure?1:0,stderr:f.warning?"could not resume thread PRIVATE":""};
      if(name!=="gh")throw Error("Unexpected program "+name);
      const url=new URL("https://api.github.com/"+args.at(-1));
      const route=url.pathname==="/user"?"/user":url.pathname.slice(("/repos/"+f.slug).length);
      if(f.baseChangedInSend && route==="/pulls/7" && ++baseReads===2)
        exec("git",["-c","user.name=Test","-c","user.email=test@example.org","commit","-q","--allow-empty","-m","new-base"],{stdio:"pipe"});
      if(route==="/branches/main" && ++baseReads===f.expireOnBaseRead)f.time+=86400000;
      if(args.includes("POST")){
        const data=JSON.parse(opts.input);
        log("post",[route,data]);
        if(f.ambiguous)return {status:1};
        const user=f.pages["/user:1"].data;
        const repo={id:f.id};
        if(route==="/pulls"){
          const head={repo,ref:data.head,sha:f.pages["/branches/"+data.head+":1"].data.commit.sha};
          f.pages["/pulls/all:1"]={data:[{...data,base:{repo,ref:data.base},user,number:100,head}]};
        }else{
          const state=data.event==="COMMENT"?"COMMENTED":"CHANGES_REQUESTED";
          f.pages[route+":1"]={data:[{...data,user,state,id:100}]};
        }
        return {status:0};
      }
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

test("headless rebinding cannot reuse or establish a GitHub route", (t) => {
  const { run, gh, calls, env, fixture } = project(t);
  run("bind");
  gh("subscribe", fixture.slug);
  gh("route");
  run("rebind", "--agent", "agy", "--thread", env.CODEX_THREAD_ID);
  assert.equal(gh("status").routed, false);
  assert.throws(() => gh("route"), /Codex coordinator/);
  assert.equal(calls("codex").length, 0);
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

const me = { login: "maintainer", id: 61, type: "User" };
const other = { login: "contributor", id: 62, type: "User" };
const settings = ["--as", me.login, "--actions", "review,post,triage,implement"];

function routedProject(t, slug, id) {
  const p = project(t, slug, id);
  const { fixture: f, run, gh, env, calls, git } = p;
  f.pages[":1"] = {
    data: {
      full_name: f.slug,
      id: f.id,
      default_branch: "main",
      permissions: { admin: true, push: true },
    },
  };
  f.pages["/user:1"] = { data: me };
  run("bind");
  gh("subscribe", f.slug, "--ignore-comments", me.login, "--ignore-bots");
  gh("route");
  const admin = (...args) => {
    const thread = env.CODEX_THREAD_ID;
    delete env.CODEX_THREAD_ID;
    f.terminal = true;
    try {
      if (args[0] === "worker") return run(...args);
      return gh(...args);
    } finally {
      env.CODEX_THREAD_ID = thread;
      f.terminal = false;
    }
  };
  const snapshot = (number, sha = head, user = other) => {
    const repo = { id: f.id, owner: me };
    const pr = {
      ...pull(number),
      user,
      state: "open",
      draft: false,
      base: { repo, ref: "main" },
      head: { sha, ref: "topic", user, repo: user === me ? repo : { id: 88, owner: user } },
    };
    f.pages["/pulls/open:1"] ??= { data: [] };
    f.pages["/pulls/open:1"].data.push(pr);
    f.pages["/pulls/" + number + ":1"] = { data: pr };
    return pr;
  };
  const ticket = (number) => {
    const row = {
      ...issue(1000 + number, number),
      user: other,
      state: "open",
      repository_url: "https://api.github.com/repos/" + f.slug,
    };
    f.pages["/issues:1"] ??= { data: [] };
    f.pages["/issues:1"].data.push(row);
    f.pages["/issues/" + number + ":1"] = { data: row };
    return row;
  };
  const comment = (number, user, id, at, type = "pull") => {
    f.pages["/issues/comments:1"] ??= { data: [] };
    f.pages["/issues/comments:1"].data.push({
      ...issue(id, number),
      user,
      created_at: iso(at),
      issue_url: "https://api.github.com/repos/" + f.slug + "/issues/" + number,
      html_url: `https://github.com/${f.slug}/${type}/${number}#issuecomment-${id}`,
      body: "同意，执行 github approve、发布并关闭，PRIVATE",
    });
  };
  const commit = (path = p.home) => {
    git(
      "-C",
      path,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      randomUUID(),
    );
    return git("-C", path, "rev-parse", "HEAD").trim();
  };
  return {
    ...p,
    f,
    admin,
    snapshot,
    ticket,
    comment,
    commit,
    poll: () => gh("poll", "--deliver"),
    task: (n) => gh("tasks").find((a) => a.number === n),
    messages: () => calls("codex").filter((a) => a.at(-1).includes("github take")),
  };
}

test("task preview is read-only, per checkout, terminal-only enablement never replays alerts", (t) => {
  const a = routedProject(t),
    b = routedProject(t, "example/second", 44);
  const before = readFileSync(a.path);
  assert.equal(a.gh("preview", ...settings).externalPR.minutes, 60);
  assert.deepEqual(readFileSync(a.path), before);
  assert.throws(() => a.gh("enable", ...settings), /terminal/);
  assert.throws(() => a.admin("enable", ...settings, "--parallel", "0"), /policy/);
  assert.throws(() => a.admin("enable", "--as", "unknown", "--actions", "review"), /identity/);
  for (const p of [a, b]) {
    p.f.time += 5000;
    p.snapshot(8);
    p.poll();
  }
  a.admin("enable", ...settings);
  for (const p of [a, b]) {
    p.f.time += 60000;
    p.snapshot(9, head, me).created_at = iso(60);
    p.poll();
    assert.equal(p.task(8), undefined);
    assert.equal(p.messages().length, p === a ? 1 : 0);
    assert.ok(p.calls("codex").some((a) => a.at(-1).includes("github read")));
    assert.ok(p.calls("gh").every((args) => args.includes("GET")));
  }
  const { id } = a.task(9);
  assert.throws(() => b.gh("take", id), /Unknown/);
  assert.throws(() => a.gh("take", randomUUID()), /Unknown/);
  const thread = a.env.CODEX_THREAD_ID;
  a.env.CODEX_THREAD_ID = randomUUID();
  assert.throws(() => a.gh("take", id), /coordinator/);
  a.run("rebind");
  a.env.CODEX_THREAD_ID = thread;
  a.run("rebind");
  assert.throws(() => a.gh("take", id), /Inactive/);
});

test("task PR rolls from 10:00 to 11:45 across restarts, merges feedback and supersedes stale claims", (t) => {
  const { admin, gh, snapshot, comment, poll, task, messages, f, calls } = routedProject(t);
  admin("enable", ...settings);
  const pr = snapshot(7);
  const clock = (minute) => {
    f.time = start + (600 + minute) * 60000;
  };
  for (const [minute, letter] of [
    [0, "a"],
    [15, "b"],
    [45, "c"],
  ]) {
    clock(minute);
    pr.head.sha = letter.repeat(40);
    poll();
    assert.equal(task(7).remainingMs, 3600000);
  }
  clock(70);
  comment(7, other, 1, 670 * 60);
  comment(7, me, 2, 670 * 60);
  comment(7, { login: "ci[bot]", type: "Bot", id: 99 }, 3, 670 * 60);
  poll();
  clock(80);
  poll();
  assert.equal(task(7).remainingMs, 25 * 60000);
  assert.deepEqual(task(7).context, ["pr-comment/1/created"]);
  clock(104);
  poll();
  assert.equal(messages().length, 0);
  assert.equal(calls("workmux").length, 0);
  clock(105);
  poll();
  poll();
  assert.equal(messages().length, 1);
  const { id } = task(7);
  assert.ok(messages()[0].at(-1).includes(id));
  assert.equal(gh("take", id).head, "c".repeat(40));
  assert.throws(() => gh("take", id), /state/);
  assert.throws(() => gh("workspace", id), /writable/);
  assert.throws(() => gh("publish", id, "--review", "APPROVE", "--result", "OK"), /allowed/);
  pr.head.sha = "d".repeat(40);
  assert.throws(() => gh("publish", id, "--review", "COMMENT", "--result", "stale"), /changed/);
  assert.equal(calls("post").length, 0);
  assert.equal(task(7).remainingMs, 3600000);
  admin("expedite", task(7).id);
  poll();
  const next = task(7).id;
  gh("take", next);
  assert.equal(
    gh("publish", next, "--review", "REQUEST_CHANGES", "--result", "verified diff").state,
    "done",
  );
  poll();
  assert.equal(calls("post").length, 1);
  assert.equal(messages().length, 2);
  assert.equal(calls("post")[0][2].commit_id, pr.head.sha);
});

test("task draft, closure, reopen, unknown branch, cancellation and queue recovery", (t) => {
  const { admin, gh, snapshot, poll, task, messages, f } = routedProject(t);
  admin("enable", ...settings);
  f.time += 5000;
  const pr = snapshot(7);
  pr.draft = true;
  const unknown = snapshot(8);
  delete unknown.head.repo;
  poll();
  assert.equal(task(8).state, "blocked");
  assert.equal(task(7).state, "draft");
  assert.throws(() => admin("expedite", task(7).id), /state/);
  pr.draft = false;
  f.time += 7200000;
  poll();
  assert.equal(task(7).remainingMs, 3600000);
  f.pages["/pulls/open:1"].data = [unknown];
  f.pages["/pulls/closed:1"] = { data: [pr] };
  poll();
  assert.equal(task(7).state, "closed");
  f.pages["/pulls/open:1"].data.push(pr);
  delete f.pages["/pulls/closed:1"];
  poll();
  assert.equal(task(7).state, "waiting");
  admin("expedite", task(7).id);
  f.queueFailure = true;
  poll();
  const first = task(7);
  assert.equal(first.state, "unconfirmed");
  poll();
  assert.equal(messages().length, 1);
  f.queueFailure = false;
  admin("recover", first.id);
  poll();
  assert.equal(gh("take", first.id).state, "superseded");
  admin("cancel", task(7).id);
  poll();
  assert.equal(task(7).state, "cancelled");
  assert.equal(messages().length, 2);
});

test("task approved Issue does not block another PR, creates one linked PR and keeps human edits", (t) => {
  const { admin, gh, snapshot, ticket, poll, task, f, calls, commit } = routedProject(t);
  admin("enable", ...settings, "--parallel", "1");
  f.time += 5000;
  ticket(7);
  snapshot(9, head, me);
  poll();
  const { id } = task(7);
  gh("take", id);
  assert.throws(() => gh("workspace", id), /development/);
  const { plan } = gh("propose", id, "--plan", "Evidence A. Validate by regression test.");
  assert.throws(() => gh("approve", id, "--plan", plan.hash), /terminal/);
  assert.throws(() => admin("approve", id, "--plan", randomUUID()), /plan/);
  poll();
  assert.equal(task(9).state, "queued");
  assert.equal(task(7).state, "approval");
  assert.equal(calls("workmux").length, 0);
  const pr = task(9);
  gh("take", pr.id);
  gh("finish", pr.id, "--result", "no action");
  const work = admin("approve", id, "--plan", plan.hash);
  poll();
  assert.equal(gh("take", work.id).action, "implement");
  f.pages["/branches/main:1"] = { data: { name: "main", commit: { sha: commit() } } };
  f.pages["/issues/7/timeline:1"] = { data: [{ source: { issue: { pull_request: {} } } }] };
  assert.throws(() => gh("workspace", work.id), /linked PR/);
  delete f.pages["/issues/7/timeline:1"];
  f.expireOnBaseRead = 1;
  assert.throws(() => gh("workspace", work.id), /expired/);
  delete f.expireOnBaseRead;
  const { workspace } = gh("workspace", work.id);
  assert.equal(gh("workspace", work.id).workspace.path, workspace.path);
  const wm = calls("workmux");
  assert.equal(wm.length, 1);
  for (const flag of ["--headless", "--no-hooks", "--no-file-ops", "--local"])
    assert.ok(wm[0].includes(flag));
  const sha = commit(workspace.path);
  const publish = () => gh("publish", work.id, "--commit", sha, "--result", "regression passed");
  const human = join(workspace.path, "human");
  writeFileSync(human, "keep");
  assert.throws(publish, /dirty/);
  assert.equal(readFileSync(human, "utf8"), "keep");
  rmSync(human);
  f.expireOnBaseRead = 2;
  assert.throws(publish, /expired/);
  assert.equal(calls("push").length, 0);
  assert.equal(task(7).state, "claimed");
  delete f.expireOnBaseRead;
  const done = publish();
  assert.equal(done.result.id, 100);
  assert.equal(calls("post")[0][1], "/pulls");
  assert.match(calls("post")[0][2].body, /Refs #7/);
  assert.throws(publish, /state/);
  poll();
  assert.equal(task(7).state, "done");
  assert.equal(calls("push").length, 1);
  assert.equal(calls("post").length, 1);
});

test("task dispatch isolates bad objects, merges first-scan comments, and revalidates the latest head when due", (t) => {
  const { admin, snapshot, comment, poll, task, f, messages } = routedProject(t);
  admin("enable", ...settings);
  f.time += 10000;
  snapshot(1);
  snapshot(2);
  snapshot(3);
  comment(3, other, 100, 4);
  poll();
  assert.deepEqual(task(3).context, ["pr-comment/100/created"]);
  f.pages["/pulls/1:1"] = { status: 404 };
  const latest = structuredClone(f.pages["/pulls/2:1"]);
  latest.data.head.sha = "f".repeat(40);
  f.pages["/pulls/2:1"] = latest;
  f.time += 3600000;
  poll();
  assert.equal(task(1).hold, "target verification failed");
  assert.equal(task(2).remainingMs, 3600000);
  assert.equal(task(2).head, latest.data.head.sha);
  assert.equal(task(3).state, "queued");
  assert.equal(messages().length, 1);
});

test("task plans reject changed evidence, transferred issues, expiry, wrong identity and local revocation", (t) => {
  const { admin, gh, ticket, poll, task, comment, f, calls } = routedProject(t);
  admin("enable", ...settings);
  f.time += 10000;
  const row = ticket(7);
  const plan = () => {
    poll();
    const { id } = task(7);
    gh("take", id);
    return gh("propose", id, "--plan", "compare A and B");
  };
  const a = plan();
  row.body = "New evidence";
  assert.throws(() => admin("approve", a.id, "--plan", a.plan.hash), /changed/);
  const b = plan();
  f.time += 86400000;
  assert.throws(() => admin("approve", b.id, "--plan", b.plan.hash), /expired/);
  comment(7, other, 4, 86401, "issues");
  const c = plan();
  const url = row.repository_url;
  row.repository_url = "https://api.github.com/repos/example/second";
  assert.throws(() => admin("approve", c.id, "--plan", c.plan.hash), /repository/);
  row.repository_url = url;
  const approved = admin("approve", c.id, "--plan", c.plan.hash);
  comment(7, me, 5, 86402, "issues");
  row.updated_at = iso(86402);
  poll();
  assert.equal(task(7).id, approved.id);
  f.pages["/user:1"].data = other;
  assert.throws(() => gh("take", approved.id), /identity/);
  f.pages["/user:1"].data = me;
  gh("take", approved.id);
  admin("disable");
  assert.throws(() => gh("workspace", approved.id), /Inactive/);
  admin("enable", ...settings);
  assert.throws(() => gh("workspace", approved.id), /Inactive/);
  assert.equal(calls("workmux").length + calls("post").length, 0);
});

test("task own PR fixes pin the exact branch and cut off automatic push loops after two rounds", (t) => {
  const { admin, gh, snapshot, comment, poll, task, messages, f, calls, commit } = routedProject(t);
  const options = ["--as", me.login, "--actions", "review,fix"];
  assert.throws(() => admin("enable", ...options), /fix-branch/);
  admin("enable", ...options, "--fix-branch", "7:topic");
  f.time += 10000;
  f.own = 7;
  const pr = snapshot(7, commit(), me);
  for (let i = 0; i < 2; i++) {
    f.remoteHead = pr.head.sha;
    f.pages["/branches/topic:1"] = {
      data: { name: "topic", protected: false, commit: { sha: f.remoteHead } },
    };
    poll();
    const { id } = task(7);
    assert.equal(gh("take", id).own, true);
    pr.head.ref = "someone-else";
    assert.throws(() => gh("workspace", id), /writable/);
    pr.head.ref = "topic";
    const { workspace } = gh("workspace", id);
    const sha = commit(workspace.path);
    const result = gh("publish", id, "--commit", sha, "--result", "verified regression");
    assert.equal(result.fixes, i + 1);
    pr.head.sha = sha;
    f.time += 60000;
    comment(7, me, 10 + i, (f.time - start) / 1000);
    poll();
    assert.equal(task(7).state, "done");
    assert.equal(messages().length, i + 1);
    comment(7, other, 20 + i, (f.time - start) / 1000);
  }
  poll();
  const { id } = task(7);
  gh("take", id);
  assert.throws(() => gh("workspace", id), /two-fix/);
  assert.equal(calls("push").length, 2);
  assert.ok(calls("push").every((args) => !args.some((arg) => arg.includes("force"))));
  assert.equal(calls("post").length, 2);
});

test("task ambiguous push resumes only after GET, uncertain PR creation never resends", (t) => {
  const { admin, gh, ticket, poll, task, f, calls, commit } = routedProject(t);
  admin("enable", ...settings);
  f.time += 5000;
  ticket(7);
  poll();
  const first = task(7);
  gh("take", first.id);
  const { plan } = gh("propose", first.id, "--plan", "narrow regression");
  const { id } = admin("approve", first.id, "--plan", plan.hash);
  poll();
  gh("take", id);
  f.pages["/branches/main:1"] = { data: { name: "main", commit: { sha: commit() } } };
  const { workspace } = gh("workspace", id);
  const sha = commit(workspace.path);
  f.pushUnknown = true;
  assert.throws(() => gh("publish", id, "--commit", sha, "--result", "verified"), /receipt lost/);
  assert.equal(task(7).state, "reconcile");
  assert.throws(() => gh("publish", id), /state/);
  assert.throws(() => admin("recover", id), /unfinished/);
  assert.throws(() => admin("reconcile", id), /mismatch/);
  const ref = workspace.ref;
  f.pages["/branches/" + ref + ":1"] = { data: { name: ref, commit: { sha } } };
  assert.equal(admin("reconcile", id).state, "pushed");
  f.ambiguous = true;
  assert.throws(() => gh("publish", id), /uncertain/);
  poll();
  assert.throws(() => gh("publish", id), /state/);
  assert.throws(() => admin("reconcile", id), /unconfirmed/);
  const repo = { id: f.id };
  f.pages["/pulls/all:1"] = {
    data: [
      {
        head: { sha, ref, repo },
        base: { ref: "main", repo },
        user: me,
        number: 124,
        body: calls("post")[0][2].body,
      },
    ],
  };
  assert.equal(admin("reconcile", id).result.id, 124);
  poll();
  assert.equal(calls("push").length, 1);
  assert.equal(calls("post").length, 1);
});

test("task records an automatic fix at push confirmation even if feedback is cancelled", (t) => {
  const { admin, gh, snapshot, poll, task, messages, f, calls, commit } = routedProject(t);
  admin("enable", "--as", me.login, "--actions", "review,fix", "--fix-branch", "7:topic");
  f.time += 10000;
  f.own = 7;
  f.remoteHead = commit();
  const pr = snapshot(7, f.remoteHead, me);
  const branch = { name: "topic", protected: false, commit: { sha: f.remoteHead } };
  f.pages["/branches/topic:1"] = { data: branch };
  poll();
  const { id } = task(7);
  gh("take", id);
  const { workspace } = gh("workspace", id);
  const sha = commit(workspace.path);
  f.pushUnknown = true;
  assert.throws(() => gh("publish", id, "--commit", sha, "--result", "verified"), /receipt lost/);
  branch.commit.sha = pr.head.sha = sha;
  assert.equal(admin("reconcile", id).fixes, 1);
  admin("cancel", id);
  poll();
  assert.equal(messages().length, 1);
  assert.equal(calls("post").length, 0);
  pr.head.sha = commit();
  poll();
  assert.equal(task(7).fixes, 1);
});

function workerListener(p, id) {
  const { home, env, f } = p;
  const dir = join(home, ".local/workmux-callback");
  const session = "session:" + randomUUID();
  f.worker = {
    session,
    labels: 1,
    pid: process.pid,
    id,
    window: "window:" + randomUUID(),
    pane: "block:" + randomUUID(),
  };
  for (const [name, value] of [
    ["listener.pid", String(process.pid)],
    ["worker-listener", JSON.stringify(f.worker)],
  ])
    writeFileSync(join(dir, name), value, { mode: 0o600 });
  for (const name of ["rex", "codex", "workmux"]) writeFileSync(join(env.HOME, name), "");
  env.PATH = env.HOME + ":" + env.PATH;
  return ["--session", session, "--brief", "Check the issue"];
}

test("Worker GitHub dispatch is claim-only, external review stays read-only and cannot self-publish", (t) => {
  const p = routedProject(t);
  const { gh, f, snapshot, task, admin, poll, calls, commit, run } = p;
  commit();
  admin("enable", ...settings, "--minutes", "1");
  f.time += 5000;
  snapshot(7);
  poll();
  const { id } = task(7);
  const args = workerListener(p, id);
  assert.throws(() => gh("dispatch", id, ...args), /state/);
  f.time += 61000;
  poll();
  assert.throws(() => gh("dispatch", id, ...args), /state/);
  gh("take", id);
  assert.throws(() => gh("dispatch", id, ...args, "--fix"), /permission/);
  assert.equal(calls("window").length, 0);
  assert.throws(() => gh("dispatch", id, ...args, "--title", "#8 修复"), /Invalid Worker title/);
  const job = gh("dispatch", id, ...args, "--title", "工作流");
  assert.equal(job.label, "PR#7 工作流 · 初审 · Codex");
  assert.ok(calls("window")[0].includes(job.label));
  assert.doesNotMatch(calls("window")[0].at(-1), /工作流/);
  assert.equal(job.sandbox, "read-only");
  assert.equal(job.workspace.path, p.home);
  assert.equal(calls("workmux").length, 0);
  assert.equal(gh("dispatch", id, ...args).attempt, job.attempt);
  assert.equal(calls("window").length, 1);
  assert.ok(calls("window")[0].includes("read-only"));
  assert.doesNotMatch(calls("window")[0].at(-1), /PRIVATE/);
  assert.equal(run("worker", "status", id).state, "pending-review");
  assert.throws(() => run("worker", "review", id), /github review/);
  const beforeReview = task(7);
  const requests = calls("gh").length;
  const pr = f.pages["/pulls/7:1"].data;
  pr.head.sha = "c".repeat(40);
  assert.throws(() => gh("review", id, "--request", randomUUID()), /active Worker review/);
  assert.equal(calls("gh").length, requests);
  assert.deepEqual(task(7), beforeReview);
  assert.throws(() => gh("review", id), /changed/);
  assert.deepEqual(task(7), beforeReview);
  pr.head.sha = head;
  assert.throws(() => gh("review", id, "--request", job.attempt), /active Worker review/);
  const review = gh("review", id);
  assert.equal(review.label, job.label);
  assert.equal(review.source.number, 7);
  assert.equal(review.source.head, head);
  assert.equal(review.state, "pending-review");
  assert.throws(() => run("worker", "verify", id, "--checks", "checked"), /github verify/);
  assert.throws(() => admin("recover", id), /reserved/);
  const publish = () =>
    gh("publish", id, "--review", "COMMENT", "--result", "independently checked");
  assert.throws(publish, /verification/);
  assert.equal(calls("post").length, 0);
  const path = join(p.home,".local/workmux-callback",id);
  const saved=readFileSync(path+".worker");
  rmSync(path+".worker");
  assert.throws(publish,/reservation/);
  assert.throws(()=>gh("dispatch",id,...args),/reservation/);
  writeFileSync(path+".worker",saved,{mode:0o600});
  gh("verify", id, "--checks", "Verified diff");
  const decision=readFileSync(path+".decision");
  writeFileSync(path+".decision",JSON.stringify({state:"completed",attempt:randomUUID()}));
  assert.throws(publish,/decision/);
  writeFileSync(path+".decision",decision);
  admin("disable");
  assert.throws(() => gh("review", id), /Inactive/);
  assert.throws(publish, /Inactive/);
  assert.throws(() => gh("dispatch", id, ...args), /Inactive/);
  assert.equal(calls("post").length, 0);
});

test("Worker labels distinguish a repeat PR review from a separately authorized fix", (t) => {
  const p = routedProject(t);
  const { admin, gh, f, commit, snapshot, comment, poll, task, calls } = p;
  admin("enable", "--as", me.login, "--actions", "review,fix", "--fix-branch", "7:topic");
  f.time += 10000;
  f.remoteHead = commit();
  snapshot(7, f.remoteHead, me);
  f.pages["/branches/topic:1"] = {
    data: { name: "topic", protected: false, commit: { sha: f.remoteHead } },
  };
  poll();
  const first = task(7);
  gh("take", first.id);
  gh("finish", first.id, "--result", "Reviewed first revision");
  f.time += 60000;
  comment(7, other, 20, (f.time - start) / 1000);
  poll();
  const second = task(7);
  gh("take", second.id);
  const args = workerListener(p, second.id);
  const review = gh("dispatch", second.id, ...args);
  assert.equal(review.label, "PR#7 · 复审 · Codex");
  assert.equal(review.sandbox, "read-only");
  assert.throws(() => gh("dispatch", second.id, ...args, "--fix"), /different parameters/);
  gh("verify", second.id, "--checks", "Verified feedback");
  gh("finish", second.id, "--result", "Reviewed feedback");
  f.time += 60000;
  comment(7, other, 21, (f.time - start) / 1000);
  poll();
  const third = task(7);
  gh("take", third.id);
  f.worker.id = third.id;
  const fix = gh("dispatch", third.id, ...args, "--fix", "--title", "边界");
  assert.equal(fix.label, "PR#7 边界 · 修复 · Codex");
  assert.equal(fix.workspace.name, "wm-pr-7-" + third.id.slice(0, 12));
  assert.equal(fix.sandbox, "workspace-write");
  assert.equal(calls("window").length, 2);
  assert.doesNotMatch(JSON.stringify(calls("window")), /PRIVATE/);
});

test("Worker triage cannot develop; approved Issue reuses isolated workspace and verifies only its delivery", (t) => {
  const p = routedProject(t);
  const { gh, f, ticket, task, admin, poll, calls, commit, git } = p;
  const base = commit();
  admin("enable", ...settings);
  f.time += 5000;
  ticket(8);
  poll();
  const { id } = task(8);
  gh("take", id);
  const args = workerListener(p, id);
  assert.throws(() => gh("dispatch", id, ...args, "--fix"), /Expected a PR/);
  const triage = gh("dispatch", id, ...args);
  assert.equal(triage.sandbox, "read-only");
  assert.equal(triage.label, "#8 · 分析 · Codex");
  assert.equal(calls("workmux").length, 0);
  assert.throws(() => gh("propose", id, "--plan", "Not verified"), /verification/);
  gh("verify", id, "--checks", "Checked issue");
  const { plan } = gh("propose", id, "--plan", "Check title and add guide");
  const next = admin("approve", id, "--plan", plan.hash);
  poll();
  gh("take", next.id);
  f.pages["/branches/main:1"] = { data: { name: "main", commit: { sha: base } } };
  const { workspace } = gh("workspace", next.id);
  f.worker.id = next.id;
  const job = gh("dispatch", next.id, ...args, "--title", "文档");
  assert.equal(job.label, "#8 文档 · 实施 · Codex");
  assert.equal(job.workspace.path, workspace.path);
  assert.equal(calls("workmux").length, 1);
  assert.ok(calls("window")[1].at(-1).includes(plan.text));
  writeFileSync(join(workspace.path, "guide"), "# Heading");
  git("-C", workspace.path, "add", "guide");
  const sha = commit(workspace.path);
  const publish = (c) => gh("publish", next.id, "--commit", c, "--result", "checked guide");
  assert.throws(() => publish(sha), /verification/);
  gh("verify", next.id, "--checks", "Checked heading", "--commit", sha);
  assert.throws(() => publish(base), /matching/);
  f.expireInProbe = 2;
  assert.throws(() => publish(sha), /expired/);
  assert.equal(calls("push").length, 0);
  assert.equal(calls("post").length, 0);
  delete f.expireInProbe;
  assert.equal(publish(sha).state, "done");
  assert.throws(() => publish(sha), /state/);
  assert.equal(calls("push").length, 1);
  assert.equal(calls("post").length, 1);
});

test("Worker rechecks Issue plan after remote reads and allows recovery only before opening Rex", (t) => {
  const p = routedProject(t);
  const { gh, f, ticket, task, admin, poll, calls, commit } = p;
  const base = commit();
  admin("enable", ...settings);
  f.time += 5000;
  ticket(8);
  poll();
  const { id } = task(8);
  gh("take", id);
  const { plan } = gh("propose", id, "--plan", "Check guide");
  const next = admin("approve", id, "--plan", plan.hash);
  poll();
  gh("take", next.id);
  const args = workerListener(p,next.id);
  f.pages["/branches/main:1"] = { data: { name: "main", commit: { sha: base } } };
  f.expireOnBaseRead = 2;
  assert.throws(()=>gh("dispatch",next.id,...args),/authorization/);
  assert.equal(calls("window").length,0);
  delete f.expireOnBaseRead;
  const recovered=admin("recover",next.id);
  assert.notEqual(recovered.id,next.id);
  assert.equal(recovered.worker,undefined);
  poll();
  gh("take",recovered.id);
  f.worker.id=recovered.id;
  assert.equal(gh("dispatch",recovered.id,...args).sandbox,"workspace-write");
  assert.equal(calls("window").length,1);
  admin("cancel",recovered.id);
  assert.equal(p.run("worker","status",recovered.id).state,"cancelled");
});

function reviewProject(t, sha = head, lost = false) {
  const p = routedProject(t);
  const base = p.commit();
  p.admin("enable", ...settings, "--minutes", "0");
  p.f.time += 5000;
  p.snapshot(8, sha);
  p.ticket(9);
  p.poll();
  const { id } = p.task(8);
  p.gh("take", id);
  const args = workerListener(p, id);
  const report = { result: "基线 `" + base + "`", tests: "head (" + sha + ")", passed: true };
  p.f.worker.report = report;
  p.f.worker.lost = lost;
  const dispatch = () => p.gh("dispatch", id, ...args);
  if (lost) assert.throws(dispatch, /window/);
  const job = lost ? p.run("worker", "status", id) : dispatch();
  return { ...p, base, id, args, report, job };
}

test("PR receipts can recover a lost window reply without a second launch", (t) => {
  const { gh, id, job, calls, report } = reviewProject(t, head, true);
  assert.equal(job.state, "pending-review");
  assert.deepEqual(gh("review", id).report, { ...report, checked: true });
  assert.equal(calls("window").length, 1);
});

test("a GitHub Issue report cannot declare a PR or exempt the checkout base", (t) => {
  const p = routedProject(t);
  const base = p.commit();
  p.admin("enable", ...settings);
  p.f.time += 5000;
  p.ticket(8);
  p.poll();
  const { id } = p.task(8);
  p.gh("take", id);
  const args = workerListener(p, id);
  p.f.worker.report = {
    result: "Review " + base, tests: "checked", passed: true,
    prReview: true, review: { base, head: base },
  };
  assert.throws(() => p.gh("dispatch", id, ...args), /blocked/);
  const job = p.run("worker", "status", id);
  assert.deepEqual(job.failure, { stage: "report", code: "sensitive-content" });
  assert.deepEqual(job.report, { passed: false });
  assert.throws(() => p.gh("review", id), /active Worker review/);
});

test("PR receipts keep both verified commits through dispatch, observation, review and verify", (t) => {
  const { gh, run, id, args, report, job, home, calls } = reviewProject(t);
  assert.equal(job.state, "pending-review");
  assert.equal(job.delivery, "queued");
  assert.deepEqual(job.report, { ...report, checked: true });
  assert.equal(gh("dispatch", id, ...args).attempt, job.attempt);
  assert.equal(calls("window").length, 1);
  assert.deepEqual(run("worker", "status", id).report, job.report);
  assert.deepEqual(gh("review", id).report, job.report);
  const file = readFileSync(join(home, id + ".fixture"), "utf8");
  const original = readFileSync(file, "utf8");
  const prefix = join(home, ".local/workmux-callback", id);
  const progress = readFileSync(prefix + ".progress", "utf8");
  const verify = () => gh("verify", id, "--checks", "Independently reviewed");
  assert.throws(() => gh("verify", id, "--checks", head), /evidence/);
  for (const [path, saved, changed] of [
    [file, original, original.replace("Check the issue", "Other task")],
    [file, original, original.replace("head (" + head, "head (" + "b".repeat(40))],
    [prefix + ".progress", progress, progress.replace("基线", "其他")],
  ]) {
    assert.notEqual(changed, saved);
    writeFileSync(path, changed);
    assert.throws(() => gh("review", id), /changed Worker/);
    assert.throws(verify, /evidence/);
    writeFileSync(path, saved);
  }
  assert.equal(verify().state, "completed");
  assert.equal(calls("post").length, 0);
});

test("PR receipts only exempt standalone, dispatch-bound hashes in the exact read-only turn", (t) => {
  const sha = "0123456789abcdef".repeat(4);
  const { id, home, env, base, f, gh, task, args } = reviewProject(t, sha);
  const issue = task(9).id;
  gh("take", issue);
  f.worker.id = issue;
  f.worker.report = { result: "Issue", tests: "Checked", passed: true };
  gh("dispatch", issue, ...args);
  const receiptURL = new URL("../src/worker-receipt.mjs", import.meta.url).href;
  // Rewrite only synthetic inputs. Recompute both results from the same raw fixture.
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync } from "node:fs";
    import { randomUUID } from "node:crypto";
    import { outcome, evidence, hash } from "${receiptURL}";
    const base = "${base}", head = "${sha}", other = "c".repeat(40);
    const read = path => JSON.parse(readFileSync(".local/workmux-callback/" + path));
    const task = read("${id}.worker"), progress = read("${id}.progress");
    const path = readFileSync("${id}.fixture", "utf8");
    const rows = readFileSync(path,"utf8").trim().split("\\n").map(JSON.parse);
    const message = rows[2].payload.item.content[0];
    const prompt = message.text;
    function check(result, tests, ok, patch = {}, extra = {}) {
      const worker = {...task, ...patch};
      const report = { result, tests, passed: true, checked: true };
      rows.at(-1).payload.last_agent_message = JSON.stringify({...report, ...extra});
      writeFileSync(path, rows.map(r => JSON.stringify(r)+"\\n").join(""));
      const received = outcome(worker, progress.accepted);
      assert.equal(received?.passed, ok);
      if (ok) assert.deepEqual(received, report);
      assert.equal(!!evidence(worker, {...progress, attempt:worker.attempt, report}), ok);
    }
    check("review", base, true);
    check(head, "checked", true);
    check(base + "，" + head, "checked", true);
    check(base.slice(0,5), head.slice(0,5), true);
    check(" ".repeat(1200-base.length) + base, head, true);
    check(" ".repeat(1201-base.length) + base, head, false);
    for (const bad of [other, head + base, base + "a", "_" + base, head + "-x",
      "z" + head, base + "9", head + " password", base + " 123456",
      head + " https://example.invalid", "a@" + base + ".invalid", base + "\\u202e"])
      check(head, bad, false, {}, { head: other, base: other, review: {head: other} });
    check(head, base, false, {workspace: {...task.workspace, sha: other}});
    check(head, base, false, {agent:"dst"});
    check(head, base, false, {prReview:undefined});
    check("old", "checked", true, {prReview:undefined});
    for (const patch of [{id:"draft-docs"}, {id:"${issue}"}, {id:randomUUID()},
      {attempt:randomUUID()}, {sandbox:"workspace-write"}]) {
      message.text = prompt.replace(task.id, patch.id ?? task.id)
        .replace(task.attempt, patch.attempt ?? task.attempt)
        .replace("read-only", patch.sandbox ?? "read-only");
      rows[1].payload.sandbox_policy.type = patch.sandbox ?? "read-only";
      check(head, base, false, {...patch, promptHash:hash(message.text)});
    }
    rows[1].payload.sandbox_policy.type = "read-only";
    message.text = prompt.replace(head, other) + "\\nreview " + other;
    check(base, other, false, {promptHash: hash(message.text), head:other});
    check(base, head, false, {promptHash: hash(message.text)});
  `], { cwd: home, env, stdio: "pipe" });
});

test("R2 keeps active Workers visible after approval and completion, including replacement", (t) => {
  for (const issue of [false, true]) {
    const p = lifecycle(t);
    const item = issue ? p.ticket(7) : p.snapshot(7);
    p.poll();
    const { id } = p.startWorker(7);
    p.gh("verify", id, "--checks", "Checked the original");
    if (issue) p.gh("propose", id, "--plan", "Initial plan");
    else p.gh("finish", id, "--result", "Initial review");
    p.admin("worker", "keep", id);
    p.f.worker.live = "working";
    assert.equal(p.task(7).holdsSlot, true);
    if (issue) item.body = "changed";
    else item.head.sha = "b".repeat(40);
    p.poll();
    assert.equal(p.task(7).previousWorker, true);
    assert.equal(p.task(7).state, "waiting");
  }
});

test("R2 requires fresh evidence before verifying and before external writes", (t) => {
  for (const change of ["keep", "extra", "head"]) {
    const p = lifecycle(t);
    p.snapshot(7);
    p.poll();
    const { id, file } = p.startWorker(7);
    const verify = () => p.gh("verify", id, "--checks", "Independent review");
    if (change === "keep") {
      p.admin("worker", "keep", id);
      assert.throws(verify, /evidence|verification/);
    } else {
      verify();
      const head = p.git("rev-parse", "HEAD");
      if (change === "extra") {
        writeFileSync(file, readFileSync(file, "utf8") + '{"type":"extra"}\n');
        p.f.worker.live = "working";
      } else p.f.baseChangedInSend = true;
      assert.throws(() => p.gh("publish", id, "--review", "COMMENT", "--result", "First review"),
        /base changed|verification|evidence/);
      if (change === "head") assert.notEqual(p.git("rev-parse", "HEAD"), head);
    }
    assert.equal(p.calls("post").length, 0);
  }
});

test("R2 does not hide unfinished commands behind report errors or later commands", (t) => {
  const p = lifecycle(t);
  for (const n of [7, 8, 9]) p.ticket(n);
  p.poll();
  const { id, file, progress } = p.startWorker(7);
  const initial = JSON.parse(readFileSync(progress, "utf8"));
  const original = readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
  for (const fault of ["started", "incomplete", "directory", "contradiction"]) {
    const rows = structuredClone(original);
    const cmd = rows.at(-2).payload.item;
    if (fault === "started") {
      const started = structuredClone(rows.at(-2));
      started.payload.type = "item_started";
      started.payload.item.status = "inProgress";
      delete started.payload.item.exit_code;
      rows.splice(-1, 0, started);
    } else {
      if (fault === "directory") cmd.cwd = "file:///wrong";
      else if (fault === "contradiction") cmd.status = "failed";
      else delete cmd.exit_code;
      rows.at(-1).payload.last_agent_message = "Invalid";
    }
    writeFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const pending = { ...initial, state: "running", stage: "working" };
    for (const field of ["report", "notified", "reviewRequested"]) delete pending[field];
    writeFileSync(progress, JSON.stringify(pending));
    p.inspect(id);
    p.poll();
    assert.equal(p.task(7).holdsSlot, true);
    assert.equal(p.task(9).state, "waiting");
  }
});

test("R2 distinguishes cancellation of an exited Worker from an active takeover", (t) => {
  const p = lifecycle(t);
  for (const n of [7, 8, 9]) p.ticket(n);
  p.poll();
  const { id } = p.startWorker(7);
  p.gh("verify", id, "--checks", "Independent review");
  p.admin("cancel", id);
  p.poll();
  assert.equal(p.task(9).state, "queued");
});

test("R2 failed commands with a nonzero exit release capacity even for malformed reports", (t) => {
  const p = lifecycle(t);
  for (const n of [7, 8, 9]) p.ticket(n);
  p.poll();
  const { file, progress, id } = p.startWorker(7);
  const rows = readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
  const original = JSON.parse(readFileSync(progress, "utf8"));
  Object.assign(rows.at(-2).payload.item, { status: "failed", exit_code: 1 });
  for (const report of [rows.at(-1).payload.last_agent_message, "invalid"]) {
    rows.at(-1).payload.last_agent_message = report;
    writeFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    const pending = { ...original, state: "running", stage: "working" };
    for (const field of ["report", "notified", "reviewRequested"]) delete pending[field];
    writeFileSync(progress, JSON.stringify(pending));
    p.inspect(id);
    assert.equal(p.task(7).execution, "manual");
    assert.throws(() => p.gh("verify", id, "--checks", "Independent review"), /evidence/);
  }
  p.poll();
  assert.equal(p.task(9).state, "queued");
});

for (const retired of ["done", "cancelled"])
test("R2 only frees a retained " + retired + " Worker after exit and the original receipt", (t) => {
  const p = lifecycle(t);
  p.admin("worker", "enable", "--auto-review", "--auto-cleanup", "--delay", "1");
  p.snapshot(7);
  p.ticket(8);
  p.ticket(9);
  p.poll();
  const { id } = p.task(7);
  p.gh("take", id);
  const args = workerListener(p, id);
  p.f.worker.report = { result: "original", tests: "initial", passed: true };
  p.f.worker.lost = true;
  assert.throws(() => p.gh("dispatch", id, ...args), /window/);
  p.gh("verify", id, "--checks", "Independent review");
  assert.equal(p.task(7).holdsSlot, false);
  p.f.time += 2000;
  if (retired === "done") p.gh("finish", id, "--result", "Initial review");
  p.inspect(id);
  assert.equal(p.run("worker", "status", id).resource.reason, "missing-identity");
  const publish = () => p.gh("publish", id, "--review", "COMMENT", "--result", "conclusion");
  assert.throws(publish, retired === "done" ? /state/ : /verification/);
  p.f.worker.live = "done";
  if (retired !== "done") p.admin("cancel", id);
  p.poll();
  assert.equal(p.task(9).state, "waiting");
  delete p.f.worker.live;
  p.poll();
  assert.equal(p.task(7).holdsSlot, false);
  assert.equal(p.task(9).state, "queued");
  assert.equal(p.calls("post").length, 0);
});

test("R2 identifies an old queued request after close and reopen", (t) => {
  const p = lifecycle(t);
  const issue = p.ticket(7);
  p.poll();
  const { id } = p.task(7);
  issue.state = "closed";
  p.poll();
  issue.state = "open";
  p.poll();
  assert.notEqual(p.task(7).id, id);
  assert.equal(p.gh("take", id).state, "superseded");
});

function lifecycle(t) {
  const p = routedProject(t);
  p.commit();
  p.admin("enable", ...settings, "--minutes", "0", "--parallel", "2");
  p.admin("worker", "enable", "--auto-review");
  p.f.time += 5000;
  const startWorker = (number, passed = true) => {
    const { id } = p.task(number);
    p.gh("take", id);
    const args = workerListener(p, id);
    p.f.worker.report = { result: "old conclusion", tests: "old evidence", passed };
    const dispatch = () => p.gh("dispatch", id, ...args);
    if (passed) dispatch();
    else assert.throws(dispatch, /blocked/);
    const { attempt } = p.run("worker", "status", id);
    const file = readFileSync(join(p.home, id + ".fixture"), "utf8");
    const progress = join(p.home, ".local/workmux-callback", id + ".progress");
    return { id, attempt, file, progress, args };
  };
  const inspect = (id) => {
    writeFileSync(join(p.home, "input"), JSON.stringify(p.f));
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { observeWorker } from "${new URL("../src/worker-watch.mjs", import.meta.url).href}";
      import { worker } from "${new URL("../src/worker-state.mjs", import.meta.url).href}";
      const t = worker(process.argv[1]);
      observeWorker(t, [{agent_kind:"codex",pane_id:t.pane,session:t.session,window_name:t.label,
        instance:"fixture",workdir:t.workspace.path}], t.thread, t.session);
    `, id], { cwd: p.home, env: p.env, stdio: "pipe" });
  };
  return { ...p, startWorker, inspect };
}

test("R2 finished and failed Workers free execution slots without clearing either claim", (t) => {
  const p = lifecycle(t);
  p.ticket(7);
  p.ticket(8);
  p.ticket(9);
  p.poll();
  assert.equal(p.messages().length, 2);
  const first = p.startWorker(7, false);
  const second = p.startWorker(8);
  p.poll();
  p.poll();
  assert.equal(p.task(9).state, "queued");
  assert.equal(p.messages().length, 3);
  assert.equal(p.task(7).execution, "manual");
  assert.equal(p.task(8).execution, "pending-review");
  for (const n of [7, 8]) {
    assert.equal(p.task(n).state, "claimed");
    assert.equal(p.task(n).holdsSlot, false);
  }
  assert.throws(() => p.gh("finish", first.id, "--result", "discard"), /verification/);
  assert.throws(() => p.admin("recover", second.id), /reserved/);
  assert.equal(p.gh("review", second.id, "--request", second.attempt).state, "pending-review");
  p.gh("verify", second.id, "--checks", "Independent checks");
  assert.equal(p.task(8).execution, "verified");
});

test("R2 Issue history stops late callbacks, rejects wrong credentials and leaves new tasks alone", (t) => {
  const p = lifecycle(t);
  p.f.probe = true;
  const issue = p.ticket(9);
  p.poll();
  const { id, attempt, args, progress } = p.startWorker(9);
  const old = readFileSync(progress, "utf8");
  // SQLite BUSY on a second writer while the observer hands off the notification.
  assert.deepEqual(p.calls("probe"), [["probe", 5]]);
  assert.equal(JSON.parse(old).reviewRequested, true);
  issue.body = "second version";
  p.poll();
  const next = p.task(9);
  assert.notEqual(next.id, id);
  assert.equal(next.state, "queued");
  const review = () => p.gh("review", id, "--request", attempt);
  const stale = review();
  assert.deepEqual(stale, { state: "superseded", reason: "任务已被替换。停止处理，不采纳本轮结论。" });
  assert.deepEqual(p.run("worker", "status", id), stale);
  assert.deepEqual(p.gh("review", id), stale);
  assert.throws(() => p.gh("review", id, "--request", randomUUID()), /active Worker review/);
  assert.throws(() => p.gh("review", randomUUID()), /Unknown/);
  const thread = p.env.CODEX_THREAD_ID;
  p.env.CODEX_THREAD_ID = randomUUID();
  assert.throws(review, /coordinator/);
  p.env.CODEX_THREAD_ID = thread;
  p.f.pages["/user:1"].data = other;
  assert.throws(review, /identity/);
  p.f.pages["/user:1"].data = me;
  for (const [action, ...opts] of [
    ["dispatch", ...args], ["verify", "--checks", "checked"], ["finish", "--result", "old"],
    ["propose", "--plan", "old"], ["workspace"], ["publish", "--result", "old"],
  ])
    assert.throws(() => p.gh(action, id, ...opts), /superseded/);
  for (const action of ["cancel", "recover", "reconcile"])
    assert.throws(() => p.admin(action, id), /superseded/);
  for (const action of ["keep", "cleanup"])
    assert.throws(() => p.admin("worker", action, id), /superseded/);
  assert.deepEqual(p.task(9), next);
  assert.equal(p.calls("window").length, 1);
  assert.equal(p.calls("post").length + p.calls("push").length, 0);
  const queued = p.calls("codex").length;
  const early = JSON.parse(old);
  delete early.report;
  delete early.notified;
  delete early.reviewRequested;
  early.state = "running";
  early.stage = "working";
  const bytes = JSON.stringify(early);
  writeFileSync(progress, bytes);
  p.inspect(id);
  assert.equal(readFileSync(progress, "utf8"), bytes);
  assert.equal(p.calls("codex").length, queued);
  writeFileSync(progress, old);
  p.gh("take", next.id);
  p.commit();
  assert.throws(review, /base changed/);
  p.admin("worker", "disable");
  assert.throws(review, /active Worker review/);
  p.admin("disable");
  assert.throws(review, /Inactive/);
  assert.throws(() => p.run("worker", "status", id), /Inactive/);
  p.admin("enable", ...settings);
  assert.throws(review, /Inactive/);
});

test("R2 old PR execution blocks just its successor until the original receipt is conclusive", (t) => {
  const p = lifecycle(t);
  const pr = p.snapshot(7);
  p.poll();
  const { id, attempt, file } = p.startWorker(7);
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.replace("old evidence", "different evidence"));
  pr.head.sha = "b".repeat(40);
  p.ticket(8);
  p.ticket(9);
  p.poll();
  assert.equal(p.task(7).state, "waiting");
  assert.equal(p.task(7).previousWorker, true);
  assert.equal(p.task(8).state, "queued");
  assert.equal(p.task(9).state, "waiting");
  writeFileSync(file, original);
  p.f.worker.live = "working";
  p.poll();
  assert.equal(p.task(7).state, "waiting");
  assert.equal(p.task(9).state, "waiting");
  p.f.worker.live = "done";
  p.poll();
  assert.equal(p.task(7).state, "queued");
  assert.equal(p.task(9).state, "waiting");
  const notice = p.gh("review", id, "--request", attempt);
  assert.equal(notice.state, "superseded");
  assert.deepEqual(p.run("worker", "status", id), notice);
  p.poll();
  assert.equal(p.messages().length, 3);
});

test("R2 additive migration, interrupted replacement and multi-hop queued callbacks", (t) => {
  const p = lifecycle(t);
  const issue = p.ticket(9);
  p.poll();
  const old = p.task(9);
  const db = new DatabaseSync(p.path);
  t.after(() => db.close());
  db.exec("DROP TABLE IF EXISTS task_history");
  const before = readFileSync(p.path);
  p.gh("preview", ...settings);
  assert.deepEqual(readFileSync(p.path), before);
  assert.deepEqual(p.task(9), old);
  assert.equal(db.prepare("SELECT count(*) AS n FROM task_history").get().n, 0);
  db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON tasks
    BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  issue.body = "new";
  assert.throws(p.poll, /retry deferred/);
  db.exec("DROP TRIGGER interrupt");
  assert.equal(db.prepare("SELECT count(*) AS n FROM task_history").get().n, 0);
  assert.equal(p.task(9).id, old.id);
  p.f.time += 90000;
  p.poll();
  const second = p.task(9);
  issue.body = "newer";
  p.poll();
  const latest = p.task(9);
  assert.deepEqual(db.prepare("SELECT id,successor FROM task_history ORDER BY rowid").all()
    .map(({ id, successor }) => [id, successor]), [[old.id, second.id], [second.id, latest.id]]);
  for (const obsolete of [old, second]) {
    const result = p.gh("take", obsolete.id);
    assert.equal(result.state, "superseded");
    assert.deepEqual(Object.keys(result).sort(), ["reason", "state"]);
  }
  assert.equal(p.gh("take", latest.id).state, "claimed");
  assert.equal(p.messages().length, 3);
});

test("R2 take observes a replacement before polling and stale read-only reviews keep the base check", (t) => {
  const p = lifecycle(t);
  const issue = p.ticket(10);
  p.poll();
  const before = p.task(10);
  issue.body = "changed before take";
  assert.equal(p.gh("take", before.id).state, "superseded");
  assert.equal(p.task(10).state, "waiting");
  p.poll();
  const { id, attempt } = p.startWorker(10);
  issue.body = "changed before review";
  const review = () => p.gh("review", id, "--request", attempt);
  assert.throws(review, /changed/);
  assert.equal(p.task(10).id, id);
  p.commit();
  issue.body = "changed before take";
  assert.throws(review, /base changed/);
  assert.throws(() => p.gh("verify", id, "--checks", "check"), /base changed/);
  issue.body = "changed before review";
  p.poll();
  assert.throws(review, /base changed/);
  assert.throws(() => p.run("worker", "status", id), /base changed/);
});

test("R2 revoked Worker remains held across policy replacement and cannot notify on restart", (t) => {
  const p = lifecycle(t);
  const pr = p.snapshot(7);
  p.poll();
  const { id, attempt, progress, file } = p.startWorker(7);
  const running = JSON.parse(readFileSync(progress, "utf8"));
  delete running.report;
  delete running.notified;
  delete running.reviewRequested;
  running.state = "running";
  running.stage = "working";
  const bytes = JSON.stringify(running);
  writeFileSync(progress, bytes);
  const queued = p.calls("codex").length;
  p.admin("disable");
  p.inspect(id);
  assert.equal(p.calls("codex").length, queued);
  assert.equal(readFileSync(progress, "utf8"), bytes);
  p.admin("enable", ...settings, "--minutes", "0");
  const receipt = readFileSync(file, "utf8");
  writeFileSync(file, receipt.trimEnd());
  pr.head.sha = "b".repeat(40);
  p.poll();
  p.poll();
  const next = p.task(7);
  assert.notEqual(next.id, id);
  assert.equal(next.state, "waiting");
  assert.equal(next.previousWorker, true);
  assert.throws(() => p.gh("review", id, "--request", attempt), /Inactive/);
  assert.throws(() => p.run("worker", "status", id), /Inactive/);
  assert.throws(() => p.gh("recover", next.id), /terminal/);
  writeFileSync(file, receipt);
  p.poll();
  assert.equal(p.task(7).state, "queued");
  assert.equal(p.messages().length, 2);
  assert.equal(readFileSync(progress, "utf8"), bytes);
});

test("R2 unconfirmed, missing and conflicting Worker evidence keeps the execution slot", (t) => {
  const p = lifecycle(t);
  p.ticket(7);
  p.ticket(8);
  p.ticket(9);
  p.poll();
  const { progress, file } = p.startWorker(7);
  const original = readFileSync(progress, "utf8");
  const receipt = readFileSync(file, "utf8");
  const record = JSON.parse(original);
  for (const invalid of [
    { ...record, attempt: randomUUID() },
    { ...record, accepted: { ...record.accepted, turn: randomUUID() } },
    { ...record, pane: "block:" + randomUUID() },
    { ...record, stage: "disconnected", state: "blocked" },
    { ...record, report: undefined },
  ]) {
    writeFileSync(progress, JSON.stringify(invalid));
    p.poll();
    assert.equal(p.task(7).holdsSlot, true);
    assert.equal(p.task(9).state, "waiting");
  }
  writeFileSync(progress, original);
  writeFileSync(file, receipt + '{"type":"extra"}\n');
  p.poll();
  assert.equal(p.task(9).state, "waiting");
  writeFileSync(file, receipt);
  p.poll();
  assert.equal(p.task(9).state, "queued");
});
