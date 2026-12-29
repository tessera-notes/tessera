import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The Svelte plugin compiles `.svelte.ts` modules (their runes), so classes
// such as the invite flow can be tested directly.
export default defineConfig({
  // fileURLToPath, not .pathname: on Windows the path must not start with "/D:".
  plugins: [svelte({ configFile: fileURLToPath(new URL("./svelte.config.js", import.meta.url)) })],
  test: { name: "ui", include: ["test/**/*.test.ts"] },
});
