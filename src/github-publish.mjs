import { spawnSync } from "node:child_process";
import { get, identity, positive, validHead, verifyIssue } from "./github-api.mjs";
import { authorize, digest, verify } from "./github-policy.mjs";
import { run } from "./runtime.mjs";

function read(sub, path) {
  const { data, until } = get(sub, path);
  if (until) throw Object.assign(new Error("GitHub quota exhausted."), { until });
  return data;
}

function branch(sub, ref) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(ref ?? "") || ref.includes(".."))
    throw new Error("Unsupported GitHub branch.");
  run("git", ["check-ref-format", "refs/heads/" + ref]);
  const data = read(sub, "/branches/" + encodeURIComponent(ref));
  if (data?.name !== ref || !validHead(data.commit?.sha)) throw new Error("Branch mismatch.");
  return data;
}

function writable(db, sub, p, repo, row, t) {
  const ref = row.head?.ref;
  const count = db
    .prepare("SELECT count(*) AS n FROM publications WHERE number=? AND kind='fix'")
    .get(t.number).n;
  if (
    !p.actions.includes("fix") ||
    !t.own ||
    row.user?.id !== p.user ||
    !p.branches.includes(t.number + ":" + ref) ||
    row.head.user?.id !== p.user ||
    row.head.repo?.id !== sub.id ||
    row.head.repo.owner?.id !== p.user ||
    !repo.default_branch ||
    !row.base.ref ||
    ref === repo.default_branch ||
    ref === row.base.ref ||
    repo.permissions?.push !== true ||
    count >= 2
  )
    throw new Error("Own writable PR required or two-fix limit reached.");
  const tip = branch(sub, ref);
  if (tip.protected !== false || tip.commit.sha !== t.head) throw new Error("Unsafe PR branch.");
  return ref;
}

function linked(sub, number) {
  for (let page = 1; page <= 10; page++) {
    const { data, next, until } = get(sub, `/issues/${number}/timeline?per_page=100&page=${page}`);
    if (until || !Array.isArray(data)) break;
    if (data.some((e) => e.source?.issue?.pull_request || e.event === "connected"))
      throw new Error("Possible linked PR. Inspect manually.");
    if (!next) return;
  }
  throw new Error("Incomplete Issue timeline.");
}

function target(db, sub, p, repo, row, t) {
  if (t.action === "implement") {
    if (
      !p.actions.includes("implement") ||
      p.approvals[t.number] !== t.plan.hash ||
      t.plan.expires <= Date.now() ||
      repo.permissions?.push !== true
    )
      throw new Error("No current implementation permission.");
    linked(sub, t.number);
    const base = repo.default_branch;
    return { base, sha: branch(sub, base).commit.sha, ref: "workmux-issue-" + t.number };
  }
  if (t.action === "review") return { ref: writable(db, sub, p, repo, row, t), sha: t.head };
  throw new Error("No development permission.");
}

function worktree(name) {
  const record = run("git", ["worktree", "list", "--porcelain", "-z"])
    .split("\0\0")
    .find((entry) => entry.split("\0").includes("branch refs/heads/" + name));
  return record?.split("\0")[0].slice(9);
}

function checkWorkspace(t, expected) {
  const { path, name } = t.workspace;
  if (
    !path ||
    path === process.cwd() ||
    worktree(name) !== path ||
    run("git", ["-C", path, "rev-parse", "HEAD"]).trim() !== expected ||
    run("git", ["-C", path, "status", "--porcelain", "--untracked-files=normal"])
  )
    throw new Error("Workspace changed or dirty. Preserve local changes and inspect manually.");
}

function authorizeDevelopment(db, sub, t, ref) {
  const latest = authorize(db, sub, t);
  if (
    t.action !== "implement" &&
    !(latest.actions.includes("fix") && latest.branches.includes(t.number + ":" + ref))
  )
    throw new Error("Development permission revoked.");
}

