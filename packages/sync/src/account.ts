// Account flows: sign up, log in, stay signed in, change password, log out
// (design 6.1 and 8.0).

import { SyncApi, SyncApiError } from "./api";
import {
  b64u,
  deriveAccountKeys,
  fromB64u,
  newRecoveryCopies,
  hashNextKey,
  newAccount,
  newNextKey,
  recoveryAuthKey,
  recoveryKeyFromWords,
  recoveryWrapKey,
  replacementAccount,
  rewrapForPassword,
  unlockPrivateKeys,
  unlockWithRecovery,
  unwrapNextKey,
  unwrapPreviousKeys,
  wrapNextKey,
  type UserKeys,
} from "./crypto";
import { reencryptKeyring, type KeyringVersionStore } from "./keyring";
import type { DeviceInput } from "./protocol";
import { TrustError } from "./vault-keys";

/** Device-local secret storage (system keystore on each platform). */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

export const ACCOUNT_SECRET = "tessera-sync-account";

/** Recovery words not yet confirmed as saved, from a key replacement or new
 * words (see `PendingRecovery`). */
export const PENDING_RECOVERY_SECRET = "tessera-sync-pending-recovery";

/** How many times a key replacement reads the keyring again when another
 * device wrote it meanwhile. */
const KEYRING_ATTEMPTS = 3;

export type AccountState = "active" | "signed-out";

interface SavedKeys {
  boxPublic: string;
  boxPrivate: string;
  signPublic: string;
  signPrivate: string;
}

interface Saved {
  serverUrl: string;
  token: string;
  userId: string;
  deviceId: string;
  email: string;
  keys: SavedKeys;
  /** Absent in sessions saved before next keys. */
  nextSignHash?: string | null;
  /** Oldest first; absent in sessions saved before next keys. */
  previousKeys?: SavedKeys[];
}

/** New recovery words kept in the device's secret store from before the
 * request that makes them (`replaceKeys`, `recoveryReplace`) until the user
 * confirms they saved them, so that an answer lost on the way never loses
 * them: on the next start `resolvePending` finds out whether the server
 * took them. */
interface PendingRecovery {
  serverUrl: string;
  userId: string;
  /** "keys": a key replacement, with the new keys; "words": new recovery
   * words for the same keys. */
  kind: "keys" | "words";
  recoveryWords: string[];
  keys?: SavedKeys;
  previousKeys?: SavedKeys[];
  nextSignHash?: string;
  /** The server answered that it took them (or `/me` showed it). */
  adopted: boolean;
}

/** What `resolvePending` found: no pending words for this account, words
 * the server took (shown in `pendingRecoveryWords` until confirmed), a
 * replacement it did not take (forgotten), or no answer yet (kept). */
export type PendingResolution = "none" | "adopted" | "dropped" | "unknown";

const DEFAULT_DEVICE: DeviceInput = { name: "Tessera", platform: "unknown" };

/** The shortest password the app accepts at sign-up, and for a reset. */
export const MIN_PASSWORD_LENGTH = 8;

const WRONG_WORDS = "These recovery words do not match this account.";

/** Recovery words whose keys are not the account's current ones (made for
 * keys replaced since): a reset with them would put those keys back. */
export const STALE_WORDS =
  "These recovery words are for keys this account no longer uses, so they cannot reset its password. Use the recovery words you got when the keys were last replaced, or newer ones.";

/** `recoveryReplace` while a key replacement made on this device waits for
 * the server's answer. */
export const KEYS_UNSETTLED =
  "A key replacement made on this device is not settled yet, because the server did not answer. Try again once it can be reached.";

/** `recoveryReplace` from a session whose keys the server no longer holds
 * (replaced on another device, or in another window of this one): words
 * made for them would open nothing the account uses. */
export class KeysReplacedError extends Error {
  constructor() {
    super("This device's keys were replaced on another device. Log in with your new password.");
    this.name = "KeysReplacedError";
  }
}

/** Every enc* blob the server stores is at most this many bytes, decoded. */
const MAX_BLOB = 4096;

