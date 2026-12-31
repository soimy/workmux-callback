import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { idleWorker } from "../src/rex.mjs";

const agent = { session: "fixture", pane_id: "fixture-pane", workdir: "/fixture" };
const pid = 23;
const verifiedAt = Date.parse("2026-01-01T00:00:00Z");

// Exercise the real status, process and VT checks without invoking Rex.
function idle(panel, fromBottom, overrides = {}) {
  const proc = { name: "codex", pid, user_id: process.getuid(), cwd: agent.workdir };
  const record = {
    app: "codex",
    state: "done",
    owner: { pid },
    updated_at: new Date(verifiedAt).toISOString(),
  };
  const rows = ["output", ...panel, ...Array(fromBottom - panel.length + 1).fill("footer")];
  const replies = {
    program_status: { records: [{ ...record, ...overrides.record }, ...(overrides.extra ?? [])] },
    process: {
      child: { ...proc, ...overrides.child },
      foreground: { ...proc, ...overrides.foreground },
    },
    format: { content: rows.join("\r\n"), ...overrides.screen },
    size: overrides.size,
  };
  const original = childProcess.execFileSync;
  try {
    childProcess.execFileSync = (file, args) => {
      assert.equal(file, "rex");
      assert.deepEqual(args.slice(0, -2), [
        "--autostart=false", "block", "call", "-s", agent.session, "-b", agent.pane_id,
      ]);
      const method = args.at(-2);
      assert.ok(Object.hasOwn(replies, method));
      if (method === "format")
        assert.deepEqual(JSON.parse(args.at(-1)), { format: "vt", trim: true, max_bytes: 65536 });
      return JSON.stringify(replies[method]);
    };
    syncBuiltinESMExports();
    return idleWorker({ ...agent, status: overrides.status }, pid, verifiedAt);
  } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  }
}

const reset = "\x1b[0m";
const bold = "\x1b[1m";
const dim = "\x1b[2m";
const fg = "\x1b[38;2;255;120;0m";
const bg = "\x1b[48;2;7;42;201m";
const placeholder = "Ask Codex to do anything";

function rgb(width, colors = fg + bg) {
  const edge = reset + colors + " ".repeat(width) + reset;
  const prompt = [
    reset, bold, colors, "›", reset, colors, " ", reset, dim, colors, placeholder,
    reset, colors, " ".repeat(width - 26), reset,
  ].join("");
  return [edge, prompt, edge];
}

for (const [width, fromBottom] of [[80, 5], [124, 5], [141, 5], [49, 6], [80, 6]]) {
  test(`accepts the empty RGB composer at ${width} columns, row ${fromBottom} from the bottom`, () => {
    const panel = rgb(width);
    assert.equal(idle(panel, fromBottom), true);
    assert.equal(idle(panel, fromBottom, { status: "done", record: { state: "idle" } }), true);
  });
}

for (const width of [80, 124]) {
  test(`rejects near matches for the ${width}-column RGB composer on the fifth row from the bottom`, () => {
    const panel = rgb(width);
    const finished = { status: "done", record: { state: "idle" } };
    for (const other of [width - 1, width + 1]) {
      assert.equal(idle(rgb(other), 5, finished), false);
      assert.equal(idle(panel.with(1, rgb(other)[1]), 5, finished), false);
    }
    const prompt = panel[1];
    const typed = prompt.replace(placeholder, "x".repeat(placeholder.length));
    assert.equal(idle(panel.with(1, typed), 5, finished), false);
    assert.equal(idle(panel.with(1, prompt.replace(dim, "")), 5, finished), false);
    assert.equal(idle(panel, 5, {
      status: "done",
      record: { state: "idle", updated_at: new Date(verifiedAt + 1).toISOString() },
    }), false);
  });
}

test("an incomplete frame cannot prove an empty composer", () => {
  for (const screen of [{ truncated: true }, { eof: false }, { eof: null }, { truncated: 0 }])
    assert.equal(idle(rgb(80), 5, { screen }), false);
  assert.equal(idle(rgb(80), 5, { screen: { eof: true, truncated: false } }), true);
});

test("keeps the legacy dim placeholder and separator checks", () => {
  const prompt = reset + bold + "›" + reset + " " + reset + dim + placeholder + reset;
  for (const position of [4, 5, 6])
    assert.equal(idle(["────────", prompt, "────────"], position), true);
  assert.equal(idle(["────────", prompt.replace(dim, ""), "────────"], 4), false);
  assert.equal(idle(["────────", prompt, "unknown"], 4), false);
});

