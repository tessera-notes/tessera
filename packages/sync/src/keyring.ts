// The keyring: other users' pinned keys, pinned vault owners and pending
// invite secrets, synced between this account's devices. It is encrypted with
// a key only this account can derive (protocol doc, "Keyring").

import sodium from "libsodium-wrappers-sumo";
import type { SyncAccount } from "./account";
import { SyncApiError, type SyncApi } from "./api";
import {
  b64u,
  canonicalJson,
  decrypt,
  DecryptError,
  encrypt,
  equalBytes,
  fromB64u,
  sha256,
  sodiumReady,
  type UserKeys,
} from "./crypto";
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
  /** The user's earlier keys, oldest first, each replaced by a verified
   * `rekey`. A chain still naming one waits for its owner to record the
   * change; none of them ever becomes current again. Absent when empty. */
  previous?: PublicKeys[];
  /** The next-key commitment (b64u) a verified chain named with these keys,
   * once one was seen: a `rekey` from them is followed only when it
   * reveals this commitment's key. */
  nextSignHash?: string;
  /** The keys a verified `rekey` last moved this pin from: its notice's old
   * keys, the same on every device. */
  movedFrom?: PublicKeys;
}

/** A pinned user's keys moved forward through a verified `rekey`: shown once
 * per change. */
export interface KeyNotice {
  userId: string;
  old: PublicKeys;
  new: PublicKeys;
  /** When the pin moved, in ms. */
  at: number;
}

/** An invitee's keys whose MAC an owner device verified, recorded before
 * it appends their `add` record so that any owner device can finish. */
export interface AcceptedKeys extends PublicKeys {
  userId: string;
  /** The invitee's next-key commitment (b64u), when the account had one. */
  nextSignHash?: string;
  /** With a commitment: the invitee's signature (b64u) of its acceptance,
   * which the `add` embeds. */
  acceptanceSignature?: string;
}

export interface InviteSecret {
  secret: Uint8Array;
  vaultId: string;
  role: Exclude<Role, "owner">;
  expiresAt: number;
  accepted?: AcceptedKeys;
  /** Set while the owner revokes the invite, until the new epoch exists:
   * the invite is never activated and never pruned meanwhile. A merge keeps
   * it when either side has it. */
  revoking?: true;
}

/** A user's keys differ from the pinned ones. `keys` are the ones seen
 * now (from an invite or the chain), when known, for their safety code. */
export class KeyChangedError extends Error {
  constructor(
    readonly userId: string,
    readonly keys?: PublicKeys,
    /** The vault whose owner pin disagrees as well, for an invite's owner. */
    readonly vaultId?: string,
  ) {
    super("This user's keys differ from the ones pinned earlier");
    this.name = "KeyChangedError";
  }
}

/** The server answered with an older keyring than this device has seen. */
export class KeyringRollbackError extends Error {
  constructor(
    readonly version: number,
    readonly seen: number,
  ) {
    super(`The server returned keyring version ${version}, older than version ${seen} seen before`);
    this.name = "KeyringRollbackError";
  }
}

/** Device-local memory of the newest keyring version seen. */
export interface KeyringVersionStore {
  /** 0 when none has been seen. */
  get(): Promise<number>;
  /** Never lowers the version kept. */
  set(version: number): Promise<void>;
  /** Forget the version seen: only when the user reconnects after the
   * server was restored from a backup (`reconnectVault`). */
  clear(): Promise<void>;
}

export class MemoryKeyringVersionStore implements KeyringVersionStore {
  /** `version`: the newest one already seen, if any. */
  constructor(private version = 0) {}
  async get() {
    return this.version;
  }
  async set(version: number) {
    this.version = Math.max(this.version, version);
  }
  async clear() {
    this.version = 0;
  }
}

const SAVE_ATTEMPTS = 5;
const te = new TextEncoder();

const sameKeys = (a: PublicKeys, b: PublicKeys) =>
  equalBytes(a.boxPublic, b.boxPublic) && equalBytes(a.signPublic, b.signPublic);

