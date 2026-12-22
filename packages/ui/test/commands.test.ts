import { describe, expect, test } from "vitest";
import {
  CommandManager,
  formatHotkey,
  hotkeyMatches,
  type KeyInfo,
  parseHotkeyOverrides,
} from "../src/commands";

const key = (k: string, mods: Partial<KeyInfo> = {}, code?: string): KeyInfo => ({
  key: k,
  code,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe("hotkey matching", () => {
  test("Mod is Ctrl off Mac and Meta on Mac", () => {
    const hk = { modifiers: ["Mod" as const], key: "P" };
    expect(hotkeyMatches(hk, key("p", { ctrlKey: true }, "KeyP"), false)).toBe(true);
    expect(hotkeyMatches(hk, key("p", { metaKey: true }, "KeyP"), false)).toBe(false);
    expect(hotkeyMatches(hk, key("p", { metaKey: true }, "KeyP"), true)).toBe(true);
  });

  test("extra modifiers do not match", () => {
    const hk = { modifiers: ["Mod" as const], key: "F" };
    expect(hotkeyMatches(hk, key("F", { ctrlKey: true, shiftKey: true }, "KeyF"), false)).toBe(
      false,
    );
  });

  test("letters use the physical key, so Shift and layouts agree", () => {
    const hk = { modifiers: ["Mod" as const, "Shift" as const], key: "F" };
    expect(hotkeyMatches(hk, key("F", { ctrlKey: true, shiftKey: true }, "KeyF"), false)).toBe(
      true,
    );
  });

  test("named keys", () => {
    const hk = { modifiers: ["Mod" as const, "Alt" as const], key: "ArrowLeft" };
    expect(hotkeyMatches(hk, key("ArrowLeft", { ctrlKey: true, altKey: true }), false)).toBe(true);
    expect(formatHotkey(hk, false)).toBe("Ctrl + Alt + \u2190");
  });
});

describe("CommandManager", () => {
  test("user overrides replace defaults; empty list removes them", () => {
    const cm = new CommandManager();
    let ran = "";
    cm.add({
      id: "a",
      name: "A",
      hotkeys: [{ modifiers: ["Mod"], key: "A" }],
      callback: () => void (ran = "a"),
    });
    cm.add({
      id: "b",
      name: "B",
      hotkeys: [{ modifiers: ["Mod"], key: "B" }],
      callback: () => void (ran = "b"),
    });
    cm.setOverrides({ a: [{ modifiers: ["Alt"], key: "A" }], b: [] });
    expect(cm.handleKey(key("a", { ctrlKey: true }, "KeyA"))).toBe(false);
    expect(cm.handleKey(key("a", { altKey: true }, "KeyA"))).toBe(true);
    expect(ran).toBe("a");
    expect(cm.handleKey(key("b", { ctrlKey: true }, "KeyB"))).toBe(false);
  });

  test("checkCallback hides unavailable commands", () => {
    const cm = new CommandManager();
    let enabled = false;
    cm.add({
      id: "x",
      name: "X",
      checkCallback: (checking) => (checking ? enabled : (enabled = true)),
    });
    expect(cm.list()).toEqual([]);
    expect(cm.execute("x")).toBe(false);
    enabled = true;
    expect(cm.list().map((c) => c.id)).toEqual(["x"]);
  });

  test("recently used commands come first", () => {
    const cm = new CommandManager();
    cm.add({ id: "a", name: "Alpha", callback: () => {} });
    cm.add({ id: "z", name: "Zulu", callback: () => {} });
    cm.execute("z");
    expect(cm.list().map((c) => c.id)).toEqual(["z", "a"]);
  });

  test("parses hotkeys.json and skips junk", () => {
    expect(
      parseHotkeyOverrides({
        "editor:toggle-bold": [{ modifiers: ["Mod", "Shift"], key: "B" }, { nope: 1 }],
        bad: "x",
        "app:go-back": [],
      }),
    ).toEqual({
      "editor:toggle-bold": [{ modifiers: ["Mod", "Shift"], key: "B" }],
      "app:go-back": [],
    });
  });
});
