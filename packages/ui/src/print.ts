// Export to PDF and print: render the note's reading view into a print-only container.

import type { TesseraApp } from "./app.svelte";
import { renderMarkdownInto } from "./render/reading";

export async function printNote(app: TesseraApp, kind: "pdf" | "print"): Promise<void> {
  const file = app.workspace.activeFile;
  const view = app.workspace.activeMarkdownView;
  if (!file || !view) return;
  await view.flush();
  const text = view.getEditorValue();

  const container = document.createElement("div");
  container.className = "print";
  const page = container.createDiv("markdown-preview-view markdown-rendered");
  page.createEl("h1", { cls: "__title__", text: file.basename });
  const body = page.createDiv();
  renderMarkdownInto(app, body, text, file.path);
  document.body.append(container);
  document.body.classList.add("is-printing");
  // Let images, math and diagrams settle before printing.
  await waitForImages(container);
  await new Promise((r) => setTimeout(r, 300));
  try {
    if (kind === "pdf" && app.platform.exportPdf) {
      const path = await app.platform.exportPdf({
        name: file.basename,
        pageSize: "A4",
        landscape: false,
        margins: "default",
      });
      if (path) app.notice(`Exported to ${path}`);
    } else if (app.platform.print) {
      await app.platform.print();
    } else {
      window.print();
    }
  } finally {
    container.remove();
    document.body.classList.remove("is-printing");
  }
}

function waitForImages(el: HTMLElement) {
  const imgs = [...el.querySelectorAll("img")].filter((i) => !i.complete);
  return Promise.all(
    imgs.map(
      (i) =>
        new Promise((r) => {
          i.addEventListener("load", r, { once: true });
          i.addEventListener("error", r, { once: true });
          setTimeout(r, 3000);
        }),
    ),
  );
}
