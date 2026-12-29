import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "desktop-e2e",
    include: ["e2e/**/*.e2e.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    // The app checks for updates on start; tests never reach GitHub (a closed
    // local port fails at once). The update tests set their own address.
    env: { TESSERA_UPDATE_URL: "http://127.0.0.1:9/latest" },
  },
});
