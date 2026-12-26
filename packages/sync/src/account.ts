// Account flows: sign up, log in, stay signed in, change password, log out
// (design 6.1 and 8.0).

import { SyncApi, SyncApiError } from "./api";
import {
  b64u,
  deriveAccountKeys,
  fromB64u,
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

const DEFAULT_DEVICE: DeviceInput = { name: "Tessera", platform: "unknown" };

/** The shortest password the app accepts at sign-up, and for a reset. */
export const MIN_PASSWORD_LENGTH = 8;

const WRONG_WORDS = "These recovery words do not match this account.";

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
   * keys to finish the vaults with. */
  async replaceKeys(
    currentPassword: string,
    newPassword: string,
    keyringSeen?: KeyringVersionStore,
  ): Promise<{ recoveryWords: string[]; old: UserKeys }> {
    // The server can only compare derived keys, which a new salt changes.
    if (currentPassword === newPassword) throw new Error("The new password must differ from the current one");
    const { masterKey, authKey } = await this.derive(currentPassword);
    let secrets = await this.api.secrets(authKey);
    if (!secrets.encNextKey) {
      // Never committed (a session from before next keys): commit one now.
      this.nextSignHash = await ensureNextKey(this.api, masterKey, authKey);
      secrets = await this.api.secrets(authKey);
    }
    const committed = unwrapNextKey(fromB64u(secrets.encNextKey), masterKey);
    if (this.nextSignHash && hashNextKey(committed.signPublic) !== this.nextSignHash) {
      throw new Error("The server returned another next key than the committed one");
    }
    const earlier = secrets.encPreviousKeys ? unwrapPreviousKeys(fromB64u(secrets.encPreviousKeys), masterKey) : [];
    const old = this.keys;
    const previous = [...earlier, old];
    const { request, recoveryWords, keys } = await replacementAccount(newPassword, committed, previous);
    const tooBig = (blob: string) => fromB64u(blob).length > MAX_BLOB;
    if (tooBig(request.encPreviousKeys) || tooBig(request.encPreviousKeysRecovery)) {
      throw new Error("This account has replaced its keys too many times");
    }
    for (let attempt = 1; ; attempt++) {
      const keyring = await reencryptKeyring(this.api, this, keys, keyringSeen);
      try {
        await this.api.replaceKeys({ authKey: b64u(authKey), ...request, ...(keyring && { keyring }) });
      } catch (e) {
        // Another device wrote the keyring since it was read: nothing changed.
        if (e instanceof SyncApiError && e.code === "stale" && attempt < KEYRING_ATTEMPTS) continue;
        // Refused for certain: nothing changed.
        if (e instanceof SyncApiError && e.status >= 400 && e.status < 500) throw e;
        // The answer may have been lost after the server took the new keys:
        // this session survives a replacement, so ask which keys it holds.
        const me = await this.api.me().catch(() => null);
        if (me?.signPublic !== b64u(keys.signPublic) || me.nextSignHash !== request.nextSignHash) throw e;
      }
      if (keyring) await keyringSeen?.set(keyring.version);
      break;
    }
    this.keys = keys;
    this.previousKeys = previous;
    this.nextSignHash = request.nextSignHash;
    return { recoveryWords, old };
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
    await secrets.delete(ACCOUNT_SECRET);
  }
}