test("rejects typed text, imitation placeholders and extra controls", () => {
  const [edge, prompt] = rgb(80);
  for (const changed of [
    prompt.replace(placeholder, "x".repeat(placeholder.length)),
    prompt.replace(dim, ""),
    prompt.replace(bold, ""),
    prompt.replace(" ", "\t"),
    prompt.replace(placeholder, placeholder + "\x1b[2K"),
    prompt.replace(dim, reset + dim),
    prompt.replaceAll(fg + bg, ""),
    prompt.slice(0, -reset.length),
    prompt + "\x1b]0;title\x07",
  ]) {
    assert.equal(idle([edge, changed, edge], 6), false);
  }
  assert.equal(idle([reset + edge, prompt, edge], 6), false);
  assert.equal(idle([edge, prompt, edge + "\r"], 6), false);
});

test("requires a consistent pair of legal RGB colors across all spans", () => {
  const [edge, prompt] = rgb(80);
  const other = "\x1b[38;2;199;99;250m\x1b[48;2;0;255;10m";
  assert.equal(idle(rgb(80, other), 6), true);
  for (const color of [fg, bg]) {
    const changed = color.replace(/;\d+m$/, ";11m");
    assert.equal(idle([edge.replace(color, changed), prompt, edge], 6), false);
    assert.equal(idle([edge, prompt, edge.replace(color, changed)], 6), false);
    for (let i = prompt.indexOf(color); i >= 0; i = prompt.indexOf(color, i + 1)) {
      const altered = prompt.slice(0, i) + changed + prompt.slice(i + color.length);
      assert.equal(idle([edge, altered, edge], 6), false);
    }
  }
  for (const colors of [
    fg.replace("255", "256") + bg,
    fg + bg.replace("42", "999"),
    fg.replace("120", "-1") + bg,
    fg + bg.replace("201", "01"),
    bg + fg,
    fg + "\x1b[48;5;1m",
  ]) {
    assert.equal(idle(rgb(80, colors), 6), false);
  }
});

test("resized fifth-row composer needs a complete frame and the exact physical width", () => {
  const sized = { screen: { eof: true }, size: { columns: 132, rows: 84 } };
  const panel = rgb(132);
  assert.equal(idle(panel, 5, sized), true);
  for (const n of [131, 133]) assert.equal(idle(rgb(n), 5, sized), false);
  assert.equal(idle(panel, 6, sized), false);
  assert.equal(idle(panel, 5, { size: sized.size }), false);
  assert.equal(idle(panel.with(1, panel[1].replace(placeholder, "typed")), 5, sized), false);
  assert.equal(idle(panel.map(r => r.replaceAll(fg, dim + fg)), 5, sized), false);
  assert.equal(idle(rgb(79), 5, { ...sized, size: { columns: 79, rows: 24 } }), false);
});

test("rejects misaligned padding, unobserved layouts and a later prompt", () => {
  const panel = rgb(80);
  for (const width of [48, 50, 79, 81]) {
    assert.equal(idle(rgb(width), 6), false);
    for (const i of [0, 1, 2]) assert.equal(idle(panel.with(i, rgb(width)[i]), 6), false);
  }
  for (const position of [3, 4, 7]) assert.equal(idle(panel, position), false);
  for (const position of [4, 6]) assert.equal(idle(rgb(124), position), false);
  assert.equal(idle(rgb(141), 6), false);
  assert.equal(idle(rgb(49), 5), false);
  assert.equal(idle(rgb(49).with(1, rgb(49)[1].replace(placeholder, "typed")), 6), false);
  assert.equal(idle([...panel, "› typed"], 6), false);
});

test("Rex idle requires a finished Workmux turn and the same empty composer", () => {
  const panel = rgb(80);
  const record = { state: "idle" };
  assert.equal(idle(panel, 6, { status: "done", record }), true);
  for (const state of ["idle", "done"]) {
    const extra = [{ app: "codex", state: "working", owner: { pid },
      updated_at: new Date(verifiedAt + 1).toISOString() }];
    assert.equal(idle(panel, 6, { status: "done", record: { state }, extra }), false);
    assert.equal(idle(panel, 6, { status: "done", record: { state }, extra: [{ app: "another" }] }), false);
  }
  for (const status of [undefined, "working", "waiting", "idle"])
    assert.equal(idle(panel, 6, { status, record }), false);
  assert.equal(idle([...panel, "› text"], 6, { status: "done", record }), false);
  assert.equal(idle(panel, 6, { status: "done", record: { ...record, owner: { pid: pid + 1 } } }), false);
  assert.equal(idle(panel, 6, { status: "done", record: {
    ...record, updated_at: new Date(verifiedAt + 1).toISOString(),
  } }), false);
});

test("does not bypass status, process, verification time or inline screen checks", () => {
  for (const overrides of [
    { record: { state: "working" } },
    { record: { owner: { pid: pid + 1 } } },
    { record: { updated_at: new Date(verifiedAt + 1).toISOString() } },
    { child: { name: "sh" } },
    { child: { pid: pid + 1 } },
    { foreground: { cwd: "/other" } },
    { foreground: { user_id: process.getuid() + 1 } },
    { screen: { id: "blob" } },
    { screen: { content: undefined } },
  ]) {
    assert.equal(idle(rgb(80), 6, overrides), false);
  }
});
