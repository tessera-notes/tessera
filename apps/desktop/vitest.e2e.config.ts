import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { windowsExcludes } from "../../scripts/server-tests.mjs";

export default defineConfig({
  test: {
    name: "desktop-e2e",
    include: ["e2e/**/*.e2e.ts"],
    // The sync server does not build on Windows; leave out the tests that run it.
    exclude: [...configDefaults.exclude, ...windowsExcludes(fileURLToPath(new URL(".", import.meta.url)), "e2e")],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    // On slow shared CI machines a few sync tests are intermittent (the
    // tessera:// link hand-off between two launches); retry once there only.
    retry: process.env["CI"] ? 1 : 0,
    // The app checks for updates on start; tests never reach GitHub (a closed
    // local port fails at once). The update tests set their own address.
    env: { TESSERA_UPDATE_URL: "http://127.0.0.1:9/latest" },
  },
});
