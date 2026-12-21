// Paste and drop: files become attachments, vault files dragged in become links.

import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorHost, VAULT_PATH_MIME } from "./host";

/** A name for pasted images, which arrive without a useful file name. */
export function pastedImageName(type: string, now = new Date()): string {
  const ext = type.split("/")[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") ?? "png";
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `Pasted image ${stamp}.${ext}`;
}

async function insertFiles(view: EditorView, files: File[], pos: number, pasted: boolean) {
  const host = view.state.facet(editorHost);
  const links: string[] = [];
  for (const file of files) {
    const name =
      pasted && (!file.name || file.name === "image.png") && file.type.startsWith("image/")
        ? pastedImageName(file.type)
        : file.name;
    const link = await host.saveAttachment(name, await file.arrayBuffer());
    if (link) links.push(link);
  }
  if (!links.length) return;
  const insert = links.join("\n");
  view.dispatch({
    changes: { from: pos, to: pasted ? view.state.selection.main.to : pos, insert },
    selection: { anchor: pos + insert.length },
    userEvent: pasted ? "input.paste" : "input.drop",
  });
}

export function attachmentHandling(): Extension {
  return EditorView.domEventHandlers({
    paste(e, view) {
      const files = [...(e.clipboardData?.files ?? [])];
      if (!files.length) return false;
      e.preventDefault();
      void insertFiles(view, files, view.state.selection.main.from, true);
      return true;
    },
    drop(e, view) {
      const dt = e.dataTransfer;
      if (!dt) return false;
      const pos =
        view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head;
      const vaultPaths = dt.getData(VAULT_PATH_MIME);
      if (vaultPaths) {
        e.preventDefault();
        const host = view.state.facet(editorHost);
        const links = vaultPaths
          .split("\n")
          .map((p) => host.linkForVaultPath(p))
          .filter((l): l is string => !!l);
        if (links.length) {
          const insert = links.join("\n");
          view.dispatch({
            changes: { from: pos, insert },
            selection: { anchor: pos + insert.length },
          });
        }
        return true;
      }
      const files = [...dt.files];
      if (!files.length) return false;
      e.preventDefault();
      void insertFiles(view, files, pos, false);
      return true;
    },
  });
}
