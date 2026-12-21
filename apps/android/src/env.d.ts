// Let plain tsc follow imports into the Svelte UI package (svelte-check covers the components).
declare module "*.svelte" {
  import type { Component } from "svelte";
  const component: Component<Record<string, unknown>>;
  export default component;
}
declare module "*.css";
