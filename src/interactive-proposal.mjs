import { sensitive } from "./prompt.mjs";
import { WorkerFailure } from "./worker-failure.mjs";

function fields(value, ...keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function text(value) {
  return typeof value === "string" && value.isWellFormed() && !value.includes("\0");
}

function matchesScope(t, edits) {
  try {
    const { edits: paths, testFile } = t;
    if (!Array.isArray(paths) || paths.length !== edits.length || !text(testFile) || !testFile.trim())
      return false;
    const seen = new Set([testFile]);
    for (const [i, { path }] of edits.entries()) {
      if (!text(path) || !path.trim() || path !== paths[i] || seen.has(path)) return false;
      seen.add(path);
    }
    return true;
  } catch {
    return false;
  }
}

export function interactiveProposal(t, message) {
  if (typeof message !== "string") throw new WorkerFailure("proposal-json");
  if (Buffer.byteLength(message) > 64 * 1024) throw new WorkerFailure("too-long");
  if (!message.isWellFormed()) throw new WorkerFailure("proposal-json");
  let value;
  try {
    value = JSON.parse(message);
  } catch {
    throw new WorkerFailure("proposal-json");
  }

  if (!fields(value, "result", "passed", "edits")) throw new WorkerFailure("proposal-fields");
  const { result, passed, edits } = value;
  if (
    typeof result !== "string" || !result.trim() || !result.isWellFormed() ||
    typeof passed !== "boolean" ||
    !Array.isArray(edits) || edits.length < 1 || edits.length > 4 ||
    !edits.every((edit) => fields(edit, "path", "before", "after") &&
      typeof edit.before === "string" && typeof edit.after === "string") ||
    !matchesScope(t, edits)
  )
    throw new WorkerFailure("proposal-fields");

  // As in headless.mjs, count separators outside strings. The root and each edit
  // have exactly three keys, so an extra separator reveals a key lost in JSON.parse.
  let members = 0;
  for (const [token] of message.matchAll(/"(?:[^"\\]|\\.)*"|:/g))
    if (token === ":") members++;
  if (members !== 3 * (1 + edits.length)) throw new WorkerFailure("proposal-json");

  if (result.length > 1200) throw new WorkerFailure("too-long");
  if (sensitive.test(result)) throw new WorkerFailure("sensitive-content");
  if (!passed) throw new WorkerFailure("reported-failure");
  for (const { before, after } of edits) {
    if (!before || before === after || !text(before) || !text(after))
      throw new WorkerFailure("replacement-invalid");
  }
  return { result, edits };
}