export function workspace(db, sub, p, repo, row, t) {
  const dest = target(db, sub, p, repo, row, t);
  if (t.workspace) {
    checkWorkspace(t, dest.sha);
    return t.workspace;
  }
  const name = `wm-${t.kind}-${t.number}-${t.id.slice(0, 12)}`;
  if (worktree(name) || run("git", ["branch", "--list", name]))
    throw new Error("Existing branch or worktree. Inspect manually.");
  run("git", ["cat-file", "-e", dest.sha + "^{commit}"]);
  authorizeDevelopment(db, sub, t, dest.ref);
  const raw = run("workmux", [
    "add",
    "--headless",
    "--json",
    "--local",
    "--no-hooks",
    "--no-file-ops",
    "--base",
    dest.sha,
    "--name",
    name,
    name,
  ]);
  let receipt;
  try {
    receipt = JSON.parse(raw);
  } catch {
    throw new Error("Invalid Workmux receipt. Inspect worktrees before retrying.");
  }
  if (receipt.branch !== name || receipt.post_create_hooks_run !== 0)
    throw new Error("Unverified Workmux receipt.");
  const result = { ...dest, name, path: receipt.worktree_path };
  checkWorkspace({ workspace: result }, dest.sha);
  return result;
}

function pulls(sub, ref) {
  const head = encodeURIComponent(sub.slug.split("/")[0] + ":" + ref);
  const result = read(sub, "/pulls?state=all&head=" + head);
  if (!Array.isArray(result)) throw new Error("Could not verify existing PRs.");
  return result;
}

function gitTarget() {
  if (
    /^url\..*\.(pushinsteadof|insteadof)$/im.test(run("git", ["config", "--name-only", "--list"]))
  )
    throw new Error("Git URL rewrites not permitted for automatic pushes.");
  return [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
    "-c",
    "push.followTags=false",
    "-c",
    "http.followRedirects=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
  ];
}

