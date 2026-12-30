import { test } from "node:test";
import assert from "node:assert/strict";
import { interactiveProposal } from "../src/interactive-proposal.mjs";
import { WorkerFailure } from "../src/worker-failure.mjs";

const task = { edits: ["src/a.mjs"], testFile: "test/a.test.mjs" };
const edit = { path: task.edits[0], before: "old", after: "new" };
const proposal = { result: "修正取值", passed: true, edits: [edit] };
const message = (changes) => JSON.stringify({ ...proposal, ...changes });
const change = (fields) => message({ edits: [{ ...edit, ...fields }] });

function reject(input, code, scope = task) {
  assert.throws(() => interactiveProposal(scope, input), (error) => {
    assert.ok(error instanceof WorkerFailure);
    assert.equal(error.failure.code, code);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /PRIVATE/);
    return true;
  });
}

test("returns only the original summary and ordered edits for one to four files", () => {
  const paths = ["src/b.mjs", "src/a.mjs", "lib/c.mjs", "d.mjs"];
  for (let n = 1; n <= 4; n++) {
    const scope = Object.freeze({ ...task, edits: Object.freeze(paths.slice(0, n)) });
    const edits = scope.edits.map((path, i) => ({
      after: i ? "" : '文🙂\n"after": "\\": $&',
      path,
      before: 'const s = "a:b";\r\n',
    }));
    const result = "  已更新\n保留格式  ";
    const input = JSON.stringify({ edits, passed: true, result }, null, 2)
      .replace('"result"', '"res\\u0075lt"');
    assert.deepEqual(interactiveProposal(scope, input), { result, edits });
  }
});

test("requires a single strict JSON string and never exposes parse errors", () => {
  for (const input of [null, proposal, Buffer.from(message()), "", "PRIVATE", message() + "{}",
    "~~~\n" + message() + "\n~~~", message().replace("true", "true,")])
    reject(input, "proposal-json");
  for (const input of ["null", "[]", "42", "{}", "[".repeat(10000) + "]".repeat(10000)])
    reject(input, "proposal-fields");
});

test("rejects duplicate keys even when escaped or shadowed by valid values", () => {
  for (const [key, duplicate] of [
    ["result", '"result":"PRIVATE"'], ["passed", '"p\\u0061ssed":false'],
    ["edits", '"edits":[{"hidden":"PRIVATE"}]'], ["path", '"path":"other"'],
    ["before", '"be\\u0066ore":"PRIVATE"'], ["after", '"after":"new"'],
  ]) {
    const name = JSON.stringify(key);
    reject(message().replace(name, duplicate + ", " + name), "proposal-json");
  }
});

test("accepts exactly the specified fields and a successful boolean verdict", () => {
  for (const fields of [
    { tests: "PRIVATE" }, { result: undefined }, { result: 1 }, { result: " \n　" },
    { passed: undefined }, { passed: "true" }, { passed: 1 }, { edits: undefined },
    { edits: {} }, { edits: [null] }, { edits: [[]] },
  ]) reject(message(fields), "proposal-fields");
  for (const fields of [
    { extra: true }, { path: [edit.path] }, { before: undefined }, { after: undefined },
    { before: 1 }, { after: null }, { after: {} },
  ]) reject(change(fields), "proposal-fields");
  reject(message().replace("{", '{"__proto__":{},'), "proposal-fields");
  reject(message({ passed: false }), "reported-failure");
});

test("requires the full ordered scope, excluding duplicate paths and the fixed test", () => {
  const other = { ...edit, path: "src/b.mjs" };
  const scope = { ...task, edits: [edit.path, other.path] };
  for (const edits of [[], [edit], [edit, edit], [other, edit], [edit, other, other]])
    reject(message({ edits }), "proposal-fields", scope);
  for (const path of [task.testFile, "./src/a.mjs", "src/A.mjs", "src/../src/a.mjs"])
    reject(change({ path }), "proposal-fields");
  for (const paths of [[], [task.testFile], [edit.path, edit.path], ["a", "b", "c", "d", "e"]]) {
    const edits = paths.map((path) => ({ ...edit, path }));
    reject(message({ edits }), "proposal-fields", { ...task, edits: paths });
  }
  for (const invalid of [null, {}, { ...task, edits: edit.path }, { edits: task.edits }])
    reject(message(), "proposal-fields", invalid);
});

test("rejects the whole proposal on a bad later edit or unreadable scope", () => {
  const scope = { ...task, edits: [edit.path, "src/b.mjs"] };
  const other = { ...edit, path: scope.edits[1] };
  const input = message({ edits: [edit, other] });
  reject(input.replace('"src/b.mjs"', '"src/b.mjs","p\\u0061th":"src/b.mjs"'),
    "proposal-json", scope);
  reject(message({ edits: [edit, { ...other, after: "PRIVATE\0" }] }), "replacement-invalid", scope);
  reject(input, "proposal-fields", {
    ...scope,
    get testFile() { throw new Error("PRIVATE"); },
  });
});

test("checks the untrimmed summary with the repository length and sensitive filters", () => {
  const result = "🙂".repeat(600);
  assert.equal(interactiveProposal(task, message({ result })).result, result);
  reject(message({ result: " " + result }), "too-long");
  for (const result of ["PRIVATE 密码", "PRIVATE\u202e", "a".repeat(40), "PRIVATE\0"])
    reject(message({ result }), "sensitive-content");
  reject(message({ result: "PRIVATE\ud800" }), "proposal-fields");
});

test("rejects empty originals, unchanged text, NUL and unpaired Unicode", () => {
  for (const fields of [{ before: "" }, { after: edit.before }])
    reject(change(fields), "replacement-invalid");
  for (const key of ["before", "after"]) {
    for (const value of ["PRIVATE\0", "\ud800PRIVATE", "PRIVATE\udfff"])
      reject(change({ [key]: value }), "replacement-invalid");
  }
  reject(message().replace("old", "\ud800\\udc00"), "proposal-json");
});

test("bounds the entire wire message to 64 KiB including UTF-8 and whitespace", () => {
  const input = change({ after: "文".repeat(21000) });
  const full = input + " ".repeat(64 * 1024 - Buffer.byteLength(input));
  assert.deepEqual(interactiveProposal(task, full).edits, JSON.parse(input).edits);
  reject(full + "\n", "too-long");
  reject(change({ before: "文".repeat(22000) }), "too-long");
});
