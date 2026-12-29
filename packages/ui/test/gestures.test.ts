import { describe, expect, it } from "vitest";
import { drawerSwipe } from "../src/gestures";

describe("drawerSwipe", () => {
  it("opens the left drawer for a rightward swipe that starts anywhere on the note", () => {
    expect(drawerSwipe({ x: 6, y: 400, scrollable: false }, { x: 90, y: 410 })).toBe("left");
    expect(drawerSwipe({ x: 150, y: 400, scrollable: false }, { x: 260, y: 405 })).toBe("left");
  });
  it("opens the right drawer for a leftward swipe", () => {
    expect(drawerSwipe({ x: 300, y: 400, scrollable: false }, { x: 200, y: 405 })).toBe("right");
  });
  it("ignores mostly vertical moves and short ones", () => {
    expect(drawerSwipe({ x: 100, y: 400, scrollable: false }, { x: 160, y: 520 })).toBeNull();
    expect(drawerSwipe({ x: 100, y: 400, scrollable: false }, { x: 130, y: 400 })).toBeNull();
  });
  it("ignores a swipe that starts inside something that scrolls sideways (a table, code)", () => {
    expect(drawerSwipe({ x: 100, y: 400, scrollable: true }, { x: 220, y: 400 })).toBeNull();
  });
});
