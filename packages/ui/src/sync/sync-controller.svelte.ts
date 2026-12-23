// Owns the sync account and this vault's engine, and exposes reactive status
// for the settings tab, status icon and panel (sync design 9).

import {
  connectExistingVault,
  connectNewVault,
  decryptVaultName,
  DEFAULT_SYNC_OPTIONS,
  loadVaultKeys,
  normalizeServerUrl,
  SyncAccount,
  SyncApi,
  SyncApiError,
  SyncEngine,
  TrustError,
  type Activity,
  type ConflictCopy,
  type DeviceInfo,
  type RejectedChange,
  type SyncStatus,
} from "@tessera-notes/sync";
import type { TesseraApp } from "../app.svelte";
import { IdbSyncState, loadConnection, saveConnection, type Connection } from "./idb-sync-state";

export type SyncUiState = SyncStatus["state"] | "off";

export interface RemoteVault {
  id: string;
  name: string;
  role: string;
}

/** Plain-language messages for server error codes. */
export function describeError(e: unknown): string {
  if (e instanceof SyncApiError) {
    switch (e.code) {
      case "network":
        return "Could not reach the sync server. Check the address and your connection.";
      case "bad_credentials":
        return "Wrong email or password.";
      case "email_taken":
        return "An account with this email already exists. Log in instead.";
      case "setup_code_required":
        return "This server is new: enter the setup code printed in its log to create the first account.";
      case "signup_closed":
        return "This server does not accept new accounts.";
      case "rate_limited":
        return "Too many attempts. Wait a minute and try again.";
      case "session_revoked":
        return "This device was signed out. Log in again.";
      case "bad_request":
        return "The server did not accept the request.";
    }
    return `The sync server answered with an error (${e.code}).`;
  }
  if (e instanceof TrustError) return `Sync stopped for safety: ${e.message}.`;
  return e instanceof Error ? e.message : String(e);
}

export class SyncController {
  account = $state.raw<SyncAccount | null>(null);
  connection = $state.raw<Connection | null>(null);
  status = $state.raw<SyncStatus>({ state: "idle", role: null, pending: 0, lastSync: null, errors: [] });
  activity = $state.raw<Activity[]>([]);
  conflicts = $state.raw<ConflictCopy[]>([]);
  rejected = $state.raw<RejectedChange[]>([]);
  /** Shown once after sign-up until the user confirms they saved them. */
  recoveryWords = $state.raw<string[] | null>(null);
  serverUrl = $state("");
  busy = $state(false);
  error = $state<string | null>(null);
  panelOpen = $state(false);
  /** True once init() has finished. */
  ready = $state(false);
  /** Mirrors the account's state reactively (the account object is plain). */
  accountState = $state<"active" | "signed-out">("active");

  private engine = $state.raw<SyncEngine | null>(null);
  private offEngine: (() => void)[] = [];
  private readonly stateStore: IdbSyncState;

  constructor(private readonly app: TesseraApp) {
    this.stateStore = new IdbSyncState(app.vaultPath);
  }

  /** What the status icon shows. */
  get uiState(): SyncUiState {
    if (this.account && this.accountState === "signed-out") return "signed-out";
    if (!this.engine) return "off";
    return this.status.state;
  }

  private get secrets() {
    return this.app.platform.secrets;
  }

  private get device() {
    const p = this.app.platform;
    return { name: p.deviceName ?? (p.isMobile ? "Phone" : "Desktop"), platform: p.os };
  }

  /** Restore a saved session and reconnect this vault if it was connected. */
  async init(): Promise<void> {
    try {
      this.connection = await loadConnection(this.app.vaultPath);
      const saved = this.secrets ? await SyncAccount.savedServer(this.secrets) : null;
      this.serverUrl = this.connection?.serverUrl ?? saved ?? "";
      if (saved && this.secrets) {
        this.account = await SyncAccount.restore(new SyncApi(saved), this.secrets);
      }
      if (this.account && this.connection && this.connection.serverUrl === this.account.api.baseUrl) {
        await this.startEngine(this.connection.vaultId);
      }
    } catch (e) {
      this.error = describeError(e);
    } finally {
      this.ready = true;
    }
  }

