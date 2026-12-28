// Let plain tsc follow imports into the Svelte UI package (svelte-check covers the components).
declare module "*.svelte" {
  import type { Component } from "svelte";
  const component: Component<Record<string, unknown>>;
  export default component;
}
declare module "*.css";

/** The app version from package.json, set by Vite. */
declare const __TESSERA_VERSION__: string;
