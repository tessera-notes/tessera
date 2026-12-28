// "Open vault from Tessera Sync" on the start page: choose a server, sign in
// (or use the account saved on this device), pick one of the account's
// vaults and a folder for it, then open the folder and join.

import {
  decryptVaultName,
  normalizeServerUrl,
  SyncAccount,
  SyncApi,
  SyncApiError,
  verifyListedVaults,
  type Keyring,
} from "@tessera-notes/sync";
import type { Platform } from "../platform";
import { loadKeyring, type KeyringSaveResult } from "./keyring-tools";
import { checkFolder, deviceOf, findSignedInAccount, openAndJoin, shareFilesQuestion, type SetupHooks } from "./setup-steps";
import { describeError, SIGNUP_CODE_REFUSED } from "./sync-controller.svelte";

export type RemoteStep = "closed" | "server" | "signin" | "vaults" | "choose" | "share-files" | "working" | "recovery" | "error";

export interface ListedRemoteVault {
  id: string;
  name: string;
  role: string;
  /** Only verified vaults can be opened. */
  verified: boolean;
}

export class RemoteVaultFlow {
  step = $state<RemoteStep>("closed");
  server = $state("");
  vaults = $state.raw<ListedRemoteVault[]>([]);
  vault = $state.raw<ListedRemoteVault | null>(null);
  error = $state<string | null>(null);
  message = $state("");
  recoveryWords = $state.raw<string[] | null>(null);
  busy = $state(false);
  /** The server takes new accounts only with a sign-up code. */
  signupCodeNeeded = $state(false);

  /** Bumped on every start and close: work for an older run stops. */
  private generation = 0;
  private account: SyncAccount | null = null;
  private keyring: Keyring | null = null;
  private conflicts: KeyringSaveResult[] = [];
  private picked: string | null = null;

  constructor(
    private readonly platform: Platform,
    private readonly hooks: SetupHooks,
  ) {}

  get open(): boolean {
    return this.step !== "closed";
  }

  private reset() {
    this.generation++;
    this.step = "closed";
    this.server = "";
    this.vaults = [];
    this.vault = null;
    this.error = null;
    this.message = "";
    this.recoveryWords = null;
    this.busy = false;
    this.signupCodeNeeded = false;
    this.account = null;
    this.keyring = null;
    this.conflicts = [];
    this.picked = null;
  }

  /** Ask for the server, suggesting the one saved on this device. */
  start(): void {
    this.reset();
    this.step = "server";
    const generation = this.generation;
    const secrets = this.platform.secrets;
    if (!secrets) return;
    void SyncAccount.savedServer(secrets)
      .then((saved) => {
        if (saved && generation === this.generation && !this.server) this.server = saved;
      })
      .catch(() => {});
  }

  /** Closing keeps an account already saved on this device. */
  close(): void {
    this.reset();
  }

  /** The server address entered: use the saved account for it, or sign in. */
  async setServer(input: string): Promise<void> {
    this.error = null;
    let url: string;
    try {
      url = normalizeServerUrl(input);
    } catch (e) {
      this.error = (e as Error).message;
      return;
    }
    this.server = url;
    this.step = "working";
    this.message = "Connecting...";
    const generation = this.generation;
    const account = await findSignedInAccount(this.platform, this.hooks.current(), url);
    if (generation !== this.generation) return;
    if (!account) {
      this.step = "signin";
      this.message = "";
      return;
    }
    this.account = account;
    await this.list();
  }

  /** Back to the server address. */
  changeServer(): void {
    if (this.busy) return;
    this.error = null;
    this.account = null;
    this.step = "server";
  }

  async signIn(mode: "login" | "signup", email: string, password: string, setupCode: string, signupCode = ""): Promise<void> {
    this.busy = true;
    this.error = null;
    const generation = this.generation;
    try {
      const api = new SyncApi(this.server);
      if (mode === "signup") {
        if (password.length < 8) throw new Error("Use a password of at least 8 characters.");
        const code = signupCode.trim();
        let made: Awaited<ReturnType<typeof SyncAccount.signUp>>;
        try {
          made = await SyncAccount.signUp(api, email, password, setupCode || undefined, deviceOf(this.platform), code ? { signupCode: code } : {});
        } catch (e) {
          if (e instanceof SyncApiError && e.code === "bad_signup_code") {
            this.signupCodeNeeded = true;
            if (code) throw new Error(SIGNUP_CODE_REFUSED, { cause: e });
          }
          throw e;
        }
        if (generation !== this.generation) return;
        this.account = made.account;
        await this.persist(made.account);
        this.recoveryWords = made.recoveryWords;
        this.step = "recovery";
        return;
      }
      const account = await SyncAccount.logIn(api, email, password, deviceOf(this.platform));
      if (generation !== this.generation) return;
      this.account = account;
      await this.persist(account);
    } catch (e) {
      if (generation === this.generation) this.error = describeError(e);
      return;
    } finally {
      if (generation === this.generation) this.busy = false;
    }
    await this.list();
  }

