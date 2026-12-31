import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
export const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const dir = join(homedir(), ".workmux-callback");
const file = (kind) => join(dir, digest(process.cwd()) + kind + ".json");

export function operator() {
  if (!process.stdin.isTTY || process.env.CODEX_THREAD_ID)
    throw new Error("Requires a local maintainer terminal outside Codex.");
}

function privatePath(path, directory = false) {
  if (dir === process.cwd() || dir.startsWith(process.cwd() + "/"))
    throw new Error("Policy storage must be outside the checkout.");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
  )
    throw new Error("Expected private, owner-only policy storage.");
  return true;
}

export function loadPolicy(kind) {
  if (privatePath(dir, true) && privatePath(file(kind)))
    return JSON.parse(readFileSync(file(kind), "utf8"));
}

export function privateDirectory(create = true) {
  if (!privatePath(dir, true)) {
    if (!create) throw new Error("Missing private directory.");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    if (!privatePath(dir, true)) throw new Error("Missing private directory.");
  }
  return dir;
}

export function writePolicy(kind, config) {
  if (!config) {
    if (privatePath(dir, true) && privatePath(file(kind))) rmSync(file(kind));
    return;
  }
  privateDirectory();
  privatePath(file(kind));
  const temp = join(dir, randomUUID());
  writeFileSync(temp, JSON.stringify(config), { mode: 0o600, flag: "wx" });
  renameSync(temp, file(kind));
}
