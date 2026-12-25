// What the UI needs from the shell it runs in (Electron on desktop, Capacitor on Android).

import type { DataAdapter } from "@tessera-notes/core";
import type { SecretStore } from "@tessera-notes/sync";

export interface RecentVault {
  path: string;
  name: string;
  lastOpened: number;
}

export interface Platform {
  readonly isMobile: boolean;
  /** "linux", "android", ... used for body classes. */
  readonly os: string;
  /** Ask the user for a folder to open as a vault. `suggestedName`: offer a
   * new, empty folder with (about) this name as the default choice. */
  pickVaultFolder(opts?: { suggestedName?: string }): Promise<string | null>;
  /** Create a folder for a new vault inside a parent chosen by the user. */
  createVaultFolder?(name: string): Promise<string | null>;
  createAdapter(vaultPath: string): DataAdapter;
  /** URL the renderer can load for a vault file (images, PDFs, media). */
  resourceUrl(vaultPath: string, filePath: string): string;
  openExternal(url: string): void;
  showInFolder?(vaultPath: string, filePath: string): void;
  loadRecentVaults(): Promise<RecentVault[]>;
  saveRecentVaults(list: RecentVault[]): Promise<void>;
  /** Vault to open on start, if the shell was told one (tests, "open with"). */
  initialVault?(): string | null;
  /** Save the current window as a PDF (the app shows only the note while printing). */
  exportPdf?(opts: {
    name: string;
    pageSize: string;
    landscape: boolean;
    margins: string;
  }): Promise<string | null>;
  print?(): Promise<boolean>;
  /** Register the function that saves everything before the window or app closes. */
  onBeforeClose?(save: () => Promise<void>): void;
  /** Text or links shared into the app from elsewhere (Android share sheet). */
  onShare?(cb: (s: { text: string; subject?: string }) => void): void;
  /** Secrets protected by the system keystore (sync keys). Undefined when the
   * device has no keystore: sync then asks for the password at each start. */
  secrets?: SecretStore;
  /** Device name shown in the sync devices list. */
  deviceName?: string;
  /** Invite links (tessera://invite?...) opened with the app, at launch or
   * while it runs. The link holds a secret: never log it. */
  onInviteLink?(cb: (url: string) => void): void;
  /** Called when the app comes back to the foreground (mobile). Returns an unsubscribe function. */
  onResume?(cb: () => void): () => void;
}
