import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { windowsExcludes } from "../../scripts/server-tests.mjs";

// The Svelte plugin compiles `.svelte.ts` modules (their runes), so classes
// such as the invite flow can be tested directly.
export default defineConfig({
  // fileURLToPath, not .pathname: on Windows the path must not start with "/D:".
  plugins: [svelte({ configFile: fileURLToPath(new URL("./svelte.config.js", import.meta.url)) })],
  test: {
    name: "ui",
    include: ["test/**/*.test.ts"],
    // Building the test server can take a while on a fresh machine.
    hookTimeout: 120000,
    // The sync server does not build on Windows; leave out the tests that run it.
    exclude: [...configDefaults.exclude, ...windowsExcludes(fileURLToPath(new URL(".", import.meta.url)), "test")],
  },
});