const publicOnly = (k: PublicKeys): PublicKeys => ({ boxPublic: k.boxPublic, signPublic: k.signPublic });

/** Whether `keys` are among the pin's earlier keys. */
export const inHistory = (pin: Pin, keys: PublicKeys): boolean => (pin.previous ?? []).some((p) => sameKeys(p, keys));

/** `list` without repeats, in first-seen order, and without `current`. */
function history(list: PublicKeys[], current: PublicKeys): PublicKeys[] {
  const out: PublicKeys[] = [];
  for (const k of list) if (!sameKeys(k, current) && !out.some((o) => sameKeys(o, k))) out.push(publicOnly(k));
  return out;
}

/** The pin with `previous` set, or left out when empty. */
function withHistory(pin: Pin, previous: PublicKeys[]): Pin {
  const out: Pin = {
    boxPublic: pin.boxPublic,
    signPublic: pin.signPublic,
    via: pin.via,
    at: pin.at,
    ...(pin.nextSignHash !== undefined && { nextSignHash: pin.nextSignHash }),
    ...(pin.movedFrom && { movedFrom: publicOnly(pin.movedFrom) }),
  };
  return previous.length > 0 ? { ...out, previous } : out;
}

/** The notice for the last change of a pin a verified chain moved forward,
 * from the keys it moved from to its current ones; null for any other pin.
 * Any device finds the same one in the keyring. */
export function pinNotice(userId: string, pin: Pin): KeyNotice | null {
  const old = pin.movedFrom ?? pin.previous?.at(-1);
  if (pin.via !== "chain" || !old) return null;
  return { userId, old: publicOnly(old), new: publicOnly(pin), at: pin.at };
}

interface Contents {
  pins: Map<string, Pin>;
  vaults: Map<string, OwnerPin>;
  invites: Map<string, InviteSecret>;
}

type EncodedKeys = { boxPublic: string; signPublic: string };

interface Encoded {
  pins: Record<
    string,
    {
      at: number;
      boxPublic: string;
      movedFrom?: EncodedKeys;
      nextSignHash?: string;
      previous?: EncodedKeys[];
      signPublic: string;
      via: PinSource;
    }
  >;
  vaults: Record<string, { ownerId: string; ownerSignPublic: string }>;
  invites: Record<
    string,
    {
      accepted?: { acceptanceSignature?: string; boxPublic: string; nextSignHash?: string; signPublic: string; userId: string };
      expiresAt: number;
      revoking?: true;
      role: InviteSecret["role"];
      secret: string;
      vaultId: string;
    }
  >;
}

/** Fields a newer client may add, which this one keeps as they are: at the
 * top level of the keyring, and on each entry. */
type Extra = Record<string, unknown>;

interface Extras {
  top: Extra;
  pins: Map<string, Extra>;
  vaults: Map<string, Extra>;
  invites: Map<string, Extra>;
}

const KNOWN = {
  top: ["invites", "pins", "vaults"],
  pins: ["at", "boxPublic", "movedFrom", "nextSignHash", "previous", "signPublic", "via"],
  vaults: ["ownerId", "ownerSignPublic"],
  invites: ["accepted", "expiresAt", "revoking", "role", "secret", "vaultId"],
};

function unknownFields(o: object, known: string[]): Extra {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !known.includes(k)));
}

function entryExtras(record: Record<string, object>, known: string[]): Map<string, Extra> {
  const out = new Map<string, Extra>();
  for (const [id, e] of Object.entries(record)) {
    const extra = unknownFields(e, known);
    if (Object.keys(extra).length > 0) out.set(id, extra);
  }
  return out;
}

function extrasOf(e: Encoded): Extras {
  return {
    top: unknownFields(e, KNOWN.top),
    pins: entryExtras(e.pins, KNOWN.pins),
    vaults: entryExtras(e.vaults, KNOWN.vaults),
    invites: entryExtras(e.invites, KNOWN.invites),
  };
}

const noExtras = (): Extras => ({ top: {}, pins: new Map(), vaults: new Map(), invites: new Map() });

