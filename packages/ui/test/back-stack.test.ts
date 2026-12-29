import { describe, expect, it } from "vitest";
import { BackStack } from "../src/back-stack";

describe("BackStack (Android back button)", () => {
  it("closes the most recently opened thing first", () => {
    const s = new BackStack();
    const closed: string[] = [];
    s.push(() => closed.push("drawer"));
    s.push(() => closed.push("switcher"));
    expect(s.handle()).toBe(true);
    expect(closed).toEqual(["switcher"]);
  });
  it("forgets a closer once its thing is closed some other way", () => {
    const s = new BackStack();
    const closed: string[] = [];
    s.push(() => closed.push("drawer"));
    const off = s.push(() => closed.push("switcher"));
    off();
    s.handle();
    expect(closed).toEqual(["drawer"]);
  });
  it("returns false when nothing is open, so the caller goes back in history or leaves", () => {
    expect(new BackStack().handle()).toBe(false);
  });
});
