#!/usr/bin/env node
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    skill: { type: "boolean" },
    uninstall: { type: "boolean" },
  },
});
const root = resolve(import.meta.dirname, "..");
const home = homedir();
const links = [[join(root, "bin/workmux-callback.mjs"), join(home, ".local/bin/workmux-callback")]];
if (values.skill) {
  links.push([
    join(root, "skills/workmux-callback"),
    join(process.env.CODEX_HOME || join(home, ".codex"), "skills/workmux-callback"),
  ]);
}

for (const [src, dst] of links) {
  const stat = lstatSync(dst, { throwIfNoEntry: false });
  if (stat && (!stat.isSymbolicLink() || resolve(dirname(dst), readlinkSync(dst)) !== src)) {
    throw new Error("Refusing to replace an unrelated path: " + dst);
  }
}
for (const [src, dst] of links) {
  const exists = lstatSync(dst, { throwIfNoEntry: false });
  if (values.uninstall) {
    if (exists) unlinkSync(dst);
  } else if (!exists) {
    mkdirSync(dirname(dst), { recursive: true });
    symlinkSync(src, dst);
  }
  process.stdout.write((values.uninstall ? "Removed " : "Linked ") + dst + "\n");
}
if (!values.uninstall && !process.env.PATH?.split(":").includes(dirname(links[0][1]))) {
  process.stderr.write('Add "$HOME/.local/bin" to PATH to run workmux-callback.\n');
}
