import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "io.github.tesseranotes.app",
  appName: "Tessera",
  webDir: "dist",
  android: {
    // Self-hosted sync servers on this phone's network may use plain http
    // (the app itself refuses http for internet addresses, see
    // packages/sync/src/server-url.ts). Note content cannot load http: the
    // reading view only allows https embeds.
    allowMixedContent: true,
  },
  plugins: {
    // Edge-to-edge Android: expose the system bar sizes as --safe-area-inset-* CSS variables.
    SystemBars: { insetsHandling: "css", initialViewportFitValueHint: "cover" },
  },
};

export default config;
