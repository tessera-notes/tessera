// Restoring an older version never loses what the file holds now: it is kept
// on this device before it is overwritten.

import { type FileRecovery, type TFile, type Vault } from "@tessera-notes/core";

/** The bytes as text, or null when writing that text back would not give the
 * same bytes (an attachment). */
export function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export const bufferOf = (bytes: Uint8Array) => bytes.slice().buffer as ArrayBuffer;

/** Where the replaced content went. */
export type Kept = { snapshot: true } | { trash: string };

/** `.trash/<name> (before restore YYYYMMDDHHmm).<ext>`, a local copy that
 * never syncs. */
async function copyToTrash(vault: Vault, file: TFile, bytes: Uint8Array, now: number): Promise<string> {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
  const ext = file.extension ? `.${file.extension}` : "";
  const stem = `.trash/${file.basename} (before restore ${stamp})`;
  if (!(await vault.adapter.exists(".trash"))) await vault.adapter.mkdir(".trash");
  let path = stem + ext;
  for (let i = 1; await vault.adapter.exists(path); i++) path = `${stem} ${i}${ext}`;
  await vault.adapter.writeBinary(path, bufferOf(bytes));
  return path;
}

/** Keep the current content, then overwrite it: as a file recovery snapshot
 * when it is text and that works, otherwise as a copy in `.trash`. Nothing
 * is overwritten when neither works. */
export async function overwriteKeeping(
  vault: Vault,
  recovery: FileRecovery | null,
  file: TFile,
  bytes: Uint8Array,
  now = Date.now(),
): Promise<Kept> {
  const current = new Uint8Array(await vault.readBinary(file));
  const currentText = textOf(current);
  let kept: Kept | null = null;
  if (recovery && currentText !== null) {
    try {
      await recovery.snapshotContent(file.path, currentText, true);
      kept = { snapshot: true };
    } catch {
      // A trash copy instead.
    }
  }
  if (!kept) {
    try {
      kept = { trash: await copyToTrash(vault, file, current, now) };
    } catch (e) {
      throw new Error(`The current content could not be kept, so nothing was restored: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
  const text = textOf(bytes);
  if (text !== null) await vault.modify(file, text);
  else await vault.modifyBinary(file, bufferOf(bytes));
  return kept;
}
