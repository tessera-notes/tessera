// The keyring: other users' pinned keys, pinned vault owners and pending
// invite secrets, synced between this account's devices. It is encrypted with
// a key only this account can derive (protocol doc, "Keyring").

import sodium from "libsodium-wrappers-sumo";
import type { SyncAccount } from "./account";
import { SyncApiError, type SyncApi } from "./api";
import { b64u, canonicalJson, decrypt, DecryptError, encrypt, fromB64u, sha256, sodiumReady } from "./crypto";
import type { Role } from "./records";
import type { OwnerPin } from "./vault-keys";

export type PinSource = "invite" | "chain" | "safety-code";

export interface PublicKeys {
  boxPublic: Uint8Array;
  signPublic: Uint8Array;
}

export interface Pin extends PublicKeys {
  via: PinSource;
  /** When it was pinned, in ms. */
  at: number;
}

export interface InviteSecret {
  secret: Uint8Array;
  vaultId: string;
  role: Exclude<Role, "owner">;
  expiresAt: number;
}

/** A user's keys differ from the pinned ones. */
export class KeyChangedError extends Error {
  constructor(readonly userId: string) {
    super("This user's keys differ from the ones pinned earlier");
    this.name = "KeyChangedError";
  }
}

const SAVE_ATTEMPTS = 5;
const te = new TextEncoder();

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameKeys = (a: PublicKeys, b: PublicKeys) => eq(a.boxPublic, b.boxPublic) && eq(a.signPublic, b.signPublic);

interface Contents {
  pins: Map<string, Pin>;
  vaults: Map<string, OwnerPin>;
  invites: Map<string, InviteSecret>;
}

interface Encoded {
  pins: Record<string, { at: number; boxPublic: string; signPublic: string; via: PinSource }>;
  vaults: Record<string, { ownerId: string; ownerSignPublic: string }>;
  invites: Record<string, { expiresAt: number; role: InviteSecret["role"]; secret: string; vaultId: string }>;
}

function mapValues<A, B>(map: Map<string, A>, f: (a: A) => B): Record<string, B> {
  return Object.fromEntries([...map].map(([k, v]) => [k, f(v)]));
}

function fromRecord<A, B>(record: Record<string, A>, f: (a: A) => B): Map<string, B> {
  return new Map(Object.entries(record).map(([k, v]) => [k, f(v)]));
}

function encode(c: Contents): string {
  const encoded: Encoded = {
    pins: mapValues(c.pins, (p) => ({ at: p.at, boxPublic: b64u(p.boxPublic), signPublic: b64u(p.signPublic), via: p.via })),
    vaults: mapValues(c.vaults, (v) => ({ ownerId: v.ownerId, ownerSignPublic: b64u(v.ownerSignPublic) })),
    invites: mapValues(c.invites, (i) => ({ expiresAt: i.expiresAt, role: i.role, secret: b64u(i.secret), vaultId: i.vaultId })),
  };
  return canonicalJson(encoded);
}

/** Fetch and decrypt the stored keyring; version 0 is an empty one. */
async function read(api: SyncApi, account: SyncAccount, key: Uint8Array): Promise<Contents & { version: number }> {
  const { version, data } = await api.getKeyring();
  if (version === 0) return { version, pins: new Map(), vaults: new Map(), invites: new Map() };
  let sealed: Uint8Array;
  try {
    if (data === null) throw new Error("no data");
    sealed = fromB64u(data);
  } catch {
    throw new DecryptError("The keyring is malformed");
  }
  // Only this account can make data that decrypts, so its shape is trusted.
  const plain = decrypt(key, sealed, `keyring|${account.userId}|${version}`);
  const c = JSON.parse(new TextDecoder().decode(plain)) as Encoded;
  return {
    version,
    pins: fromRecord(c.pins, (p) => ({ ...p, boxPublic: fromB64u(p.boxPublic), signPublic: fromB64u(p.signPublic) })),
    vaults: fromRecord(c.vaults, (v) => ({ ownerId: v.ownerId, ownerSignPublic: fromB64u(v.ownerSignPublic) })),
    invites: fromRecord(c.invites, (i) => ({ ...i, secret: fromB64u(i.secret) })),
  };
}

export class Keyring {
  /** Invites removed here since load; a merge never adds them back. */
  private readonly removedInvites = new Set<string>();

