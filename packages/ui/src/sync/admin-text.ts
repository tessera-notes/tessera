// Texts for the server admin section.

import type { BackupReport, BackupStatus, HousekeepingPreview, HousekeepingReport, SignupCodeInfo, SignupMode } from "@tessera-notes/sync";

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

/** The backup warnings, worded as the server's guide words them. */
export const BACKUP_WARNINGS: Record<NonNullable<BackupStatus["warning"]>, string> = {
  none: "No automatic backups are set up",
  failed: "The last backup failed",
  stale: "No backup in 2 days",
  drill_failed: "The last restore check failed",
  drill_stale: "No restore check in over a month",
};

/** A backup warning this app does not know, from a newer server. */
export const BACKUP_WARNING_UNKNOWN = "The backups need attention";

const when = (t: number) => new Date(t).toLocaleString();
const failure = (r: BackupReport) => `failed${r.error ? `: ${r.error}` : ""}`;

/** The last backup the server was told of. */
export function lastBackupText(r: BackupReport): string {
  return `Last backup: ${when(r.at)}, ${r.ok ? formatBytes(r.bytes) : failure(r)}`;
}

/** The last restore check (the monthly drill) the server was told of. */
export function lastDrillText(r: BackupReport): string {
  return `Last restore check: ${when(r.at)}${r.ok ? "" : `, ${failure(r)}`}`;
}

/** The longest retention period the server takes, in days. */
export const MAX_RETENTION_DAYS = 36500;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Asked before lowering a retention period, from the server's preview. */
export function retentionPreviewText(p: HousekeepingPreview): string {
  return `The next clean-up will remove ${count(p.versions, "old version", "old versions")} and ${count(p.deletedFiles, "deleted note", "deleted notes")} (${formatBytes(p.bytes)}).`;
}

/** Asked before handing a retention period back to the server's
 * configuration, whose value the app cannot preview. */
export const RETENTION_RESET_TEXT =
  "The server's configuration applies again. If it keeps old versions or deleted notes for less time than now, the next clean-up removes those older than that, and deleted notes past it can no longer be restored.";

/** The "Delete account" dialog's title. */
export function deleteAccountTitle(email: string): string {
  return `Delete ${email}?`;
}

/** Said in the "Delete account" dialog. */
export const DELETE_ACCOUNT_NOTE = "Their notes on their own devices are not touched. They can sign up again with the same email.";

/** The email typed to confirm a deletion is not the account's. */
export const DELETE_EMAIL_MISMATCH = "Type the account's email exactly to delete it.";

/** A sign-up code's state in the list. */
export function signupCodeText(c: SignupCodeInfo, emailOf: (id: string) => string, now = Date.now()): string {
  if (c.usedByDeleted) return "Used by a deleted account";
  if (c.usedBy) return `Used by ${emailOf(c.usedBy)}`;
  const date = new Date(c.expiresAt).toLocaleDateString();
  return c.expiresAt <= now ? `Expired ${date}` : `Not used yet, expires ${date}`;
}
