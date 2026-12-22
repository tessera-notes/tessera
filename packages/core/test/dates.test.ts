import { expect, test } from "vitest";
import { formatDate, parseDate } from "../src/dates";

const d = new Date(2026, 11, 22, 5, 7, 9, 45); // Tuesday 22 December 2026, 05:07:09.045

test("common Obsidian formats", () => {
  expect(formatDate(d, "YYYY-MM-DD")).toBe("2026-12-22");
  expect(formatDate(d, "dddd, MMMM Do YYYY")).toBe("Tuesday, December 22nd 2026");
  expect(formatDate(d, "ddd D MMM YY")).toBe("Tue 22 Dec 26");
  expect(formatDate(d, "HH:mm")).toBe("05:07");
  expect(formatDate(d, "h:mm A")).toBe("5:07 AM");
  expect(formatDate(d, "YYYYMMDDHHmm")).toBe("202612220507");
  expect(formatDate(d, "[Week] WW, gggg")).toBe("Week 52, 2026");
  expect(formatDate(d, "[Today is] dddd")).toBe("Today is Tuesday");
  expect(formatDate(d, "Q DDD")).toBe("4 356");
});

test("ordinals", () => {
  expect(formatDate(new Date(2026, 0, 1), "Do")).toBe("1st");
  expect(formatDate(new Date(2026, 0, 2), "Do")).toBe("2nd");
  expect(formatDate(new Date(2026, 0, 3), "Do")).toBe("3rd");
  expect(formatDate(new Date(2026, 0, 11), "Do")).toBe("11th");
  expect(formatDate(new Date(2026, 0, 23), "Do")).toBe("23rd");
});

test("ISO week at year boundaries", () => {
  expect(formatDate(new Date(2027, 0, 1), "GGGG-[W]WW")).toBe("2026-W53");
  expect(formatDate(new Date(2025, 11, 29), "GGGG-[W]WW")).toBe("2026-W01");
});

test("parse round trips", () => {
  for (const f of [
    "YYYY-MM-DD",
    "DD.MM.YYYY",
    "dddd, MMMM Do YYYY",
    "YYYYMMDDHHmm",
    "[Daily] YYYY-MM-DD",
  ]) {
    const s = formatDate(d, f);
    const back = parseDate(s, f)!;
    expect(formatDate(back, f)).toBe(s);
  }
  expect(parseDate("2026-02-30", "YYYY-MM-DD")).toBeNull();
  expect(parseDate("not a date", "YYYY-MM-DD")).toBeNull();
});