const saveKeys = (k: UserKeys): SavedKeys => ({
  boxPublic: b64u(k.boxPublic),
  boxPrivate: b64u(k.boxPrivate),
  signPublic: b64u(k.signPublic),
  signPrivate: b64u(k.signPrivate),
});

const loadKeys = (k: SavedKeys): UserKeys => ({
  boxPublic: fromB64u(k.boxPublic),
  boxPrivate: fromB64u(k.boxPrivate),
  signPublic: fromB64u(k.signPublic),
  signPrivate: fromB64u(k.signPrivate),
});

/** The hash of the next key the server stores for the account, wrapped
 * under `masterKey` (so only the password could have made it), or null when
 * it stores none. A wrapped key that does not open throws. */
async function storedNextKey(api: SyncApi, masterKey: Uint8Array, authKey: Uint8Array): Promise<string | null> {
  const { encNextKey } = await api.secrets(authKey);
  return encNextKey ? hashNextKey(unwrapNextKey(fromB64u(encNextKey), masterKey).signPublic) : null;
}

/** The account's next-key hash, from the next key the server stores, which
 * this password unwraps: never the hash `GET /me` reports, which is
 * refused (`TrustError`) when it differs. When the server stores none,
 * register a new next key first; another device registering one meanwhile
 * (409) is fine, its key is read back. The next key is never kept. */
async function ensureNextKey(api: SyncApi, masterKey: Uint8Array, authKey: Uint8Array): Promise<string> {
  let hash = await storedNextKey(api, masterKey, authKey);
  if (!hash) {
    const next = await newNextKey();
    try {
      await api.setNextKey({
        authKey: b64u(authKey),
        nextSignHash: hashNextKey(next.signPublic),
        encNextKey: b64u(wrapNextKey(next.signPrivate, masterKey)),
      });
    } catch (e) {
      if (!(e instanceof SyncApiError && e.status === 409)) throw e;
    }
    hash = await storedNextKey(api, masterKey, authKey);
    if (!hash) throw new Error("The server did not keep the next key");
  }
  if ((await api.me()).nextSignHash !== hash) {
    throw new TrustError("The server reports another next key for your account than the one it stores");
  }
  return hash;
}

export class SyncAccount {
  state: AccountState = "active";
  /** Set by `recover` when the words could not open the account's next key
   * (one registered without a recovery copy), so a fresh one replaced it:
   * the existing vaults' chains still commit to the old one, and lost
   * their lost-device protection. */
  lostNextKeyProtection = false;
  /** Set by `recover` for an account without any next key when the reset
   * went through but giving it a next key with a recovery copy failed: the
   * login registered one without a recovery copy instead. Resetting again
   * with the words adds one. */
  nextKeyWithoutRecoveryCopy = false;
  /** A sync of this account saw that the server was restored from a backup
   * (see `SyncStatus.serverRestored`): after a password change since the
   * backup, the earlier password is the one that works. */
  serverRestored = false;
  /** New recovery words the server took that the user has not confirmed as
   * saved yet (`resolvePending`, `replaceKeys`, `recoveryReplace`): shown
   * until `recoveryConfirm` or `forgetPendingRecovery`. */
  pendingRecoveryWords: string[] | null = null;
  /** New recovery words made here (`recoveryReplace`) whose answer was
   * lost: the server may or may not have taken them, so they are not shown
   * as the account's words. `recoveryConfirm` with them tells (or the user
   * makes new words). Set by `resolvePending` ("unknown"). */
  unverifiedRecoveryWords: string[] | null = null;

  private constructor(
    readonly api: SyncApi,
    readonly userId: string,
    readonly deviceId: string,
    readonly email: string,
    /** Replaced by `replaceKeys`. */
    public keys: UserKeys,
    /** The hash of the committed next key, or null when the account has
     * none yet (a session saved before next keys, until `commitNextKey`). */
    public nextSignHash: string | null,
    /** Keys this account replaced, oldest first: they only open envelopes
     * sealed to them (and sign the two things the protocol allows). */
    public previousKeys: UserKeys[],
  ) {}