/** Each entry, encoded by `f`, over the fields kept for it (known fields win). */
function mapValues<A, B>(map: Map<string, A>, extras: Map<string, Extra>, f: (a: A) => B): Record<string, B> {
  return Object.fromEntries([...map].map(([k, v]) => [k, { ...extras.get(k), ...f(v) } as B]));
}

function fromRecord<A, B>(record: Record<string, A>, f: (a: A) => B): Map<string, B> {
  return new Map(Object.entries(record).map(([k, v]) => [k, f(v)]));
}

function encodePin(p: Pin): Encoded["pins"][string] {
  return {
    at: p.at,
    boxPublic: b64u(p.boxPublic),
    ...(p.movedFrom && { movedFrom: { boxPublic: b64u(p.movedFrom.boxPublic), signPublic: b64u(p.movedFrom.signPublic) } }),
    ...(p.nextSignHash !== undefined && { nextSignHash: p.nextSignHash }),
    ...(p.previous?.length && {
      previous: p.previous.map((k) => ({ boxPublic: b64u(k.boxPublic), signPublic: b64u(k.signPublic) })),
    }),
    signPublic: b64u(p.signPublic),
    via: p.via,
  };
}

function encode(c: Contents, x: Extras = noExtras()): Encoded {
  return {
    ...x.top,
    pins: mapValues(c.pins, x.pins, encodePin),
    vaults: mapValues(c.vaults, x.vaults, (v) => ({ ownerId: v.ownerId, ownerSignPublic: b64u(v.ownerSignPublic) })),
    invites: mapValues(c.invites, x.invites, (i) => ({
      ...(i.accepted && {
        accepted: {
          ...(i.accepted.acceptanceSignature && { acceptanceSignature: i.accepted.acceptanceSignature }),
          boxPublic: b64u(i.accepted.boxPublic),
          ...(i.accepted.nextSignHash && { nextSignHash: i.accepted.nextSignHash }),
          signPublic: b64u(i.accepted.signPublic),
          userId: i.accepted.userId,
        },
      }),
      expiresAt: i.expiresAt,
      ...(i.revoking && { revoking: true as const }),
      role: i.role,
      secret: b64u(i.secret),
      vaultId: i.vaultId,
    })),
  };
}

function decode(e: Encoded): Contents {
  return {
    pins: fromRecord(e.pins, (p) => ({
      at: p.at,
      via: p.via,
      boxPublic: fromB64u(p.boxPublic),
      signPublic: fromB64u(p.signPublic),
      ...(Array.isArray(p.previous) &&
        p.previous.length > 0 && {
          previous: p.previous.map((k) => ({ boxPublic: fromB64u(k.boxPublic), signPublic: fromB64u(k.signPublic) })),
        }),
      ...(typeof p.nextSignHash === "string" && { nextSignHash: p.nextSignHash }),
      ...(p.movedFrom && { movedFrom: { boxPublic: fromB64u(p.movedFrom.boxPublic), signPublic: fromB64u(p.movedFrom.signPublic) } }),
    })),
    vaults: fromRecord(e.vaults, (v) => ({ ownerId: v.ownerId, ownerSignPublic: fromB64u(v.ownerSignPublic) })),
    invites: fromRecord(e.invites, (i) => ({
      vaultId: i.vaultId,
      role: i.role,
      expiresAt: i.expiresAt,
      ...(i.revoking === true && { revoking: true as const }),
      secret: fromB64u(i.secret),
      ...(i.accepted && {
        accepted: {
          userId: i.accepted.userId,
          boxPublic: fromB64u(i.accepted.boxPublic),
          signPublic: fromB64u(i.accepted.signPublic),
          ...(typeof i.accepted.nextSignHash === "string" && { nextSignHash: i.accepted.nextSignHash }),
          ...(typeof i.accepted.acceptanceSignature === "string" && { acceptanceSignature: i.accepted.acceptanceSignature }),
        },
      }),
    })),
  };
}

