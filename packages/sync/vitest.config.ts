import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { windowsExcludes } from "../../scripts/server-tests.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    name: "sync",
    testTimeout: 30000,
    // Building the test server can take a while on a fresh machine.
    hookTimeout: 120000,
    // The sync server does not build on Windows; leave out the tests that run it.
    exclude: [...configDefaults.exclude, ...windowsExcludes(root, "test")],
  },
});