  /** Create an account. The recovery words are shown once to the user.
   * `admission`: on a server in `invite` mode, a sign-up code or the id of
   * the vault invite being followed. */
  static async signUp(
    api: SyncApi,
    email: string,
    password: string,
    setupCode?: string,
    device: DeviceInput = DEFAULT_DEVICE,
    admission: { signupCode?: string; inviteId?: string } = {},
  ): Promise<{ account: SyncAccount; recoveryWords: string[] }> {
    const { signup, recoveryWords, keys } = await newAccount(password);
    const signupCode = admission.signupCode?.trim();
    const res = await api.signup({
      ...signup,
      email: email.trim(),
      ...(setupCode ? { setupCode: setupCode.trim() } : {}),
      ...(signupCode ? { signupCode } : {}),
      ...(admission.inviteId ? { inviteId: admission.inviteId } : {}),
      device,
    });
    const account = new SyncAccount(api, res.userId, res.deviceId, email.trim().toLowerCase(), keys, signup.nextSignHash, []);
    return { account, recoveryWords };
  }

  static async logIn(
    api: SyncApi,
    email: string,
    password: string,
    device: DeviceInput = DEFAULT_DEVICE,
  ): Promise<SyncAccount> {
    const pre = await api.prelogin(email.trim());
    const { masterKey, authKey } = await deriveAccountKeys(password, fromB64u(pre.kdfSalt), pre.kdf);
    const res = await api.login(email.trim(), authKey, device);
    // Public keys are derived from the decrypted private keys; the server's
    // copies in the response are never trusted.
    const keys = unlockPrivateKeys(fromB64u(res.encPrivateMaster), masterKey);
    const previous = res.encPreviousKeys ? unwrapPreviousKeys(fromB64u(res.encPreviousKeys), masterKey) : [];
    // The commitment comes from the stored next key (an account from before
    // next keys gets one now). The session exists already, so only a broken
    // session (401) or a server reporting another commitment than the one
    // it stores fails the login; otherwise the next password login or
    // `commitNextKey` retries.
    let nextSignHash: string | null = null;
    try {
      nextSignHash = await ensureNextKey(api, masterKey, authKey);
    } catch (e) {
      if ((e instanceof SyncApiError && e.status === 401) || e instanceof TrustError) throw e;
    }
    return new SyncAccount(api, res.userId, res.deviceId, email.trim().toLowerCase(), keys, nextSignHash, previous);
  }

