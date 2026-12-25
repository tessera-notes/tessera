import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

// The Svelte plugin compiles `.svelte.ts` modules (their runes), so classes
// such as the invite flow can be tested directly.
export default defineConfig({
  plugins: [svelte({ configFile: new URL("./svelte.config.js", import.meta.url).pathname })],
  test: { name: "ui", include: ["test/**/*.test.ts"] },
});
