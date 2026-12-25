// Version history and deleted files (design 6.3a): every change shown or read
// back passes the same checks as one the engine applies. Restoring is writing
// the bytes of `readVersion` to the vault as a normal edit.

import type { SyncAccount } from "./account";
import { SyncApiError, type SyncApi } from "./api";
import { isSafePath } from "./paths";
import type { RemoteChange } from "./protocol";
import type { FileMeta } from "./records";
import { TrustError, type VaultKeys } from "./vault-keys";
import { openContent, openMeta, verifyRecord } from "./verify";

export interface VersionEntry {
  version: number;
  /** When the server says it received the change; not signed. */
  time: number;
  deleted: boolean;
  /** "" when the metadata does not decrypt. */
  path: string;
  /** "file" when the version does not verify. */
  kind: "file" | "folder";
  size: number;
  /** `email` is the server's word, absent for someone no longer listed. */
  author: { userId: string; email?: string };
  /** The server's word; not signed. */
  deviceId: string;
  verified: boolean;
  /** Internal: the change as the server sent it, which `readVersion` checks
   * again before it decrypts anything. */
  change: RemoteChange;
}

export interface DeletedEntry {
  fileId: string;
  path: string;
  deletedAt: number;
  /** The verified deletion itself: who deleted it. */
  deletion: VersionEntry;
  /** The newest verified version with the file still there. */
  lastVersion: VersionEntry;
}

type Checked = { verified: true; meta: FileMeta; content: Uint8Array | null } | { verified: false; reason: string };

async function check(api: SyncApi, keys: VaultKeys, ch: RemoteChange): Promise<Checked> {
  const record = await verifyRecord(keys, ch, (blobId) => api.getBlob(keys.vaultId, blobId));
  if (!record.ok) return { verified: false, reason: record.reason };
  const opened = openContent(keys, ch, record.meta, record.contentCt);
  if (!opened.ok) return { verified: false, reason: opened.reason };
  return { verified: true, meta: record.meta, content: opened.content };
}

/** What an unverified change says it is, if its metadata decrypts. */
function claimed(keys: VaultKeys, ch: RemoteChange): { path: string; size: number } {
  try {
    const meta = openMeta(keys.vaultId, keys.epochs.get(ch.epoch)!, ch);
    if (isSafePath(meta.path) && Number.isSafeInteger(meta.size) && meta.size >= 0) return { path: meta.path, size: meta.size };
  } catch {
    // unreadable
  }
  return { path: "", size: 0 };
}

async function entryOf(api: SyncApi, keys: VaultKeys, ch: RemoteChange, emails: Map<string, string>): Promise<VersionEntry> {
  let checked: Checked | null = null;
  try {
    checked = await check(api, keys, ch);
  } catch (e) {
    // A missing blob or a malformed change spoils one version; being offline
    // or signed out fails the whole call.
    if (e instanceof SyncApiError && e.status !== 404) throw e;
  }
  const { path, size } = checked?.verified ? checked.meta : claimed(keys, ch);
  const email = emails.get(ch.userId);
  return {
    version: ch.version,
    time: ch.time,
    deleted: ch.deleted,
    path,
    kind: checked?.verified ? checked.meta.kind : "file",
    size,
    author: { userId: ch.userId, ...(email !== undefined ? { email } : {}) },
    deviceId: ch.deviceId,
    verified: !!checked?.verified,
    change: ch,
  };
}

async function memberEmails(api: SyncApi, vaultId: string): Promise<Map<string, string>> {
  try {
    return new Map((await api.members(vaultId)).map((m) => [m.userId, m.email]));
  } catch {
    return new Map();
  }
}

async function entries(api: SyncApi, keys: VaultKeys, fileId: string, emails: Map<string, string>): Promise<VersionEntry[]> {
  const changes = (await api.versions(keys.vaultId, fileId)).filter((c) => c.fileId === fileId).sort((a, b) => a.version - b.version);
  const out: VersionEntry[] = [];
  for (const ch of changes) out.push(await entryOf(api, keys, ch, emails));
  return out;
}

/** A file's kept versions, oldest first. Unverified ones are listed but
 * cannot be read. Load `keys` afresh: a version newer than them does not
 * verify. */
export async function fileVersions(api: SyncApi, _account: SyncAccount, keys: VaultKeys, fileId: string): Promise<VersionEntry[]> {
  return entries(api, keys, fileId, await memberEmails(api, keys.vaultId));
}

/** The content of a file version, verified again. Throws `TrustError` for one
 * that does not verify. */
export async function readVersion(api: SyncApi, keys: VaultKeys, entry: VersionEntry): Promise<Uint8Array> {
  if (!entry.verified) throw new TrustError("This version could not be verified");
  const checked = await check(api, keys, entry.change);
  if (!checked.verified) throw new TrustError(`This version could not be verified: ${checked.reason}`);
  if (!checked.content) throw new Error("This version has no content");
  return checked.content;
}

/** Files whose newest verified version is a deletion. A deletion that does
 * not verify is ignored, as the engine ignores it; a file with no verified
 * version before its deletion is left out. */
export async function deletedFiles(api: SyncApi, _account: SyncAccount, keys: VaultKeys): Promise<DeletedEntry[]> {
  const listed = await api.deleted(keys.vaultId);
  const emails = await memberEmails(api, keys.vaultId);
  const out: DeletedEntry[] = [];
  for (const { fileId } of listed) {
    const verified = (await entries(api, keys, fileId, emails)).filter((v) => v.verified);
    const last = verified[verified.length - 1];
    const lastVersion = [...verified].reverse().find((v) => !v.deleted);
    // A folder has nothing to restore: restoring its files brings it back.
    if (!last?.deleted || !lastVersion || lastVersion.kind === "folder") continue;
    out.push({ fileId, path: lastVersion.path, deletedAt: last.time, deletion: last, lastVersion });
  }
  return out;
}
