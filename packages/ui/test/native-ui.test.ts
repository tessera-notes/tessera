// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("native interface setting", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });
  it("is on by default, like Obsidian's", async () => {
    const { nativeUi } = await import("../src/native-ui.svelte");
    expect(nativeUi.on).toBe(true);
  });
  it("remembers being turned off on this device", async () => {
    const m = await import("../src/native-ui.svelte");
    m.setNativeUi(false);
    expect(m.nativeUi.on).toBe(false);
    vi.resetModules();
    const again = await import("../src/native-ui.svelte");
    expect(again.nativeUi.on).toBe(false);
  });
});
