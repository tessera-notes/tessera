// Texts for the server admin section.

import type { HousekeepingReport, SignupMode } from "@tessera-notes/sync";

export const SIGNUP_MODES: { value: SignupMode; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "invite", label: "Only with a sign-up code or vault invite" },
  { value: "closed", label: "Closed" },
];

/** Shown beside a setting whose value comes from the environment. */
export const FROM_CONFIGURATION = "(from the server's configuration)";

/** A size in bytes, for people: "0 bytes", "1.5 KB", "5.0 MB", "123 GB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** Asked before an admin disables an account. */
export function disableConfirmText(email: string): string {
  return `Disable ${email}? They are signed out on every device until you enable them again.`;
}

/** What a clean-up run removed. */
export function cleanUpText(r: HousekeepingReport): string {
  const n = r.versions + r.tombstones;
  return `Removed ${n} old ${n === 1 ? "version" : "versions"} and freed ${formatBytes(r.bytesFreed)}`;
}
