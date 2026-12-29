import { describe, expect, it } from "vitest";
import { isPhone, trackScreen } from "../src/device";

describe("isPhone", () => {
  it("is a mobile screen whose short side is under 600 CSS px", () => {
    expect(isPhone({ mobile: true, width: 412, height: 915 })).toBe(true);
    expect(isPhone({ mobile: true, width: 915, height: 412 })).toBe(true);
  });
  it("is not a tablet or a desktop", () => {
    expect(isPhone({ mobile: true, width: 800, height: 1280 })).toBe(false);
    expect(isPhone({ mobile: false, width: 412, height: 915 })).toBe(false);
  });
});

describe("trackScreen", () => {
  const start = (width: number, height: number) => trackScreen(null, width, height);
  it("keeps the full height while the keyboard shrinks the window, so a tablet stays a tablet", () => {
    const s = trackScreen(start(1280, 800), 1280, 450);
    expect(s.fullHeight).toBe(800);
    expect(s.keyboardOpen).toBe(true);
    expect(isPhone({ mobile: true, width: s.width, height: s.fullHeight })).toBe(false);
  });
  it("sees the keyboard close again", () => {
    const s = trackScreen(trackScreen(start(412, 915), 412, 560), 412, 915);
    expect(s.keyboardOpen).toBe(false);
    expect(s.fullHeight).toBe(915);
  });
  it("takes the new size when the width changes (rotation)", () => {
    const s = trackScreen(start(800, 1280), 1280, 800);
    expect([s.width, s.fullHeight, s.keyboardOpen]).toEqual([1280, 800, false]);
  });
  it("does not call a small height change the keyboard", () => {
    expect(trackScreen(start(412, 915), 412, 860).keyboardOpen).toBe(false);
  });
});
