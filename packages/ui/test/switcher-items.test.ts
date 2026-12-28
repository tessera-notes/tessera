import { describe, expect, it } from "vitest";
import { wantsCreateRow } from "../src/switcher-items";

describe("wantsCreateRow", () => {
  it("on desktop, only when nothing matches (Shift+Enter creates otherwise)", () => {
    expect(wantsCreateRow({ query: "Ro", matches: 2, exact: false, mobile: false })).toBe(false);
    expect(wantsCreateRow({ query: "Zz", matches: 0, exact: false, mobile: false })).toBe(true);
  });
  it("on a phone, whenever no note has that exact name (no Shift+Enter on soft keyboards)", () => {
    expect(wantsCreateRow({ query: "Ro", matches: 2, exact: false, mobile: true })).toBe(true);
    expect(wantsCreateRow({ query: "Roadmap", matches: 1, exact: true, mobile: true })).toBe(false);
  });
  it("never for an empty query", () => {
    expect(wantsCreateRow({ query: "  ", matches: 0, exact: false, mobile: true })).toBe(false);
  });
});
