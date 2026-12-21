import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "io.github.tesseranotes.app",
  appName: "Tessera",
  webDir: "dist",
  android: {
    allowMixedContent: false,
  },
};

export default config;
