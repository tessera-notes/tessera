// Test files that start a real sync server (they import the server test
// helper for more than its types). The server is Linux and macOS only (it
// uses a Unix file lock), so on Windows these files are left out.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const startsServer = /^import (?!type )[^;]*from "[^"]*helpers\/server";/m;

/** Globs, relative to `root`, for the test files under `dir` that start a server. */
export function serverTestFiles(root, dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(test|e2e)\.ts$/.test(e.name) && startsServer.test(readFileSync(p, "utf8"))) out.push(relative(root, p).split("\\").join("/"));
    }
  };
  walk(join(root, dir));
  return out;
}

/** On Windows, the files to leave out; elsewhere none. */
export function windowsExcludes(root, dir) {
  return process.platform === "win32" ? serverTestFiles(root, dir) : [];
}
