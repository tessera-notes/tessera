import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { MemoryAdapter } from "../../src/index";

const FIXTURES = join(__dirname, "../../../../fixtures");

/** Load a fixture vault from disk into a MemoryAdapter. */
export function loadFixture(name: string): MemoryAdapter {
  const root = join(FIXTURES, name);
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else files[relative(root, p).split("\\").join("/")] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return new MemoryAdapter(files);
}