/** Fetch and decrypt the stored keyring; version 0 is an empty one. A version
 * below `floor` or the newest one in `seen` is refused. A device with no
 * history (a new one, or without a store) cannot detect such a rollback.
 * Only the current keys' key opens it: a key replacement stores it
 * re-encrypted (`reencryptKeyring`), and a previous key, which a lost device
 * still holds, must never vouch for its contents. */
async function read(
  api: SyncApi,
  account: SyncAccount,
  key: Uint8Array,
  seen: KeyringVersionStore | undefined,
  floor = 0,
): Promise<{ version: number; stored: Encoded }> {
  // Asked before fetching: a save running meanwhile must not look like a rollback.
  const newest = Math.max(floor, (await seen?.get()) ?? 0);
  const { version, data } = await api.getKeyring();
  if (version < newest) throw new KeyringRollbackError(version, newest);
  if (version === 0) return { version, stored: { pins: {}, vaults: {}, invites: {} } };
  let sealed: Uint8Array;
  try {
    if (data === null) throw new Error("no data");
    sealed = fromB64u(data);
  } catch {
    throw new DecryptError("The keyring is malformed");
  }
  // Only this account can make data that decrypts, so its shape is trusted.
  const plain = decrypt(key, sealed, `keyring|${account.userId}|${version}`);
  const stored = JSON.parse(new TextDecoder().decode(plain)) as Encoded;
  await seen?.set(version);
  return { version, stored };
}

/** The keyring key of a box private key. */
const keyringKey = (boxPrivate: Uint8Array) => sodium.crypto_generichash(32, te.encode("tessera-keyring-v1"), boxPrivate);

/** The stored keyring re-encrypted for `newKeys` as its next version, for a
 * key replacement to store along with the new keys; null when there is none
 * (version 0). It is read with the account's current keys, never behind
 * `seen`, and its contents, fields this client does not know included, are
 * kept as they are. */
export async function reencryptKeyring(
  api: SyncApi,
  account: SyncAccount,
  newKeys: Pick<UserKeys, "boxPrivate">,
  seen?: KeyringVersionStore,
): Promise<{ version: number; data: string } | null> {
  await sodiumReady();
  const { version, stored } = await read(api, account, keyringKey(account.keys.boxPrivate), seen);
  if (version === 0) return null;
  const next = version + 1;
  const plain = te.encode(canonicalJson(stored));
  return { version: next, data: b64u(encrypt(keyringKey(newKeys.boxPrivate), plain, `keyring|${account.userId}|${next}`)) };
}

const sameEntry = (a: unknown, b: unknown) =>
  a === undefined || b === undefined ? a === b : canonicalJson(a) === canonicalJson(b);

/** Three-way merge of the remote entries into `mine`, against `base`, what
 * the server held when this device last read or wrote it. A side that did not
 * change an entry never overrides the other. */
function mergeMap<T, E>(
  mine: Map<string, T>,
  local: Record<string, E>,
  base: Record<string, E>,
  remote: Record<string, E>,
  decoded: Map<string, T>,
  opts: { agree: (a: E, b: E) => boolean; keep: "mine" | "theirs"; conflicts: Set<string> },
): void {
  for (const id of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const l = Object.hasOwn(local, id) ? local[id] : undefined;
    const b = Object.hasOwn(base, id) ? base[id] : undefined;
    const r = Object.hasOwn(remote, id) ? remote[id] : undefined;
    if (sameEntry(l, r) || sameEntry(r, b)) continue;
    if (!sameEntry(l, b) && !(l !== undefined && r !== undefined && opts.agree(l, r))) {
      opts.conflicts.add(id);
      if (opts.keep === "mine") continue;
    }
    const theirs = decoded.get(id);
    if (theirs === undefined) mine.delete(id);
    else mine.set(id, theirs);
  }
}

export class Keyring {
  /** Invites removed here since load; a merge never adds them back. */
  private readonly removedInvites = new Set<string>();
  /** Disagreements found by merges and not yet returned by `save`. */
  private readonly conflicts = new Set<string>();
  private readonly vaultConflicts = new Set<string>();
  private saving: Promise<unknown> = Promise.resolve();
  /** Fields this client does not know, kept from what it read. */
  private extras: Extras;
  /** Also told about every save's disagreements, including saves made
   * inside other calls (sharing calls, the engine's owner duties). */
  onConflicts: ((r: { conflicts: string[]; vaultConflicts: string[] }) => void) | null = null;

