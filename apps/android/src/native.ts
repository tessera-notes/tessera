// Bridge to the app's own native plugin (android/app/src/main/java/.../TesseraStoragePlugin.java).

import { type PluginListenerHandle, registerPlugin } from "@capacitor/core";

export interface SharedText {
  text: string;
  subject?: string;
}

export interface TesseraStoragePlugin {
  /** True when the app may read and write shared storage ("all files access"). */
  hasAllFilesAccess(): Promise<{ granted: boolean }>;
  /** Open the system screen where the user grants "all files access". */
  requestAllFilesAccess(): Promise<void>;
  /** Atomically move `from` over `to` (absolute paths), replacing it. */
  moveReplace(opts: { from: string; to: string }): Promise<void>;
  /** Text shared from another app that has not been handled yet. */
  takePendingShare(): Promise<{ share?: SharedText }>;
  addListener(event: "shareReceived", cb: (s: SharedText) => void): Promise<PluginListenerHandle>;
  /** Absolute path of the shared Documents folder. */
  documentsPath(): Promise<{ path: string }>;
  /** Secrets encrypted with a key held by the Android Keystore. */
  secretGet(opts: { name: string }): Promise<{ value: string | null }>;
  secretSet(opts: { name: string; value: string }): Promise<void>;
  secretDelete(opts: { name: string }): Promise<void>;
}

export const TesseraStorage = registerPlugin<TesseraStoragePlugin>("TesseraStorage");