  private async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    this.busy = true;
    this.error = null;
    try {
      return await fn();
    } catch (e) {
      this.error = describeError(e);
      return undefined;
    } finally {
      this.busy = false;
    }
  }

  private api(server: string): SyncApi {
    const url = normalizeServerUrl(server);
    this.serverUrl = url;
    return new SyncApi(url);
  }

  async signUp(server: string, email: string, password: string, setupCode: string): Promise<void> {
    await this.run(async () => {
      if (password.length < 8) throw new Error("Use a password of at least 8 characters.");
      const { account, recoveryWords } = await SyncAccount.signUp(this.api(server), email, password, setupCode || undefined, this.device);
      this.account = account;
      this.accountState = "active";
      this.recoveryWords = recoveryWords;
      await this.persistAccount();
    });
  }

  confirmRecoverySaved(): void {
    this.recoveryWords = null;
  }

  async logIn(server: string, email: string, password: string): Promise<void> {
    await this.run(async () => {
      await this.stopEngine();
      this.account = await SyncAccount.logIn(this.api(server), email, password, this.device);
      this.accountState = "active";
      await this.persistAccount();
      if (this.connection && this.connection.serverUrl === this.account.api.baseUrl) {
        await this.startEngine(this.connection.vaultId);
      }
    });
  }

  private async persistAccount() {
    if (this.account && this.secrets) await this.account.save(this.secrets);
  }

  async logOut(): Promise<void> {
    await this.run(async () => {
      await this.stopEngine();
      if (this.account) {
        if (this.secrets) await this.account.logOut(this.secrets);
        else await this.account.api.logout().catch(() => {});
      }
      this.account = null;
      this.recoveryWords = null;
    });
  }

  async remoteVaults(): Promise<RemoteVault[]> {
    const account = this.account;
    if (!account) return [];
    return (
      (await this.run(async () => {
        const list = await account.api.vaults();
        const out: RemoteVault[] = [];
        for (const v of list) {
          let name: string;
          try {
            name = decryptVaultName(await loadVaultKeys(account.api, account, v.id), v.encName);
          } catch {
            name = "(vault that could not be verified)";
          }
          out.push({ id: v.id, name, role: v.role });
        }
        return out;
      })) ?? []
    );
  }

  async connectNew(name: string): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(async () => {
      const { engine, vaultId } = await connectNewVault({
        vault: this.app.vault,
        api: account.api,
        account,
        state: this.stateStore,
        deviceName: this.device.name,
        options: DEFAULT_SYNC_OPTIONS,
        name: name.trim() || this.app.name,
      });
      await this.adopt(engine, { serverUrl: account.api.baseUrl, vaultId, vaultName: name.trim() || this.app.name, options: DEFAULT_SYNC_OPTIONS });
    });
  }

  async connectExisting(vault: RemoteVault): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(async () => {
      const engine = await connectExistingVault({
        vault: this.app.vault,
        api: account.api,
        account,
        state: this.stateStore,
        deviceName: this.device.name,
        options: DEFAULT_SYNC_OPTIONS,
        vaultId: vault.id,
      });
      await this.adopt(engine, { serverUrl: account.api.baseUrl, vaultId: vault.id, vaultName: vault.name, options: DEFAULT_SYNC_OPTIONS });
    });
  }

  /** Stop syncing this folder. Files stay as they are. */
  async disconnect(): Promise<void> {
    await this.run(async () => {
      await this.stopEngine();
      if (this.connection) await this.stateStore.forget(this.connection.vaultId);
      await saveConnection(this.app.vaultPath, null);
      this.connection = null;
    });
  }

  private async adopt(engine: SyncEngine, c: Connection) {
    await saveConnection(this.app.vaultPath, c);
    this.connection = c;
    this.watch(engine);
  }

  /** Start syncing this folder. Keys load inside the engine, so it starts
   * (showing "offline") even when the server cannot be reached. */
  private async startEngine(vaultId: string) {
    await this.stopEngine();
    const account = this.account!;
    const c = this.connection!;
    const engine = new SyncEngine({
      vault: this.app.vault,
      api: account.api,
      account,
      vaultId,
      state: this.stateStore,
      deviceName: this.device.name,
      options: c.options ?? DEFAULT_SYNC_OPTIONS,
    });
    this.watch(engine);
    await engine.start();
  }

  private watch(engine: SyncEngine) {
    for (const off of this.offEngine.splice(0)) off();
    this.engine = engine;
    const refresh = () => {
      if (this.engine !== engine) return;
      this.status = { ...engine.status };
      if (engine.status.state === "signed-out") this.accountState = "signed-out";
      this.activity = [...engine.activity];
      this.conflicts = [...engine.conflicts];
      this.rejected = [...engine.rejected];
    };
    this.offEngine.push(engine.on("status", refresh), engine.on("activity", refresh), engine.on("error", refresh));
    refresh();
  }

  private async stopEngine() {
    for (const off of this.offEngine.splice(0)) off();
    const e = this.engine;
    this.engine = null;
    await e?.stop();
  }

  syncNow(): Promise<void> {
    return this.engine?.syncNow() ?? Promise.resolve();
  }

  /** Upload what is queued before the app closes, for at most `ms`. */
  async flush(ms = 3000): Promise<void> {
    if (!this.engine) return;
    await Promise.race([this.engine.syncNow(), new Promise((r) => setTimeout(r, ms))]);
  }

  async devices(): Promise<DeviceInfo[]> {
    const account = this.account;
    if (!account) return [];
    return (await this.run(() => account.api.devices())) ?? [];
  }

  async signOutDevice(id: string): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(() => account.api.deleteDevice(id));
  }

  dispose(): void {
    void this.stopEngine();
  }
}
