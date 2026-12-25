import { ConfigStore, MemoryAdapter } from "@tessera-notes/core";
import { describe, expect, test, vi } from "vitest";
import { followConfigWrites } from "../src/sync/config-writes";

/** Stands in for the engine's "config-written" event. */
function emitter() {
  const listeners = new Set<(...a: unknown[]) => void>();
  return {
    on(event: string, cb: (...a: unknown[]) => void) {
      if (event !== "config-written") throw new Error(`unexpected event ${event}`);
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    emit: (path: string) => listeners.forEach((cb) => cb(path)),
  };
}

async function setup() {
  // Writes through the adapter fire no watch events, as on Android.
  const adapter = new MemoryAdapter({ ".obsidian/app.json": '{"vimMode":false}' });
  const config = new ConfigStore(adapter);
  await config.load(["app.json", "core-plugins.json"]);
  const engine = emitter();
  const changed: string[] = [];
  config.on("changed", (f) => changed.push(f));
  const off = followConfigWrites(engine, config);
  return { adapter, config, engine, changed, off };
}

describe("followConfigWrites", () => {
  test("a settings file sync wrote is loaded again and reported", async () => {
    const { adapter, config, engine, changed } = await setup();
    await adapter.write(".obsidian/app.json", '{"vimMode":true}');
    engine.emit(".obsidian/app.json");
    await vi.waitFor(() => expect(changed).toEqual(["app.json"]));
    expect(config.app().vimMode).toBe(true);
  });

  test("the app's next save builds on what sync wrote", async () => {
    const { adapter, config, engine, changed } = await setup();
    await adapter.write(".obsidian/core-plugins.json", '{"sync":false,"outline":true}');
    engine.emit(".obsidian/core-plugins.json");
    await vi.waitFor(() => expect(changed).toEqual(["core-plugins.json"]));
    // What the app reads before saving its own change.
    expect(config.getRaw("core-plugins.json")).toEqual({ sync: false, outline: true });
    expect(config.enabledCorePlugins().has("sync")).toBe(false);
  });

  test("a settings file sync removed reads as empty", async () => {
    const { adapter, config, engine, changed } = await setup();
    await adapter.remove(".obsidian/app.json");
    engine.emit(".obsidian/app.json");
    await vi.waitFor(() => expect(changed).toEqual(["app.json"]));
    expect(config.getRaw("app.json")).toEqual({});
  });

  test("files the store does not load are left alone, and stopping ends it", async () => {
    const { adapter, engine, changed, off } = await setup();
    engine.emit(".obsidian/snippets/a.css");
    engine.emit("notes/app.json");
    off();
    await adapter.write(".obsidian/app.json", '{"vimMode":true}');
    engine.emit(".obsidian/app.json");
    await new Promise((r) => setTimeout(r, 20));
    expect(changed).toEqual([]);
  });
});
