import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const roleSegments = ["skills", "workmux-callback", "roles"];
const validRoles = ["coordinator", "developer", "reviewer"];

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// Always load bundled role guidance relative to this repository, never from cwd, HOME, or symlinks.
function verifiedRolesDir() {
  const base = realpathSync(repoRoot);
  let dir = base;
  for (const part of roleSegments) {
    dir = join(dir, part);
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(dir) !== dir)
      throw new Error("Invalid repository role skill directory.");
  }
  return dir;
}

function readRoleFile(name) {
  const dir = verifiedRolesDir();
  const file = join(dir, name + ".md");
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size === 0 || st.size > 16384 || realpathSync(file) !== file)
      throw new Error("Invalid repository role skill file: " + name);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)).trim();
    if (!text) throw new Error("Empty repository role skill file: " + name);
    return text;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function roleSkill(role) {
  if (!validRoles.includes(role)) throw new Error("Unknown workflow role: " + role);
  const text = [readRoleFile("common"), readRoleFile(role)].join("\n\n");
  return { role, text, digest: sha256(text) };
}

export function buildRolePrompt({ role, header, templatePrompt, body }) {
  const skill = roleSkill(role);
  const parts = [header, skill.text, templatePrompt, ...(Array.isArray(body) ? body : [body])]
    .filter(part => typeof part === "string" && part.trim().length > 0);
  const prompt = parts.join("\n\n");
  return { role, prompt, promptHash: sha256(prompt), skillDigest: skill.digest };
}