  /** Set a new password with the 24 recovery words (design 5.6), then log
   * in with it. The keys stay the same, so the keyring and the vaults do
   * too; every other session of the account is signed out. When the words
   * cannot open the account's next key (it has no recovery copy), a fresh
   * one with a recovery copy replaces it, and `lostNextKeyProtection` is
   * set on the result; an account without any next key gets one too,
   * losing nothing (in a second reset step; should that fail, the reset
   * still stands and `nextKeyWithoutRecoveryCopy` is set). Words that check out but are not this account's
   * (or an unknown email) throw `WRONG_WORDS`. */
  static async recover(
    api: SyncApi,
    email: string,
    words: string[],
    newPassword: string,
    device: DeviceInput = DEFAULT_DEVICE,
  ): Promise<SyncAccount> {
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Use a new password of at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    const recoveryKey = recoveryKeyFromWords(words);
    const start = async () => {
      try {
        return await api.recoverStart(email.trim(), recoveryAuthKey(recoveryKey));
      } catch (e) {
        if (e instanceof SyncApiError && e.code === "bad_credentials") throw new Error(WRONG_WORDS, { cause: e });
        throw e;
      }
    };
    const started = await start();
    const wrap = recoveryWrapKey(recoveryKey);
    const keys = unlockWithRecovery(fromB64u(started.encPrivateRecovery), recoveryKey);
    // Words made for keys replaced since would put those keys back, and the
    // current ones would be gone from the server. Servers before 3b do not
    // name the public keys.
    const other = (theirs: string | undefined, ours: Uint8Array) => theirs !== undefined && theirs !== b64u(ours);
    if (other(started.signPublic, keys.signPublic) || other(started.boxPublic, keys.boxPublic)) throw new Error(STALE_WORDS);
    const previous = started.encPreviousKeysRecovery ? unwrapPreviousKeys(fromB64u(started.encPreviousKeysRecovery), wrap) : [];
    // The words open the next key only through its recovery copy. Without
    // one, any next key the account has is out of reach, and a fresh one,
    // with a recovery copy, replaces it in the same step.
    const copied = !!started.encNextKeyRecovery;
    const next = copied ? unwrapNextKey(fromB64u(started.encNextKeyRecovery), wrap) : await newNextKey();
    const wrapped = await rewrapForPassword(keys, newPassword, { next, previous, kdf: started.kdf });
    const base = {
      newKdfSalt: wrapped.kdfSalt,
      newAuthKey: wrapped.authKey,
      encPrivateMaster: wrapped.encPrivateMaster,
      ...(wrapped.encPreviousKeys && { encPreviousKeys: wrapped.encPreviousKeys }),
    };
    const fresh = {
      encNextKey: wrapped.encNextKey!,
      nextSignHash: hashNextKey(next.signPublic),
      encNextKeyRecovery: b64u(wrapNextKey(next.signPrivate, wrap)),
    };
    let lost = false;
    let withoutCopy = false;
    if (copied) {
      await api.recoverFinish({ resetToken: started.resetToken, ...base, encNextKey: wrapped.encNextKey! });
    } else {
      // Whether the account has a next key only the server knows. Finished
      // without one first: the server refuses that (400, the token stays
      // unused) exactly when the account has a next key, which the fresh
      // one then replaces, losing what its vaults commit to. An account
      // without any is finished, then gets the fresh one by a second reset
      // with the same words, losing nothing.
      try {
        await api.recoverFinish({ resetToken: started.resetToken, ...base });
      } catch (e) {
        if (!(e instanceof SyncApiError && e.status === 400)) throw e;
        await api.recoverFinish({ resetToken: started.resetToken, ...base, ...fresh });
        lost = true;
      }
      if (!lost) {
        // The password is reset already: a failure from here on still logs
        // in with it, and the login registers a next key without a recovery
        // copy instead.
        try {
          const again = await start();
          // Unless one came meanwhile (another reset), the fresh key goes in.
          if (!again.encNextKeyRecovery) await api.recoverFinish({ resetToken: again.resetToken, ...base, ...fresh });
        } catch {
          withoutCopy = true;
        }
      }
    }
    const account = await SyncAccount.logIn(api, email, newPassword, device);
    account.lostNextKeyProtection = lost;
    // A finish whose answer was lost may still have stored the fresh key.
    account.nextKeyWithoutRecoveryCopy = withoutCopy && account.nextSignHash !== fresh.nextSignHash;
    return account;
  }

  /** Load a saved session for this server, or null when there is none. */
  static async restore(api: SyncApi, secrets: SecretStore): Promise<SyncAccount | null> {
    const raw = await secrets.get(ACCOUNT_SECRET);
    if (!raw) return null;
    let saved: Saved;
    try {
      saved = JSON.parse(raw) as Saved;
    } catch {
      return null;
    }
    if (saved.serverUrl !== api.baseUrl) return null;
    api.token = saved.token;
    return new SyncAccount(
      api,
      saved.userId,
      saved.deviceId,
      saved.email,
      loadKeys(saved.keys),
      saved.nextSignHash ?? null,
      (saved.previousKeys ?? []).map(loadKeys),
    );
  }

  /** The server address saved with the session, without restoring it. */
  static async savedServer(secrets: SecretStore): Promise<string | null> {
    const raw = await secrets.get(ACCOUNT_SECRET);
    if (!raw) return null;
    try {
      return (JSON.parse(raw) as Saved).serverUrl;
    } catch {
      return null;
    }
  }

