// Saving text shared from other apps into a note.

import {
  DAILY_DEFAULTS,
  getOrCreateDailyNote,
  TEMPLATE_DEFAULTS,
  type TFile,
} from "@tessera-notes/core";
import type { TesseraApp } from "./app.svelte";

export function sharedTextToMarkdown(s: { text: string; subject?: string }): string {
  const text = s.text.trim();
  if (/^https?:\/\/\S+$/.test(text))
    return s.subject ? `[${s.subject.replace(/[[\]]/g, "")}](${text})` : `<${text}>`;
  return text;
}

async function append(app: TesseraApp, file: TFile, md: string) {
  await app.vault.process(file, (t) => {
    const sep = t.length === 0 || t.endsWith("\n\n") ? "" : t.endsWith("\n") ? "\n" : "\n\n";
    return t + sep + md + "\n";
  });
  await app.workspace.openFile(file);
  app.notice(`Saved to "${file.basename}".`);
}

export function askWhereToSave(app: TesseraApp, s: { text: string; subject?: string }) {
  const md = sharedTextToMarkdown(s);
  const items: NonNullable<TesseraApp["suggest"]>["items"] = [];
  if (app.corePluginEnabled("daily-notes")) {
    items.push({
      key: "__daily__",
      title: "Today's daily note",
      run: async () => {
        const { file } = await getOrCreateDailyNote(
          app.vault,
          new Date(),
          app.pluginSettings("daily-notes.json", DAILY_DEFAULTS),
          app.pluginSettings("templates.json", TEMPLATE_DEFAULTS),
        );
        await append(app, file, md);
      },
    });
  }
  const recent = [
    ...app.workspace.recentFiles,
    ...app.vault.getMarkdownFiles().sort((a, b) => b.stat.mtime - a.stat.mtime),
  ];
  for (const f of [...new Set(recent)].slice(0, 50)) {
    items.push({
      key: f.path,
      title: f.path.replace(/\.md$/, ""),
      run: () => void append(app, f, md),
    });
  }
  app.suggest = {
    placeholder: "Save shared text to...",
    items,
    createLabel: "Create new note",
    onCreate: async (name) => {
      const folder = app.fileManager.getNewFileParent(app.workspace.activeFile?.path ?? "");
      const path = app.fileManager.getAvailablePath(
        folder.path,
        name.replace(/[\\/:]/g, " "),
        "md",
      );
      const file = await app.vault.create(path, "");
      await append(app, file, md);
    },
  };
}
