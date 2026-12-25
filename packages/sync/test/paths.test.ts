import { describe, expect, it } from "vitest";
import { conflictCopyPath } from "../src/paths";

const when = new Date(2026, 11, 25, 9, 5);
const free = () => false;

describe("conflictCopyPath", () => {
  it("names the copy after the device, beside the original", () => {
    expect(conflictCopyPath("dir/a.md", "Laptop", when, free)).toBe("dir/a (conflicted copy Laptop 202612250905).md");
  });

  it("strips control and bidi characters from a name the server reported, and keeps at most 40 characters", () => {
    const hostile = "evil\u202Egpj.exe\u0000\u0007\n\u2066x\u2069\u200F" + "y".repeat(60);
    const p = conflictCopyPath("a.md", hostile, when, free);
    const name = /^a \(conflicted copy (.*) 202612250905\)\.md$/.exec(p)![1]!;
    expect(name).not.toMatch(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
    expect(name.startsWith("evilgpj.exex")).toBe(true);
    expect([...name]).toHaveLength(40);
  });

  it("falls back to device for a name of nothing but stripped characters", () => {
    expect(conflictCopyPath("a.md", "\u202E\u0000 ", when, free)).toBe("a (conflicted copy device 202612250905).md");
  });
});