  async save(secrets: SecretStore): Promise<void> {
    const saved: Saved = {
      serverUrl: this.api.baseUrl,
      token: this.api.token ?? "",
      userId: this.userId,
      deviceId: this.deviceId,
      email: this.email,
      keys: saveKeys(this.keys),
      nextSignHash: this.nextSignHash,
      previousKeys: this.previousKeys.map(saveKeys),
    };
    await secrets.set(ACCOUNT_SECRET, JSON.stringify(saved));
  }

  /** Ask the server whether this session still works. A revoked session
   * (password changed elsewhere, device signed out) moves to "signed-out";
   * nothing local is deleted. Network errors leave the state unchanged. */
  async checkSession(): Promise<boolean> {
    try {
      await this.api.me();
      return true;
    } catch (e) {
      if (e instanceof SyncApiError && e.status === 401) {
        this.state = "signed-out";
        return false;
      }
      throw e;
    }
  }

  /** Mark the session as signed out after any request answered 401. */
  noteError(e: unknown): void {
    if (e instanceof SyncApiError && e.status === 401) this.state = "signed-out";
  }

  /** The keys the password derives, checked by the server. */
  private async derive(password: string): Promise<{ masterKey: Uint8Array; authKey: Uint8Array }> {
    const pre = await this.api.prelogin(this.email);
    return deriveAccountKeys(password, fromB64u(pre.kdfSalt), pre.kdf);
  }

  /** Register a next key for an account that has none yet (a session from
   * before next keys); with one, only read its hash from the stored key.
   * Without the password a session never takes the hash the server
   * reports: its own stays null until this or a password login. */
  async commitNextKey(password: string): Promise<void> {
    const { masterKey, authKey } = await this.derive(password);
    this.nextSignHash = await ensureNextKey(this.api, masterKey, authKey);
  }

