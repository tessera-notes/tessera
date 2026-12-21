// Access to Node and Electron from the privileged renderer, at runtime, so bundlers leave it alone.

type NodeRequire = (id: string) => unknown;

export function nodeRequire<T>(id: string): T {
  const req = (globalThis as { require?: NodeRequire }).require;
  if (!req) throw new Error(`Node module "${id}" is not available here`);
  return req(id) as T;
}

/** Environment variables (process.env is rewritten by the bundler, so read it through Node). */
export function env(name: string): string | undefined {
  return nodeRequire<typeof import("node:process")>("node:process").env[name];
}

export const electron = () => nodeRequire<typeof import("electron")>("electron");
