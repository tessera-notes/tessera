import { mount } from "svelte";
import App from "./components/App.svelte";
import { installDomHelpers } from "./dom";
import type { Platform } from "./platform";
import "./styles/app.css";

export type { Platform, RecentVault } from "./platform";
export { TesseraApp } from "./app.svelte";

/** Start the Tessera UI in `target`. */
export function startTessera(target: HTMLElement, platform: Platform) {
  installDomHelpers();
  return mount(App, { target, props: { platform } });
}
export type { SecretStore } from "@tessera-notes/sync";