  /** Rewraps the private keys, the next key and the previous keys under the
   * new password. */
  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    const { masterKey, authKey } = await this.derive(oldPassword);
    const secrets = await this.api.secrets(authKey);
    const next = secrets.encNextKey ? unwrapNextKey(fromB64u(secrets.encNextKey), masterKey) : undefined;
    const previous = secrets.encPreviousKeys ? unwrapPreviousKeys(fromB64u(secrets.encPreviousKeys), masterKey) : [];
    const wrapped = await rewrapForPassword(this.keys, newPassword, { next, previous });
    await this.api.changePassword({
      authKey: b64u(authKey),
      newKdfSalt: wrapped.kdfSalt,
      newAuthKey: wrapped.authKey,
      newEncPrivateMaster: wrapped.encPrivateMaster,
      ...(wrapped.encNextKey && { newEncNextKey: wrapped.encNextKey }),
      ...(wrapped.encPreviousKeys && { newEncPreviousKeys: wrapped.encPreviousKeys }),
    });
    this.previousKeys = previous;
  }

  /** Replace the account keys after a lost device: the committed next key
   * becomes the sign key, with a new box pair, a new next key and new
   * recovery words, all under a new password; the current keys join the
   * previous keys. The keyring is re-encrypted for the new keys and stored
   * with them in the same step (read never behind `keyringSeen`); a keyring
   * written meanwhile by another device is read again, at most
   * `KEYRING_ATTEMPTS` times in all. Every other device of the account is
   * signed out. The caller saves the account afterwards, and gets the old
   * keys to finish the vaults with. With `secrets`, the new keys and words
   * are kept there before the server is asked, until the words are
   * confirmed (`resolvePending` settles them after a lost answer). */
  async replaceKeys(
    currentPassword: string,
    newPassword: string,
    keyringSeen?: KeyringVersionStore,
    secrets?: SecretStore,
  ): Promise<{ recoveryWords: string[]; old: UserKeys }> {
    // The server can only compare derived keys, which a new salt changes.
    if (currentPassword === newPassword) throw new Error("The new password must differ from the current one");
    const { masterKey, authKey } = await this.derive(currentPassword);
    let stored = await this.api.secrets(authKey);
    if (!stored.encNextKey) {
      // Never committed (a session from before next keys): commit one now.
      this.nextSignHash = await ensureNextKey(this.api, masterKey, authKey);
      stored = await this.api.secrets(authKey);
    }
    const committed = unwrapNextKey(fromB64u(stored.encNextKey), masterKey);
    if (this.nextSignHash && hashNextKey(committed.signPublic) !== this.nextSignHash) {
      throw new Error("The server returned another next key than the committed one");
    }
    const earlier = stored.encPreviousKeys ? unwrapPreviousKeys(fromB64u(stored.encPreviousKeys), masterKey) : [];
    const old = this.keys;
    const previous = [...earlier, old];
    const { request, recoveryWords, keys } = await replacementAccount(newPassword, committed, previous);
    const tooBig = (blob: string) => fromB64u(blob).length > MAX_BLOB;
    if (tooBig(request.encPreviousKeys) || tooBig(request.encPreviousKeysRecovery)) {
      throw new Error("This account has replaced its keys too many times");
    }
    // Kept on the device before the server can take them, so that the new
    // keys and words survive an answer lost on the way (`resolvePending`).
    const pending: PendingRecovery = {
      serverUrl: this.api.baseUrl,
      userId: this.userId,
      kind: "keys",
      recoveryWords,
      keys: saveKeys(keys),
      previousKeys: previous.map(saveKeys),
      nextSignHash: request.nextSignHash,
      adopted: false,
    };
    await secrets?.set(PENDING_RECOVERY_SECRET, JSON.stringify(pending));
    for (let attempt = 1; ; attempt++) {
      const keyring = await reencryptKeyring(this.api, this, keys, keyringSeen);
      try {
        await this.api.replaceKeys({ authKey: b64u(authKey), ...request, ...(keyring && { keyring }) });
      } catch (e) {
        // Another device wrote the keyring since it was read: nothing changed.
        if (e instanceof SyncApiError && e.code === "stale" && attempt < KEYRING_ATTEMPTS) continue;
        // Refused for certain: nothing changed.
        if (e instanceof SyncApiError && e.status >= 400 && e.status < 500) {
          await secrets?.delete(PENDING_RECOVERY_SECRET);
          throw e;
        }
        // The answer may have been lost after the server took the new keys:
        // this session survives a replacement, so ask which keys it holds.
        // Without an answer the pending keys stay for the next start.
        const me = await this.api.me().catch(() => null);
        if (me?.signPublic !== b64u(keys.signPublic) || me.nextSignHash !== request.nextSignHash) throw e;
      }
      if (keyring) await keyringSeen?.set(keyring.version);
      break;
    }
    this.keys = keys;
    this.previousKeys = previous;
    this.nextSignHash = request.nextSignHash;
    this.pendingRecoveryWords = recoveryWords;
    // Best effort: the server took them, and this session shows them anyway.
    await secrets?.set(PENDING_RECOVERY_SECRET, JSON.stringify({ ...pending, adopted: true })).catch(() => {});
    return { recoveryWords, old };
  }

  /** Read the pending recovery words of this account, if any. */
  private async readPending(secrets: SecretStore): Promise<PendingRecovery | null> {
    const raw = await secrets.get(PENDING_RECOVERY_SECRET);
    if (!raw) return null;
    let p: PendingRecovery;
    try {
      p = JSON.parse(raw) as PendingRecovery;
    } catch {
      return null;
    }
    return p.serverUrl === this.api.baseUrl && p.userId === this.userId && Array.isArray(p.recoveryWords) ? p : null;
  }

  /** Settle recovery words kept from a key replacement or new words whose
   * answer may have been lost (on the next start, say). Words the server
   * took show in `pendingRecoveryWords` until they are confirmed; a key
   * replacement it took also becomes this account's keys, so save the
   * account after "adopted". For a key replacement, `/me` says which keys
   * the server holds: the new ones adopt it, others drop it (not taken, or
   * replaced again since). Without an answer one not answered stays for
   * later ("unknown"). New words for the same keys whose answer was lost
   * cannot be checked so: they are kept, as `unverifiedRecoveryWords`
   * ("unknown"), never as the account's words, until `recoveryConfirm`
   * with them tells whether they work. Once `/me` says the current words
   * are confirmed, nothing is left to show: new words the server took
   * would count as not saved, so words not known to be taken were either
   * not taken or confirmed since. */
  async resolvePending(secrets: SecretStore): Promise<PendingResolution> {
    const p = await this.readPending(secrets);
    if (!p) return "none";
    let me;
    try {
      me = await this.api.me();
    } catch {
      me = null;
    }
    if (p.kind === "keys") {
      if (!me && !p.adopted) return "unknown";
      // Never taken, or replaced again since (on another device): these
      // words are not the account's.
      if (me && (me.signPublic !== p.keys?.signPublic || me.nextSignHash !== p.nextSignHash)) {
        await secrets.delete(PENDING_RECOVERY_SECRET);
        this.pendingRecoveryWords = null;
        return "dropped";
      }
      if (!p.adopted) {
        p.adopted = true;
        await secrets.set(PENDING_RECOVERY_SECRET, JSON.stringify(p));
      }
    }
    if (p.kind === "keys" && p.keys && b64u(this.keys.signPublic) !== p.keys.signPublic) {
      // Taken by the server, then not stored here with the account.
      this.previousKeys = (p.previousKeys ?? []).map(loadKeys);
      this.keys = loadKeys(p.keys);
      this.nextSignHash = p.nextSignHash ?? null;
    }
    if (me?.recoveryConfirmed === true) {
      await secrets.delete(PENDING_RECOVERY_SECRET);
      this.pendingRecoveryWords = null;
      this.unverifiedRecoveryWords = null;
      return "none";
    }
    if (!p.adopted) {
      // New words whose answer was lost: maybe the account's, maybe not.
      this.pendingRecoveryWords = null;
      this.unverifiedRecoveryWords = p.recoveryWords;
      return "unknown";
    }
    this.unverifiedRecoveryWords = null;
    this.pendingRecoveryWords = p.recoveryWords;
    return "adopted";
  }

  /** The user saw and saved the pending words (or does not want them
   * shown again): forget them on this device only. */
  async forgetPendingRecovery(secrets: SecretStore): Promise<void> {
    this.pendingRecoveryWords = null;
    this.unverifiedRecoveryWords = null;
    await secrets.delete(PENDING_RECOVERY_SECRET);
  }

  /** Tell the server the user saved these recovery words (typed again, or
   * just shown), which ends the reminder. 409 `recovery_changed` when they
   * are not the account's current words (a typo, or new words made
   * elsewhere), 429 `rate_limited` after too many tries. With `secrets`,
   * pending words equal to these are forgotten once the server answered
   * either way. */
  async recoveryConfirm(words: string[], secrets?: SecretStore): Promise<void> {
    const recoveryAuth = recoveryAuthKey(recoveryKeyFromWords(words));
    const same = (p: PendingRecovery | null) => !!p && p.recoveryWords.join(" ") === words.map((w) => w.trim().toLowerCase()).join(" ");
    try {
      await this.api.recoveryConfirm(recoveryAuth);
    } catch (e) {
      if (secrets && e instanceof SyncApiError && e.code === "recovery_changed" && same(await this.readPending(secrets))) {
        await this.forgetPendingRecovery(secrets);
      }
      throw e;
    }
    if (secrets && same(await this.readPending(secrets))) await this.forgetPendingRecovery(secrets);
  }

  /** Make new recovery words, which needs the password: every recovery
   * copy of this account's keys is replaced, so the old words stop
   * working. Returns the new words, to show with the usual confirmation
   * (they count as not saved until `recoveryConfirm`). With `secrets` they
   * are kept as pending first, so a lost answer never loses them: after
   * one they are `unverifiedRecoveryWords`. A refusal leaves everything as
   * it was.
   *
   * The words are only made for the keys the server holds, since the
   * server cannot check what they open. A key replacement kept on this
   * device whose answer was lost is settled first (`resolvePending`): one
   * the server took becomes this account's keys, stored with it before
   * the new words replace the kept ones; one still without an answer
   * refuses (`KEYS_UNSETTLED`), and stays. Keys the server no longer holds
   * (replaced on another device, or in another window) refuse with
   * `KeysReplacedError`. */
  async recoveryReplace(password: string, secrets?: SecretStore): Promise<string[]> {
    if (secrets) {
      const held = b64u(this.keys.signPublic);
      let kept = await this.readPending(secrets);
      if (kept?.kind === "keys" && !kept.adopted) {
        await this.resolvePending(secrets);
        kept = await this.readPending(secrets);
        if (kept?.kind === "keys" && !kept.adopted) throw new Error(KEYS_UNSETTLED);
      }
      // Kept keys are this account's: stored with it before the record that
      // holds them is replaced.
      if (b64u(this.keys.signPublic) !== held || (kept?.kind === "keys" && kept.keys?.signPublic === b64u(this.keys.signPublic))) {
        await this.save(secrets);
      }
    }
    const me = await this.api.me();
    const { masterKey, authKey } = await this.derive(password);
    const stored = await this.api.secrets(authKey);
    const next = stored.encNextKey ? unwrapNextKey(fromB64u(stored.encNextKey), masterKey) : undefined;
    const previous = stored.encPreviousKeys ? unwrapPreviousKeys(fromB64u(stored.encPreviousKeys), masterKey) : [];
    // A session from before next keys has no hash of its own: the stored
    // next key, which only the password opens, stands in.
    const committed = this.nextSignHash ?? (next ? hashNextKey(next.signPublic) : "");
    if (me.signPublic !== b64u(this.keys.signPublic) || me.nextSignHash !== committed) throw new KeysReplacedError();
    const copies = newRecoveryCopies(this.keys, next, previous);
    const pending: PendingRecovery = {
      serverUrl: this.api.baseUrl,
      userId: this.userId,
      kind: "words",
      recoveryWords: copies.recoveryWords,
      adopted: false,
    };
    // Put back on a refusal: words still pending from before.
    const before = (await secrets?.get(PENDING_RECOVERY_SECRET)) ?? null;
    await secrets?.set(PENDING_RECOVERY_SECRET, JSON.stringify(pending));
    try {
      await this.api.recoveryReplace({
        authKey: b64u(authKey),
        encPrivateRecovery: copies.encPrivateRecovery,
        recoveryAuth: copies.recoveryAuth,
        ...(copies.encNextKeyRecovery && { encNextKeyRecovery: copies.encNextKeyRecovery }),
        ...(copies.encPreviousKeysRecovery && { encPreviousKeysRecovery: copies.encPreviousKeysRecovery }),
      });
    } catch (e) {
      if (e instanceof SyncApiError && e.status >= 400 && e.status < 500) {
        // Refused for certain: the old words still work.
        if (before === null) await secrets?.delete(PENDING_RECOVERY_SECRET);
        else await secrets?.set(PENDING_RECOVERY_SECRET, before);
        throw e;
      }
      // The answer may have been lost after the server took them: maybe
      // the account's words now, maybe not.
      this.pendingRecoveryWords = null;
      this.unverifiedRecoveryWords = copies.recoveryWords;
      throw e;
    }
    this.unverifiedRecoveryWords = null;
    this.pendingRecoveryWords = copies.recoveryWords;
    // Best effort: the server took them, and this session shows them anyway.
    await secrets?.set(PENDING_RECOVERY_SECRET, JSON.stringify({ ...pending, adopted: true })).catch(() => {});
    return copies.recoveryWords;
  }

  /** End this device's session and remove its keys from the device. */
  async logOut(secrets: SecretStore): Promise<void> {
    try {
      await this.api.logout();
    } catch (e) {
      // Already signed out or offline: still forget the keys locally.
      if (!(e instanceof SyncApiError)) throw e;
    }
    this.api.token = null;
    this.state = "signed-out";
    this.pendingRecoveryWords = null;
    this.unverifiedRecoveryWords = null;
    await secrets.delete(ACCOUNT_SECRET);
    // The pending words and keys are this account's secrets too.
    await secrets.delete(PENDING_RECOVERY_SECRET);
  }
}
