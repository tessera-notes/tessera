import { describe, expect, it } from "vitest";
import { edgeSwipe } from "../src/gestures";

const W = 412;
describe("edgeSwipe", () => {
  it("opens the left drawer for a rightward swipe that starts at the left edge", () => {
    expect(edgeSwipe({ x: 6, y: 400, scrollable: false }, { x: 90, y: 410 }, W)).toBe("left");
  });
  it("opens the right drawer for a leftward swipe from the right edge", () => {
    expect(edgeSwipe({ x: 406, y: 400, scrollable: false }, { x: 320, y: 405 }, W)).toBe("right");
  });
  it("ignores swipes that start away from the edges", () => {
    expect(edgeSwipe({ x: 120, y: 400, scrollable: false }, { x: 250, y: 400 }, W)).toBeNull();
  });
  it("ignores mostly vertical moves and short ones", () => {
    expect(edgeSwipe({ x: 6, y: 400, scrollable: false }, { x: 60, y: 520 }, W)).toBeNull();
    expect(edgeSwipe({ x: 6, y: 400, scrollable: false }, { x: 30, y: 400 }, W)).toBeNull();
  });
  it("ignores a swipe that starts inside something that scrolls sideways (a table, code)", () => {
    expect(edgeSwipe({ x: 6, y: 400, scrollable: true }, { x: 90, y: 400 }, W)).toBeNull();
  });
});
