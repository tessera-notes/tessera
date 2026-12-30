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
  /** App version shown on the start page ("0.0.1"). */
  readonly appVersion?: string;
  /** Dev and tests only: where to look for the latest release instead of GitHub. */
  readonly updateUrl?: string;
  /** The user's Documents folder, where Quick start puts new vaults. */
  documentsPath?(): Promise<string>;
  /** Whether anything (file or folder) exists at an absolute path. */
  pathExists?(path: string): Promise<boolean>;
  /** Create the folder `<parent>/<name>` for a new vault and return its path.
   * Throws `VaultExistsError` if anything is already there. */
  createVault?(parent: string, name: string): Promise<string>;
  /** Ask the user for the folder a new vault goes inside. */
  pickParentFolder?(): Promise<string | null>;
  /** Names of the folders directly inside `parent` (Android open list). */
  listFolders?(parent: string): Promise<string[]>;
  /** Permission to use shared storage, where the system asks for it (Android
   * "All files access"). `request` shows the system screen and resolves with
   * the answer once the user is back. */
  storageAccess?: { granted(): Promise<boolean>; request(): Promise<boolean> };
  /** The window frame in use: "hidden" when the app draws the window
   * buttons in the tab row (Obsidian's default on Linux), "native" for the
   * system's frame. A change applies after a restart. */
  readonly frameStyle?: "hidden" | "native";
  /** The frame chosen in settings, which may differ until the restart. */
  readonly savedFrameStyle?: "hidden" | "native";
  setFrameStyle?(style: "hidden" | "native"): Promise<void>;
  /** The window's own buttons, for a frame the app draws. */
  windowControls?: {
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
    isMaximized(): Promise<boolean>;
    onMaximizedChange(cb: (maximized: boolean) => void): () => void;
  };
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
  /** Android's back button. The callback returns false when the app has
   * nothing to close or go back to, and the shell then leaves the app. */
  onBackButton?(cb: () => boolean): void;
  /** Android: light system bar icons on a dark theme, dark icons on a light one. */
  setSystemBarsDark?(dark: boolean): void;
}