  private constructor(
    private readonly api: SyncApi,
    private readonly account: SyncAccount,
    private readonly key: Uint8Array,
    private readonly seen: KeyringVersionStore | undefined,
    private version: number,
    /** What the server held at `version`: the base of the next merge. */
    private base: Encoded,
    readonly pins: Map<string, Pin>,
    readonly vaults: Map<string, OwnerPin>,
    readonly invites: Map<string, InviteSecret>,
  ) {
    this.extras = extrasOf(base);
  }

  /** `seen` remembers the newest version on this device, so that the server
   * cannot later hand out an older keyring (`KeyringRollbackError`). */
  static async load(api: SyncApi, account: SyncAccount, seen?: KeyringVersionStore): Promise<Keyring> {
    await sodiumReady();
    const key = keyringKey(account.keys.boxPrivate);
    const { version, stored } = await read(api, account, key, seen);
    const c = decode(stored);
    return new Keyring(api, account, key, seen, version, stored, c.pins, c.vaults, c.invites);
  }

  /** The version this keyring was read or last written as. */
  get loadedVersion(): number {
    return this.version;
  }

  /** Pin a user's keys on first sight, with the next-key commitment seen
   * with them, if any. "changed" keeps the stored pin: the caller must not
   * use the new keys (throw `KeyChangedError`). */
  pin(userId: string, keys: PublicKeys, via: PinSource, nextSignHash?: string): "new" | "same" | "changed" {
    const pinned = this.pins.get(userId);
    if (pinned) return sameKeys(pinned, keys) ? "same" : "changed";
    this.replacePin(userId, keys, via, nextSignHash);
    return "new";
  }

  /** Overwrite a pin. Only for a replacement the user has confirmed. The
   * user's earlier keys stay in its history and the replaced keys join it,
   * without the new ones: a vault still naming any of them is waiting, not
   * changed, so no confirmation is needed again for it and none undoes
   * another. The same keys keep the commitment recorded with them unless
   * one is given. */
  replacePin(userId: string, keys: PublicKeys, via: PinSource, nextSignHash?: string): void {
    const pinned = this.pins.get(userId);
    const previous = history([...(pinned?.previous ?? []), ...(pinned ? [pinned] : [])], keys);
    const next = nextSignHash ?? (pinned && sameKeys(pinned, keys) ? pinned.nextSignHash : undefined);
    const pin: Pin = { boxPublic: keys.boxPublic, signPublic: keys.signPublic, via, at: Date.now(), ...(next !== undefined && { nextSignHash: next }) };
    this.pins.set(userId, withHistory(pin, previous));
  }

  /** Record the next-key commitment a verified chain names with a user's
   * pinned `keys`, when the pin has none yet. Returns whether it did; the
   * caller saves the keyring. A different one already recorded stays. */
  noteCommitment(userId: string, keys: PublicKeys, nextSignHash: string): boolean {
    const pinned = this.pins.get(userId);
    if (!pinned || !sameKeys(pinned, keys) || pinned.nextSignHash !== undefined) return false;
    this.pins.set(userId, { ...pinned, nextSignHash });
    return true;
  }