  private constructor(
    private readonly api: SyncApi,
    private readonly account: SyncAccount,
    private readonly key: Uint8Array,
    private version: number,
    readonly pins: Map<string, Pin>,
    readonly vaults: Map<string, OwnerPin>,
    readonly invites: Map<string, InviteSecret>,
    /** The invite ids last seen on the server. */
    private storedInvites: Set<string>,
  ) {}

  static async load(api: SyncApi, account: SyncAccount): Promise<Keyring> {
    await sodiumReady();
    const key = sodium.crypto_generichash(32, te.encode("tessera-keyring-v1"), account.keys.boxPrivate);
    const c = await read(api, account, key);
    return new Keyring(api, account, key, c.version, c.pins, c.vaults, c.invites, new Set(c.invites.keys()));
  }

  /** Pin a user's keys on first sight. "changed" keeps the stored pin: the
   * caller must not use the new keys (throw `KeyChangedError`). */
  pin(userId: string, keys: PublicKeys, via: PinSource): "new" | "same" | "changed" {
    const pinned = this.pins.get(userId);
    if (pinned) return sameKeys(pinned, keys) ? "same" : "changed";
    this.replacePin(userId, keys, via);
    return "new";
  }

  /** Overwrite a pin. Only for a replacement the user has confirmed. */
  replacePin(userId: string, keys: PublicKeys, via: PinSource): void {
    this.pins.set(userId, { boxPublic: keys.boxPublic, signPublic: keys.signPublic, via, at: Date.now() });
  }

  /** The `pin` argument of `loadVaultKeys` for this vault. */
  pinFor(vaultId: string): OwnerPin | undefined {
    return this.vaults.get(vaultId);
  }

  /** Write the keyring, merging with what other devices wrote meanwhile.
   * `conflicts` lists users another device pinned with different keys; the
   * stored pin was kept, so the caller must tell the user. */
  async save(): Promise<{ conflicts: string[] }> {
    const conflicts = new Set<string>();
    for (let attempt = 1; ; attempt++) {
      for (const id of this.storedInvites) if (!this.invites.has(id)) this.removedInvites.add(id);
      const next = this.version + 1;
      const written = new Set(this.invites.keys());
      const data = b64u(encrypt(this.key, te.encode(encode(this)), `keyring|${this.account.userId}|${next}`));
      try {
        await this.api.putKeyring(this.version, data);
        this.version = next;
        this.storedInvites = written;
        return { conflicts: [...conflicts] };
      } catch (e) {
        if (!(e instanceof SyncApiError && e.code === "stale") || attempt === SAVE_ATTEMPTS) throw e;
      }
      this.merge(await read(this.api, this.account, this.key), conflicts);
    }
  }

  private merge(remote: Contents & { version: number }, conflicts: Set<string>): void {
    for (const [userId, theirs] of remote.pins) {
      const mine = this.pins.get(userId);
      if (mine && !sameKeys(mine, theirs)) conflicts.add(userId);
      this.pins.set(userId, theirs);
    }
    for (const [vaultId, owner] of remote.vaults) {
      if (!this.vaults.has(vaultId)) this.vaults.set(vaultId, owner);
    }
    // Removals win for invites, whichever side made them.
    for (const id of this.storedInvites) {
      if (!this.invites.has(id)) this.removedInvites.add(id);
      else if (!remote.invites.has(id)) this.invites.delete(id);
    }
    for (const [id, invite] of remote.invites) {
      if (!this.removedInvites.has(id) && !this.invites.has(id)) this.invites.set(id, invite);
    }
    this.storedInvites = new Set(remote.invites.keys());
    this.version = remote.version;
  }
}

/** A short code two users compare to check each other's keys: 12 digits from
 * the first 40 bits of SHA-256(boxPublic || signPublic). */
export function safetyCode(boxPublic: Uint8Array, signPublic: Uint8Array): string {
  const both = new Uint8Array(boxPublic.length + signPublic.length);
  both.set(boxPublic);
  both.set(signPublic, boxPublic.length);
  const n = sha256(both)
    .subarray(0, 5)
    .reduce((acc, byte) => acc * 256 + byte, 0);
  const digits = String(n % 1e12).padStart(12, "0");
  return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`;
}