  private async persist(account: SyncAccount) {
    if (this.platform.secrets) await account.save(this.platform.secrets);
  }

  /** After sign-up, once the user saved the recovery words. */
  async confirmRecoverySaved(): Promise<void> {
    const words = this.recoveryWords;
    this.recoveryWords = null;
    if (words) await this.account?.recoveryConfirm(words).catch(() => {});
    await this.list();
  }

  /** The account's vaults, verified against the keys pinned on this device. */
  async list(): Promise<void> {
    const account = this.account;
    if (!account) return;
    this.step = "working";
    this.message = "Loading your vaults...";
    this.busy = true;
    this.error = null;
    const generation = this.generation;
    try {
      const keyring = await loadKeyring(account, (r) => this.conflicts.push(r));
      if (generation !== this.generation) return;
      this.keyring = keyring;
      const out: ListedRemoteVault[] = [];
      for (const { summary: v, keys } of await verifyListedVaults(account.api, account, keyring)) {
        let name: string | null = null;
        try {
          if (keys) name = decryptVaultName(keys, v.encName);
        } catch {
          // Listed as not verified.
        }
        out.push({ id: v.id, name: name ?? "(vault that could not be verified)", role: v.role, verified: name !== null });
      }
      if (generation !== this.generation) return;
      this.vaults = out;
      this.step = "vaults";
      this.message = "";
      this.busy = false;
    } catch (e) {
      if (generation !== this.generation) return;
      this.busy = false;
      if (e instanceof SyncApiError && e.status === 401) {
        // The saved session is no longer valid: sign in again.
        this.account = null;
        this.error = describeError(e);
        this.step = "signin";
        return;
      }
      this.error = describeError(e);
      this.step = "error";
    }
  }

  pick(vault: ListedRemoteVault): void {
    if (!vault.verified || this.step !== "vaults") return;
    this.vault = vault;
    this.error = null;
    this.step = "choose";
  }

  /** Back to the list of vaults. */
  backToVaults(): void {
    if (this.busy) return;
    this.vault = null;
    this.picked = null;
    this.error = null;
    this.step = "vaults";
  }

  /** Pick a folder, suggesting a new one named after the vault. */
  async chooseFolder(): Promise<void> {
    const vault = this.vault;
    if (!vault || !this.account || !this.keyring || this.step !== "choose") return;
    this.error = null;
    const generation = this.generation;
    const path = await this.platform.pickVaultFolder({ suggestedName: vault.name });
    if (!path || generation !== this.generation) return;
    const checked = await checkFolder(this.platform, path, vault.id);
    if (generation !== this.generation) return;
    if ("error" in checked) {
      this.error = checked.error;
      return;
    }
    if (checked.count > 0) {
      this.picked = path;
      this.message = shareFilesQuestion(checked.count, vault.name);
      this.step = "share-files";
      return;
    }
    await this.connect(path);
  }

  /** The user agreed to share the files in the folder picked. */
  async shareFiles(): Promise<void> {
    const path = this.picked;
    if (!path || this.step !== "share-files") return;
    this.picked = null;
    await this.connect(path);
  }

  chooseAnother(): void {
    if (this.step !== "share-files") return;
    this.picked = null;
    this.message = "";
    this.step = "choose";
  }

  private async connect(path: string): Promise<void> {
    const vault = this.vault;
    const account = this.account;
    const keyring = this.keyring;
    if (!vault || !account || !keyring) return;
    this.step = "working";
    this.message = `Opening "${vault.name}"...`;
    this.busy = true;
    const generation = this.generation;
    const failed = await openAndJoin(this.hooks, path, account, keyring, { id: vault.id, name: vault.name }, this.conflicts);
    // Closed meanwhile: the dialog stays closed.
    if (generation !== this.generation) return;
    if (failed) {
      this.error = failed;
      this.step = "error";
      this.busy = false;
      return;
    }
    this.reset();
  }
}
