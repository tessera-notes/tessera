import { describe, expect, test } from "vitest";
import {
  applyTemplate,
  getOrCreateDailyNote,
  listDailyNotes,
  MemoryAdapter,
  randomNote,
  uniqueNotePath,
  Vault,
  DAILY_DEFAULTS,
  TEMPLATE_DEFAULTS,
  UNIQUE_DEFAULTS,
} from "../src/index";

const d = new Date(2026, 11, 22, 9, 30);

async function vaultOf(files: Record<string, string>) {
  const v = new Vault(new MemoryAdapter(files));
  await v.load();
  return v;
}

test("template variables", () => {
  expect(
    applyTemplate("# {{title}}\n{{date}} {{time}} {{date:dddd}} {{ DATE : YYYY }} {{other}}", {
      title: "Note",
      date: d,
    }),
  ).toBe("# Note\n2026-12-22 09:30 Tuesday 2026 {{other}}");
});

describe("daily notes", () => {
  test("created in the folder from the template, then reused", async () => {
    const v = await vaultOf({ "Templates/Daily.md": "# {{title}}\nCreated {{time}}" });
    const s = { ...DAILY_DEFAULTS, folder: "Journal", template: "Templates/Daily" };
    const a = await getOrCreateDailyNote(v, d, s, TEMPLATE_DEFAULTS);
    expect(a.created).toBe(true);
    expect(a.file.path).toBe("Journal/2026-12-22.md");
    expect(await v.read(a.file)).toBe("# 2026-12-22\nCreated 09:30");
    const b = await getOrCreateDailyNote(v, d, s, TEMPLATE_DEFAULTS);
    expect(b.created).toBe(false);
    expect(b.file).toBe(a.file);
  });

  test("formats with folders, and listing by date", async () => {
    const v = await vaultOf({
      "J/2026/12/2026-12-21.md": "",
      "J/2026/12/2026-12-22.md": "",
      "J/other.md": "",
    });
    const s = { ...DAILY_DEFAULTS, folder: "J", format: "YYYY/MM/YYYY-MM-DD" };
    expect(listDailyNotes(v, s).map((x) => x.file.path)).toEqual([
      "J/2026/12/2026-12-21.md",
      "J/2026/12/2026-12-22.md",
    ]);
  });
});

test("unique notes get a counter when the name is taken", async () => {
  const v = await vaultOf({ "202612220930.md": "" });
  expect(uniqueNotePath(v, d, UNIQUE_DEFAULTS)).toBe("202612220930 1.md");
});

test("random note skips the current one", async () => {
  const v = await vaultOf({ "a.md": "", "b.md": "" });
  const a = v.getFileByPath("a.md");
  for (let i = 0; i < 5; i++) expect(randomNote(v, a)?.path).toBe("b.md");
});
