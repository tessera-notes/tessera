// Obsidian's Android "Native interface" setting: Android-style bars, menus and
// settings on phones. Kept on this device (not in the vault), on by default.

const KEY = "tessera:native-interface";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) !== "false";
  } catch {
    return true;
  }
}

export const nativeUi = $state({ on: load() });

export function setNativeUi(on: boolean): void {
  nativeUi.on = on;
  try {
    localStorage.setItem(KEY, String(on));
  } catch {
    // Storage unavailable: the choice lasts until the app restarts.
  }
}
