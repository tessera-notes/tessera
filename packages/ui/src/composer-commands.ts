// Note composer commands: merge the current note into another, extract a selection or heading.

import { headingSection, mergeNotes, type TFile } from "@tessera-notes/core";
import type { TesseraApp } from "./app.svelte";

export function registerComposerCommands(app: TesseraApp) {
  const c = app.commands;
  const ws = app.workspace;
  const on = () => app.corePluginEnabled("note-composer");

  const otherNotes = (except: TFile) =>
    app.vault
      .getMarkdownFiles()
      .filter((f) => f !== except)
      .sort((a, b) => b.stat.mtime - a.stat.mtime);

  /** Make a new note (in the default location) for extracted text. */
  async function newNote(name: string, sourcePath: string): Promise<TFile | null> {
    const clean = name.replace(/[\\/:]/g, " ").trim();
    if (!clean) return null;
    const folder = app.fileManager.getNewFileParent(sourcePath);
    const path = app.fileManager.getAvailablePath(folder.path, clean, "md");
    return app.vault.create(path, "");
  }

  async function appendTo(file: TFile, text: string) {
    await app.vault.process(file, (t) => {
      const sep = t.length === 0 || t.endsWith("\n\n") ? "" : t.endsWith("\n") ? "\n" : "\n\n";
      return t + sep + text;
    });
  }

  c.add({
    id: "note-composer:merge-file",
    name: "Note composer: Merge current file with another file...",
    checkCallback: (checking) => {
      const src = ws.activeFile;
      if (!src || src.extension !== "md" || !on()) return false;
      if (checking) return true;
      app.suggest = {
        placeholder: `Merge "${src.basename}" into...`,
        items: otherNotes(src).map((f) => ({
          key: f.path,
          title: f.path.replace(/\.md$/, ""),
          run: async () => {
            const ok = await app.confirm(
              "Merge notes",
              `Append "${src.basename}" to "${f.basename}", update links to it, and delete "${src.basename}"?`,
              "Merge",
            );
            if (!ok) return;
            await ws.activeMarkdownView?.flush();
            const opt = app.config.app().trashOption;
            await mergeNotes(app.vault, app.fileManager, src, f, (file) =>
              opt === "none" ? app.vault.delete(file) : app.vault.trash(file, opt === "system"),
            );
            await ws.openFile(f);
          },
        })),
      };
      return true;
    },
  });

  const extract =
    (getRange: () => { from: number; to: number; text: string; name?: string } | null) =>
    (checking: boolean) => {
      const view = ws.activeMarkdownView;
      const cm = view?.sourceEditorView();
      const src = ws.activeFile;
      if (!view || !cm || !src || !on()) return false;
      const range = getRange();
      if (!range || !range.text.trim()) return false;
      if (checking) return true;
      const replaceWithLink = (target: TFile) => {
        const link = app.fileManager.generateMarkdownLink(target, src.path);
        cm.dispatch({
          changes: {
            from: range.from,
            to: range.to,
            insert: link + (range.text.endsWith("\n") ? "\n" : ""),
          },
        });
      };
      const createWith = async (name: string) => {
        const f = await newNote(name, src.path);
        if (!f) return;
        await app.vault.modify(f, range.text.trimEnd() + "\n");
        replaceWithLink(f);
      };
      // A heading names its own note.
      if (range.name) {
        void createWith(range.name);
        return true;
      }
      const items = otherNotes(src).map((f) => ({
        key: f.path,
        title: f.path.replace(/\.md$/, ""),
        note: "Append to this note",
        run: async () => {
          await appendTo(f, range.text);
          replaceWithLink(f);
        },
      }));
      app.suggest = {
        placeholder: "Extract selection into... (type a new name)",
        items,
        onCreate: (name) => void createWith(name),
        createLabel: "Create new note with this text",
      };
      return true;
    };

  c.add({
    id: "note-composer:split-file",
    name: "Note composer: Extract current selection...",
    checkCallback: extract(() => {
      const cm = ws.activeMarkdownView?.sourceEditorView();
      if (!cm) return null;
      const { from, to } = cm.state.selection.main;
      if (from === to) return null;
      return { from, to, text: cm.state.sliceDoc(from, to) };
    }),
  });

  c.add({
    id: "note-composer:extract-heading",
    name: "Note composer: Extract this heading...",
    checkCallback: (checking) => {
      const cm = ws.activeMarkdownView?.sourceEditorView();
      const f = ws.activeFile;
      if (!cm || !f) return false;
      const text = cm.state.doc.toString();
      const headings = app.metadataCache.getFileCache(f)?.headings ?? [];
      const section = headingSection(text, headings, cm.state.selection.main.head);
      if (!section) return false;
      const h = headings.find((x) => x.position.start.offset === section.from);
      const body = text.slice(section.from, section.to).replace(/^#{1,6}[^\n]*\n?/, "");
      const name = h?.heading ?? "Untitled";
      if (checking) return on();
      // Keep the heading line in place and move what is under it.
      const headingEnd = text.indexOf("\n", section.from);
      const from = headingEnd < 0 ? section.to : headingEnd + 1;
      void extract(() => ({ from, to: section.to, text: body, name }))(false);
      return true;
    },
  });
}
