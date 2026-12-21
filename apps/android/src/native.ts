// Bridge to the app's own native plugin (android/app/src/main/java/.../TesseraStoragePlugin.java).

import { registerPlugin } from "@capacitor/core";

export interface TesseraStoragePlugin {
  /** True when the app may read and write shared storage ("all files access"). */
  hasAllFilesAccess(): Promise<{ granted: boolean }>;
  /** Open the system screen where the user grants "all files access". */
  requestAllFilesAccess(): Promise<void>;
  /** Atomically move `from` over `to` (absolute paths), replacing it. */
  moveReplace(opts: { from: string; to: string }): Promise<void>;
  /** Absolute path of the shared Documents folder. */
  documentsPath(): Promise<{ path: string }>;
}

export const TesseraStorage = registerPlugin<TesseraStoragePlugin>("TesseraStorage");
