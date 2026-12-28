import { describe, expect, it } from "vitest";
import { calloutIcon } from "../src/render/callout-icons";

describe("calloutIcon", () => {
  it("gives each callout type the icon Obsidian documents for it", () => {
    expect(calloutIcon("note")).toBe("pencil");
    expect(calloutIcon("tip")).toBe("flame");
    expect(calloutIcon("warning")).toBe("triangle-alert");
    expect(calloutIcon("question")).toBe("circle-help");
    expect(calloutIcon("quote")).toBe("quote");
  });

  it("covers aliases, any case", () => {
    expect(calloutIcon("TLDR")).toBe(calloutIcon("abstract"));
    expect(calloutIcon("caution")).toBe(calloutIcon("warning"));
    expect(calloutIcon("error")).toBe(calloutIcon("danger"));
  });

  it("falls back to the note icon for unknown types", () => {
    expect(calloutIcon("my-custom")).toBe("pencil");
  });
});