export function prepare(db, sub, p, repo, row, t, options) {
  const { result, review, commit } = options;
  if (
    review &&
    !commit &&
    t.action === "review" &&
    !t.own &&
    p.actions.includes("post") &&
    ["COMMENT", "REQUEST_CHANGES"].includes(review)
  )
    return { kind: "review", stage: "post", review, result, user: p.user, sha: t.head };
  if (review || !validHead(commit) || !t.workspace)
    throw new Error("Expected allowed Review or verified development commit.");
  const dest = target(db, sub, p, repo, row, t);
  if (
    dest.sha !== t.workspace.sha ||
    dest.ref !== t.workspace.ref ||
    dest.base !== t.workspace.base ||
    commit === dest.sha
  )
    throw new Error("Development target changed.");
  checkWorkspace(t, commit);
  run("git", ["merge-base", "--is-ancestor", dest.sha, commit]);
  const kind = t.action === "implement" ? "implement" : "fix";
  if (
    kind === "implement" &&
    (pulls(sub, dest.ref).length ||
      /\b(close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s*:?[\s#]/i.test(result))
  )
    throw new Error("Existing PR or possible closing instruction.");
  const tip = run("git", [
    ...gitTarget(),
    "ls-remote",
    "--refs",
    `https://${sub.host}/${sub.slug}.git`,
    "refs/heads/" + dest.ref,
  ]);
  if (kind === "implement" ? !!tip : tip.split("\t")[0] !== t.head)
    throw new Error("Unexpected remote branch.");
  return { kind, stage: "push", result, user: p.user, sha: commit, ref: dest.ref, base: dest.base };
}

function post(sub, path, data) {
  const response = spawnSync(
    "gh",
    ["api", "--hostname", sub.host, "--method", "POST", "--input", "-", "repos/" + sub.slug + path],
    {
      input: JSON.stringify(data),
      encoding: "utf8",
      timeout: 20000,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  if (response.status !== 0) throw new Error("Publication uncertain. Reconcile before proceeding.");
}

function fresh(db, sub, p, t, head) {
  const { repo } = verify(db, sub, p);
  const row = read(sub, (t.kind === "issue" ? "/issues/" : "/pulls/") + t.number);
  if (t.kind === "issue") verifyIssue(sub, row, t.number);
  const same =
    t.kind === "issue"
      ? !row.pull_request && digest([row.id, row.title, row.body]) === t.revision
      : row.base?.repo?.id === sub.id &&
        row.head?.sha === head &&
        row.head.repo?.id === t.source &&
        row.head.user?.id === t.owner &&
        row.user?.id === t.author &&
        row.draft === false &&
        !row.merged &&
        !row.merged_at;
  if (!same || row.number !== t.number || row.state !== "open") throw new Error("Target changed.");
  return { repo, row };
}

const marker = (t) => `<!-- workmux-callback:${t.id} -->`;

export function publish(db, sub, p, t, sending) {
  const w = t.write;
  const pushing = w.stage === "push";
  const { repo, row } = fresh(db, sub, p, t, pushing ? t.head : w.sha);
  if (w.kind === "implement" || pushing) {
    const dest = target(db, sub, p, repo, row, t);
    if (dest.sha !== t.workspace.sha || dest.ref !== w.ref || dest.base !== w.base)
      throw new Error("Branch changed.");
    if (w.kind === "implement" && pulls(sub, w.ref).length) throw new Error("Existing PR.");
  }
  if (pushing) {
    checkWorkspace(t, w.sha);
    const args = gitTarget();
    authorizeDevelopment(db, sub, t, w.ref);
    sending();
    // Empty expected value permits creation only, never updating an existing Issue branch.
    const create = w.kind === "implement" ? ["--force-with-lease=refs/heads/" + w.ref + ":"] : [];
    run("git", [
      ...args,
      "push",
      "--no-verify",
      "--recurse-submodules=no",
      ...create,
      `https://${sub.host}/${sub.slug}.git`,
      w.sha + ":refs/heads/" + w.ref,
    ]);
    return;
  }
  const body = w.result + "\n\n" + marker(t);
  if (w.kind === "implement") {
    if (branch(sub, w.ref).commit.sha !== w.sha) throw new Error("Issue branch changed.");
    authorizeDevelopment(db, sub, t, w.ref);
    sending();
    return post(sub, "/pulls", {
      head: w.ref,
      base: w.base,
      title: "Issue #" + t.number,
      body: `Refs #${t.number}\n\n${body}`,
    });
  }
  if (w.kind === "fix" && (row.head.ref !== w.ref || !p.branches.includes(t.number + ":" + w.ref)))
    throw new Error("Unexpected PR branch.");
  if (w.kind === "fix") authorizeDevelopment(db, sub, t, w.ref);
  if (w.kind === "review" && !authorize(db, sub, t).actions.includes("post"))
    throw new Error("Review not allowed.");
  sending();
  post(sub, `/pulls/${t.number}/reviews`, { event: w.review ?? "COMMENT", commit_id: w.sha, body });
}

export function reconcile(db, sub, t) {
  identity(sub);
  const w = t.write;
  if (w.stage === "push") {
    if (branch(sub, w.ref).commit.sha !== w.sha) throw new Error("Unconfirmed push.");
    if (w.kind === "fix") {
      db.prepare("INSERT INTO publications VALUES(?,?,?,?)").run(t.number, "fix", w.sha, "pushed");
      t.head = w.sha;
      t.fixes++;
    }
    t.state = "pushed";
    return;
  }
  let number;
  if (w.kind === "implement") {
    const pr = pulls(sub, w.ref).find(
      (r) =>
        r.head?.repo?.id === sub.id &&
        r.base?.repo?.id === sub.id &&
        r.base.ref === w.base &&
        r.head.ref === w.ref &&
        r.head.sha === w.sha &&
        r.user?.id === w.user &&
        r.body?.includes(marker(t)),
    );
    if (pr) number = positive(pr.number);
  } else {
    for (let page = 1; page <= 10; page++) {
      const res = get(sub, `/pulls/${t.number}/reviews?per_page=100&page=${page}`);
      const review = res.data.find(
        (r) =>
          r.user?.id === w.user &&
          r.commit_id === w.sha &&
          r.state === (w.review === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED") &&
          r.body?.includes(marker(t)),
      );
      if (review) {
        number = positive(review.id);
        break;
      }
      if (!res.next || res.until) break;
    }
  }
  if (!number) throw new Error("Publication unconfirmed. Inspect GitHub, do not retry.");
  const result = { kind: w.kind, id: number, summary: w.result };
  if (w.kind === "implement")
    db.prepare("INSERT INTO publications VALUES(?,?,?,?)").run(
      t.number,
      w.kind,
      w.sha,
      JSON.stringify(result),
    );
  delete t.write;
  return result;
}
