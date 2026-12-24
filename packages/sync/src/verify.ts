// The checks a change from the server passes before it is used (design 6.3a),
// shared by the sync engine and the version history. Nothing here changes any
// state: the only I/O is the caller's `getBlob`.

import { b64u, decrypt, fromB64u, sha256, verify } from "./crypto";
import { isSafePath } from "./paths";
import type { RemoteChange } from "./protocol";
import { CHANGE_DOMAIN, type ChangeRecord, type FileMeta } from "./records";
import type { VaultKeys } from "./vault-keys";

type Refused = { ok: false; reason: string };

const refused = (reason: string): Refused => ({ ok: false, reason });

/** Decrypt a change's metadata. Proves nothing about who wrote it. Throws
 * when it does not decrypt. */
export function openMeta(vaultId: string, key: Uint8Array, ch: RemoteChange): FileMeta {
  const ct = fromB64u(ch.meta);
  return JSON.parse(new TextDecoder().decode(decrypt(key, ct, `${vaultId}|${ch.fileId}|${ch.version}`))) as FileMeta;
}

/** Check a change's author role, epoch, signature and metadata against
 * `keys`, which must already cover its membership version and epoch. Also
 * returns the content ciphertext, fetched because the signature covers it. */
export async function verifyRecord(
  keys: VaultKeys,
  ch: RemoteChange,
  getBlob: (blobId: string) => Promise<Uint8Array>,
): Promise<{ ok: true; meta: FileMeta; contentCt: Uint8Array | null } | Refused> {
  const author = keys.membersAt.get(ch.membershipVersion)?.get(ch.userId);
  if (!author) return refused("author is not a member");
  if (author.role !== "owner" && author.role !== "editor") return refused("author cannot write");
  const key = keys.epochs.get(ch.epoch);
  if (!key) return refused("unknown key epoch");
  // A change cannot predate the epoch that encrypts it.
  const signedAt = keys.epochSigners.get(ch.epoch);
  if (signedAt === undefined || ch.membershipVersion < signedAt) return refused("older than its key epoch");
  if (ch.version !== ch.baseVersion + 1) return refused("bad version");
  const metaCt = fromB64u(ch.meta);
  let contentCt: Uint8Array | null = null;
  if (ch.contentBlobId) contentCt = await getBlob(ch.contentBlobId);
  const record: ChangeRecord = {
    vaultId: keys.vaultId,
    fileId: ch.fileId,
    version: ch.version,
    baseVersion: ch.baseVersion,
    epoch: ch.epoch,
    deleted: ch.deleted,
    metaHash: b64u(sha256(metaCt)),
    contentHash: contentCt ? b64u(sha256(contentCt)) : null,
    userId: ch.userId,
    membershipVersion: ch.membershipVersion,
  };
  if (!verify(CHANGE_DOMAIN, record, fromB64u(ch.signature), author.signPublic)) return refused("bad signature");
  let meta: FileMeta;
  try {
    meta = openMeta(keys.vaultId, key, ch);
  } catch {
    return refused("metadata does not decrypt");
  }
  if (!isSafePath(meta.path) || (meta.kind !== "file" && meta.kind !== "folder")) return refused("bad path");
  return { ok: true, meta, contentCt };
}

/** Decrypt and check the content of a change that passed `verifyRecord`.
 * Deletions and folders have none. */
export function openContent(
  keys: VaultKeys,
  ch: RemoteChange,
  meta: FileMeta,
  contentCt: Uint8Array | null,
): { ok: true; content: Uint8Array | null } | Refused {
  if (ch.deleted || meta.kind === "folder") return { ok: true, content: null };
  if (!contentCt || meta.blobId !== ch.contentBlobId) return refused("content missing");
  let content: Uint8Array;
  try {
    content = decrypt(keys.epochs.get(ch.epoch)!, contentCt, `${keys.vaultId}|${ch.fileId}|${meta.blobId}`);
  } catch {
    return refused("content does not decrypt");
  }
  if (b64u(sha256(content)) !== meta.sha256) return refused("content hash mismatch");
  return { ok: true, content };
}
