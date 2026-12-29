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
    // Some engine tests count background sync cycles and are timing-sensitive
    // on slow shared CI machines; retry there only, so they still fail at once
    // locally. To fix properly: make those tests wait on events, not timing.
    retry: process.env["CI"] ? 2 : 0,
    // The sync server does not build on Windows; leave out the tests that run it.
    exclude: [...configDefaults.exclude, ...windowsExcludes(root, "test")],
  },
});
