import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  root: resolve(__dirname, "src"),
  base: "./",
  // The start page shows the app's version.
  define: { __TESSERA_VERSION__: JSON.stringify(JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")).version) },
  plugins: [svelte({ configFile: resolve(__dirname, "../../packages/ui/svelte.config.js") })],
  build: { outDir: resolve(__dirname, "dist"), emptyOutDir: true, target: "es2022" },
});
