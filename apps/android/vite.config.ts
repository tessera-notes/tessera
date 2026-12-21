import { resolve } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  root: resolve(__dirname, "src"),
  base: "./",
  plugins: [svelte({ configFile: resolve(__dirname, "../../packages/ui/svelte.config.js") })],
  build: { outDir: resolve(__dirname, "dist"), emptyOutDir: true, target: "es2022" },
});