  /** Move a pin forward to keys a verified chain reached through `rekey`
   * records, committing to `nextSignHash`: the pinned keys, then `between`
   * (keys the chain held in between, oldest first), join its history, and
   * the pinned keys are kept as the ones it moved from. Returns the notice
   * for the change (`pinNotice`), or null when the keys are already
   * current; a user not pinned yet is pinned with no notice. Keys from the
   * history never become current again (`KeyChangedError`). The caller
   * saves the keyring. */
  advancePin(userId: string, keys: PublicKeys, between: PublicKeys[] = [], nextSignHash?: string): KeyNotice | null {
    const pinned = this.pins.get(userId);
    if (!pinned) {
      this.replacePin(userId, keys, "chain", nextSignHash);
      return null;
    }
    if (sameKeys(pinned, keys)) return null;
    if (inHistory(pinned, keys)) throw new KeyChangedError(userId, keys);
    const previous = history([...(pinned.previous ?? []), pinned, ...between], keys);
    const pin: Pin = {
      boxPublic: keys.boxPublic,
      signPublic: keys.signPublic,
      via: "chain",
      at: Date.now(),
      previous,
      ...(nextSignHash !== undefined && { nextSignHash }),
      movedFrom: publicOnly(pinned),
    };
    this.pins.set(userId, pin);
    return pinNotice(userId, pin);
  }

  /** Undo `advancePin` for a save that failed, so that the next check finds
   * the change, and its notice, again: the pin goes back to `before` only if
   * it still holds the `advanced` keys and the stored keyring, as last read,
   * still holds `before`. Otherwise the change is kept: it is stored, or
   * merged with another device's, and moving it back would write an old key
   * over a newer one. */
  revertPin(userId: string, before: Pin, advanced: PublicKeys): void {
    const now = this.pins.get(userId);
    if (!now || !sameKeys(now, advanced)) return;
    const stored = Object.hasOwn(this.base.pins, userId) ? this.base.pins[userId] : undefined;
    const known = stored && Object.fromEntries(Object.entries(stored).filter(([k]) => KNOWN.pins.includes(k)));
    if (!known || canonicalJson(known) !== canonicalJson(encodePin(before))) return;
    this.pins.set(userId, before);
  }

  /** Record a vault this account owns, so that no invite can name another
   * owner for it. `signPublic` is the owner key its verified chain names:
   * one of this account's previous keys while the vault waits for its
   * rekey. */
  pinOwnVault(vaultId: string, account: SyncAccount, signPublic = account.keys.signPublic): void {
    this.vaults.set(vaultId, { ownerId: account.userId, ownerSignPublic: signPublic });
  }

  /** The `pin` argument of `loadVaultKeys` for this vault. */
  pinFor(vaultId: string): OwnerPin | undefined {
    return this.vaults.get(vaultId);
  }

  /** Write the keyring, merging with what other devices wrote meanwhile.
   * The caller must tell the user about disagreements: `conflicts` lists users
   * pinned with other keys elsewhere (the stored pin was kept),
   * `vaultConflicts` vaults given another owner elsewhere (this device's
   * entry was kept). */
  save(): Promise<{ conflicts: string[]; vaultConflicts: string[] }> {
    const result = this.saving.then(
      () => this.write(),
      () => this.write(),
    );
    this.saving = result;
    return result;
  }

  private async write(): Promise<{ conflicts: string[]; vaultConflicts: string[] }> {
    for (let attempt = 1; ; attempt++) {
      this.noteRemovedInvites();
      const next = this.version + 1;
      const written = encode(this, this.extras);
      const data = b64u(encrypt(this.key, te.encode(canonicalJson(written)), `keyring|${this.account.userId}|${next}`));
      try {
        await this.api.putKeyring(this.version, data);
      } catch (e) {
        if (!(e instanceof SyncApiError && e.code === "stale") || attempt === SAVE_ATTEMPTS) throw e;
        this.merge(await read(this.api, this.account, this.key, this.seen, this.version));
        continue;
      }
      this.version = next;
      this.base = written;
      await this.seen?.set(next);
      const result = { conflicts: [...this.conflicts], vaultConflicts: [...this.vaultConflicts] };
      this.conflicts.clear();
      this.vaultConflicts.clear();
      if (result.conflicts.length > 0 || result.vaultConflicts.length > 0) {
        try {
          this.onConflicts?.({ conflicts: [...result.conflicts], vaultConflicts: [...result.vaultConflicts] });
        } catch {
          // A listener never fails the save.
        }
      }
      return result;
    }
  }

  private noteRemovedInvites(): void {
    for (const id of Object.keys(this.base.invites)) if (!this.invites.has(id)) this.removedInvites.add(id);
  }

