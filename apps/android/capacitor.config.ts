import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "io.github.tesseranotes.app",
  appName: "Tessera",
  webDir: "dist",
  android: {
    allowMixedContent: false,
  },
  plugins: {
    // Edge-to-edge Android: expose the system bar sizes as --safe-area-inset-* CSS variables.
    SystemBars: { insetsHandling: "css", initialViewportFitValueHint: "cover" },
  },
};

export default config;
