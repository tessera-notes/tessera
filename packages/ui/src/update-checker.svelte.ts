// Update checks for the running app: on start and every 24 hours while the
// device setting "Check for updates automatically" is on (the default), and
// on demand from Settings, About. A new version is announced once.

import type { TesseraApp } from "./app.svelte";
import { compareVersions, fetchLatest, RELEASES_URL } from "./updates";

const AUTO_KEY = "tessera:update-check";
const SHOWN_KEY = "tessera:update-shown";
const DAY = 24 * 60 * 60 * 1000;

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the choice lasts until the app restarts.
  }
};

export const updates = $state({ auto: read(AUTO_KEY) !== "false", status: "" });

export function setAutoUpdate(on: boolean): void {
  updates.auto = on;
  write(AUTO_KEY, String(on));
}

function announce(app: TesseraApp, version: string, url: string) {
  app.notice(`Tessera ${version} is available`, 20000, { label: "Download", run: () => app.platform.openExternal(url) });
}

/** Check once. Automatic checks announce a new version once; a manual check
 * reports its result in the status line. */
export async function checkNow(app: TesseraApp, manual = false): Promise<void> {
  const running = app.platform.appVersion;
  if (!running) return;
  if (manual) updates.status = "Checking...";
  const latest = await fetchLatest((u, i) => fetch(u, i), app.platform.updateUrl ?? RELEASES_URL);
  const newer = latest && compareVersions(latest.version, running) > 0 ? latest : null;
  if (manual) {
    updates.status = !latest
      ? "Could not check for updates."
      : newer
        ? `Tessera ${newer.version} is available.`
        : `Tessera ${running} is the latest version.`;
    if (newer) announce(app, newer.version, newer.url);
    return;
  }
  if (newer && read(SHOWN_KEY) !== newer.version) {
    write(SHOWN_KEY, newer.version);
    announce(app, newer.version, newer.url);
  }
}

/** Automatic checks for an open vault; returns a function that stops them. */
export function startUpdateChecks(app: TesseraApp): () => void {
  if (updates.auto) void checkNow(app);
  const timer = setInterval(() => updates.auto && void checkNow(app), DAY);
  return () => clearInterval(timer);
}
