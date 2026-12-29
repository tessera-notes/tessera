import { describe, expect, it } from "vitest";
import { isPhone } from "../src/device";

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
