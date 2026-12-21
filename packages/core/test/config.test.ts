import { describe, expect, test } from "vitest";
import { ConfigStore, MemoryAdapter } from "../src/index";

const tick = () => new Promise((r) => setTimeout(r, 0));

async function store(files: Record<string, string>) {
  const adapter = new MemoryAdapter(files);
  const cfg = new ConfigStore(adapter);
  await cfg.load(["app.json", "appearance.json", "core-plugins.json"]);
  return { adapter, cfg };
}

describe("config", () => {
  test("defaults fill missing keys, wrong types ignored", async () => {
    const { cfg } = await store({
      ".obsidian/app.json": '{"alwaysUpdateLinks": true, "tabSize": "big"}',
    });
    expect(cfg.app().alwaysUpdateLinks).toBe(true);
    expect(cfg.app().tabSize).toBe(4);
    expect(cfg.appearance().theme).toBe("system");
  });

  test("writes change only the given keys and keep unknown ones and order", async () => {
    const { adapter, cfg } = await store({
      ".obsidian/app.json": JSON.stringify({ zebra: { nested: [1] }, vimMode: false }, null, 2),
    });
    await cfg.set("app.json", { vimMode: true, newKey: "x" });
    expect(await adapter.read(".obsidian/app.json")).toBe(
      JSON.stringify({ zebra: { nested: [1] }, vimMode: true, newKey: "x" }, null, 2),
    );
  });

  test("a write re-reads the file so concurrent changes survive", async () => {
    const { adapter, cfg } = await store({ ".obsidian/app.json": '{"a": 1}' });
    // Obsidian writes a key while Tessera has the old copy in memory.
    await adapter.write(".obsidian/app.json", '{"a": 1, "fromObsidian": true}');
    await cfg.set("app.json", { b: 2 });
    expect(JSON.parse(await adapter.read(".obsidian/app.json"))).toEqual({
      a: 1,
      fromObsidian: true,
      b: 2,
    });
  });

  test("invalid json is left on disk untouched", async () => {
    const { adapter, cfg } = await store({ ".obsidian/app.json": "{oops" });
    expect(cfg.app().vimMode).toBe(false);
    expect(await adapter.read(".obsidian/app.json")).toBe("{oops");
  });

  test("external changes reload and notify; own writes do not", async () => {
    const { adapter, cfg } = await store({ ".obsidian/app.json": "{}" });
    const seen: string[] = [];
    cfg.on("changed", (f) => seen.push(f));
    await cfg.set("app.json", { vimMode: true });
    await adapter.externalWrite(".obsidian/app.json", await adapter.read(".obsidian/app.json"));
    await tick();
    expect(seen).toEqual([]);
    await adapter.externalWrite(".obsidian/app.json", '{"vimMode": false}');
    await tick();
    await tick();
    expect(seen).toEqual(["app.json"]);
    expect(cfg.app().vimMode).toBe(false);
  });

  test("core plugins in object and array form", async () => {
    const { cfg } = await store({
      ".obsidian/core-plugins.json": '{"backlink": true, "graph": false}',
    });
    expect([...cfg.enabledCorePlugins()]).toEqual(["backlink"]);
    await cfg.setCorePluginEnabled("graph", true);
    expect(cfg.enabledCorePlugins().has("graph")).toBe(true);

    const { cfg: c2, adapter: a2 } = await store({
      ".obsidian/core-plugins.json": '["backlink"]',
    });
    await c2.setCorePluginEnabled("outline", true);
    expect(JSON.parse(await a2.read(".obsidian/core-plugins.json"))).toEqual([
      "backlink",
      "outline",
    ]);
  });

  test("creates the config folder when missing", async () => {
    const { adapter, cfg } = await store({});
    await cfg.set("app.json", { vimMode: true });
    expect(await adapter.exists(".obsidian/app.json")).toBe(true);
  });
});