  private merge({ version, stored }: { version: number; stored: Encoded }): void {
    const local = encode(this, this.extras);
    const remote = decode(stored);
    const before = new Map(this.pins);
    // Pins agree when their keys are the same, or one side's keys are in the
    // other's history (that side is behind): no disagreement to report.
    const encodedIn = (list: EncodedKeys[] | undefined, k: EncodedKeys) =>
      (list ?? []).some((p) => p.boxPublic === k.boxPublic && p.signPublic === k.signPublic);
    // The same keys recorded with different commitments disagree.
    const sameCommitment = (a: Encoded["pins"][string], b: Encoded["pins"][string]) =>
      a.nextSignHash === undefined || b.nextSignHash === undefined || a.nextSignHash === b.nextSignHash;
    mergeMap(this.pins, local.pins, this.base.pins, stored.pins, remote.pins, {
      agree: (a, b) =>
        (a.boxPublic === b.boxPublic && a.signPublic === b.signPublic && sameCommitment(a, b)) ||
        encodedIn(a.previous, b) ||
        encodedIn(b.previous, a),
      keep: "theirs",
      conflicts: this.conflicts,
    });
    // Histories are joined, and a pin never goes back to keys either side
    // has already moved past.
    for (const [id, merged] of this.pins) {
      const mine = before.get(id);
      const theirs = remote.pins.get(id);
      if (!mine || !theirs) continue;
      let pick = merged;
      if (sameKeys(merged, theirs) && inHistory(mine, theirs) && !inHistory(theirs, mine)) pick = mine;
      else if (sameKeys(merged, mine) && inHistory(theirs, mine) && !inHistory(mine, theirs)) pick = theirs;
      // A commitment one side recorded for the picked keys is kept.
      const next = [pick, theirs, mine].find((p) => sameKeys(p, pick) && p.nextSignHash !== undefined)?.nextSignHash;
      if (next !== undefined) pick = { ...pick, nextSignHash: next };
      this.pins.set(id, withHistory(pick, history([...(mine.previous ?? []), ...(theirs.previous ?? [])], pick)));
    }
    mergeMap(this.vaults, local.vaults, this.base.vaults, stored.vaults, remote.vaults, {
      agree: sameEntry,
      keep: "mine",
      conflicts: this.vaultConflicts,
    });
    // Removals win for invites, whichever side made them. An entry changed
    // only remotely (a recorded acceptance) takes the remote version.
    this.noteRemovedInvites();
    for (const id of Object.keys(this.base.invites)) if (!remote.invites.has(id)) this.invites.delete(id);
    for (const [id, invite] of remote.invites) {
      if (this.removedInvites.has(id)) continue;
      const base = Object.hasOwn(this.base.invites, id) ? this.base.invites[id] : undefined;
      const mine = this.invites.get(id);
      if (!mine || sameEntry(local.invites[id], base)) {
        this.invites.set(id, mine?.revoking ? { ...invite, revoking: true } : invite);
      } else {
        // Both sides changed it: keep this side's, but never lose a recorded
        // acceptance or a revocation in progress from the other.
        const accepted = mine.accepted ?? invite.accepted;
        this.invites.set(id, {
          ...mine,
          ...(accepted && { accepted }),
          ...((mine.revoking || invite.revoking) && { revoking: true as const }),
        });
      }
    }
    // This client never changes fields it does not know, so the stored ones
    // are the newest for every entry the server holds.
    const theirs = extrasOf(stored);
    const take = (mine: Map<string, Extra>, remote: Map<string, Extra>, ids: Iterable<string>) => {
      for (const id of ids) {
        const r = remote.get(id);
        if (r) mine.set(id, r);
        else mine.delete(id);
      }
    };
    take(this.extras.pins, theirs.pins, Object.keys(stored.pins));
    take(this.extras.vaults, theirs.vaults, Object.keys(stored.vaults));
    take(this.extras.invites, theirs.invites, Object.keys(stored.invites));
    this.extras.top = theirs.top;
    this.base = stored;
    this.version = version;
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
