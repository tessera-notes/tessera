// Account flows: sign up, log in, stay signed in, change password, log out
// (design 6.1 and 8.0).

import { SyncApi, SyncApiError } from "./api";
import {
  b64u,
  deriveAccountKeys,
  fromB64u,
  newAccount,
  rewrapForPassword,
  unlockPrivateKeys,
  type UserKeys,
} from "./crypto";
import type { DeviceInput } from "./protocol";

/** Device-local secret storage (system keystore on each platform). */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

export const ACCOUNT_SECRET = "tessera-sync-account";

export type AccountState = "active" | "signed-out";

interface Saved {
  serverUrl: string;
  token: string;
  userId: string;
  deviceId: string;
  email: string;
  keys: { boxPublic: string; boxPrivate: string; signPublic: string; signPrivate: string };
}

const DEFAULT_DEVICE: DeviceInput = { name: "Tessera", platform: "unknown" };

export class SyncAccount {
  state: AccountState = "active";

  private constructor(
    readonly api: SyncApi,
    readonly userId: string,
    readonly deviceId: string,
    readonly email: string,
    readonly keys: UserKeys,
  ) {}

  /** Create an account. The recovery words are shown once to the user. */
  static async signUp(
    api: SyncApi,
    email: string,
    password: string,
    setupCode?: string,
    device: DeviceInput = DEFAULT_DEVICE,
  ): Promise<{ account: SyncAccount; recoveryWords: string[] }> {
    const { signup, recoveryWords, keys } = await newAccount(password);
    // The next key is not registered yet: the server would then require it in
    // membership records and invites, which this client does not send yet.
    const res = await api.signup({
      ...signup,
      nextSignHash: undefined,
      encNextKey: undefined,
      encNextKeyRecovery: undefined,
      email: email.trim(),
      ...(setupCode ? { setupCode: setupCode.trim() } : {}),
      device,
    });
    return { account: new SyncAccount(api, res.userId, res.deviceId, email.trim().toLowerCase(), keys), recoveryWords };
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
    return new SyncAccount(api, res.userId, res.deviceId, email.trim().toLowerCase(), keys);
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
    const k = saved.keys;
    const keys: UserKeys = {
      boxPublic: fromB64u(k.boxPublic),
      boxPrivate: fromB64u(k.boxPrivate),
      signPublic: fromB64u(k.signPublic),
      signPrivate: fromB64u(k.signPrivate),
    };
    return new SyncAccount(api, saved.userId, saved.deviceId, saved.email, keys);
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
      keys: {
        boxPublic: b64u(this.keys.boxPublic),
        boxPrivate: b64u(this.keys.boxPrivate),
        signPublic: b64u(this.keys.signPublic),
        signPrivate: b64u(this.keys.signPrivate),
      },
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

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    const pre = await this.api.prelogin(this.email);
    const { authKey } = await deriveAccountKeys(oldPassword, fromB64u(pre.kdfSalt), pre.kdf);
    const next = await rewrapForPassword(this.keys, newPassword);
    await this.api.changePassword({
      authKey: b64u(authKey),
      newKdfSalt: next.kdfSalt,
      newAuthKey: next.authKey,
      newEncPrivateMaster: next.encPrivateMaster,
    });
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
