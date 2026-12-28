// Accepting an invite link: pasted in Sync settings or opened as a
// tessera:// link. Signs in to the link's server when needed, shows what the
// invite offers and accepts it only when the user says Join, then opens a
// folder the user picks as a vault and connects it.
//
// The link holds the invite's secret: it is kept only until the invite is
// accepted, and never logged or shown.

import type { DataAdapter } from "@tessera-notes/core";
import {
  acceptInvite,
  DEFAULT_SYNC_OPTIONS,
  InviteError,
  KeyChangedError,
  normalizeServerUrl,
  parseInviteLink,
  previewInvite,
  safetyCode,
  shouldSync,
  SyncAccount,
  SyncApi,
  SyncApiError,
  type InviteRole,
  type Keyring,
  type PublicKeys,
} from "@tessera-notes/sync";
import type { TesseraApp } from "../app.svelte";
import type { Platform } from "../platform";
import { loadConnection } from "./idb-sync-state";
import { loadKeyring, namesOtherOwner, pinConfirmedKeys, type KeyringSaveResult } from "./keyring-tools";

export const OTHER_OWNER =
  "This invite says the vault now belongs to someone else. Ask the person you know as its owner whether they handed it over, and for a new invite from them.";
import { describeError, SIGNUP_CODE_REFUSED } from "./sync-controller.svelte";

/** A sign-up through an invite the server did not take as permission. */
export const INVITE_SIGNUP_REFUSED =
  "This invite cannot create an account on this server any more. Enter a sign-up code from the server's admin, or log in to an account you have.";

export type InviteStep = "closed" | "signin" | "recovery" | "working" | "confirm" | "choose" | "share-files" | "error";

/** Files in a folder that joining a vault would upload to its members: the
 * ones the default sync choices sync, outside hidden folders (settings
 * files in the config folder are not counted). */
export async function countSharedFiles(adapter: DataAdapter): Promise<number> {
  let n = 0;
  const walk = async (dir: string) => {
    if (!(await adapter.exists(dir))) return;
    const listed = await adapter.list(dir);
    for (const f of listed.files) if (shouldSync(f, "file", DEFAULT_SYNC_OPTIONS, ".obsidian")) n++;
    for (const sub of listed.folders) if (shouldSync(sub, "folder", DEFAULT_SYNC_OPTIONS, ".obsidian")) await walk(sub);
  };
  await walk("/");
  return n;
}

export interface AcceptedVault {
  vaultId: string;
  vaultName: string;
  role: InviteRole;
  /** The owner's safety code, from the invite. */
  ownerCode: string;
}

export interface InviteHooks {
  /** The vault open now, if any. */
  current(): TesseraApp | null;
  /** Open a folder as the vault, closing the current one. */
  open(path: string): Promise<TesseraApp | null>;
}

export class InviteFlow {
  step = $state<InviteStep>("closed");
  /** The server the link is for (fixed in the sign-in form). */
  server = $state("");
  vault = $state.raw<AcceptedVault | null>(null);
  error = $state<string | null>(null);
  message = $state("");
  recoveryWords = $state.raw<string[] | null>(null);
  busy = $state(false);
  /** The server did not take the invite for a sign-up: the form asks for a
   * sign-up code. */
  signupCodeNeeded = $state(false);
  /** The owner's keys in the invite differ from the pinned ones: the user
   * may trust them once they compared the safety code with the owner. */
  changed = $state.raw<{ userId: string; keys: PublicKeys; vaultId?: string } | null>(null);

  private link: string | null = null;
  /** Bumped on every start and close: work for an older link stops. */
  private generation = 0;
  private account: SyncAccount | null = null;
  private keyring: Keyring | null = null;
  /** Keyring disagreements found while accepting, shown once a vault is open. */
  private conflicts: KeyringSaveResult[] = [];
  /** A folder holding files, picked and waiting for the user to agree. */
  private picked: string | null = null;

  constructor(
    private readonly platform: Platform,
    private readonly hooks: InviteHooks,
  ) {}

  get open(): boolean {
    return this.step !== "closed";
  }

  private reset() {
    this.generation++;
    this.step = "closed";
    this.server = "";
    this.vault = null;
    this.error = null;
    this.message = "";
    this.recoveryWords = null;
    this.busy = false;
    this.signupCodeNeeded = false;
    this.changed = null;
    this.link = null;
    this.account = null;
    this.keyring = null;
    this.conflicts = [];
    this.picked = null;
  }

  close(): void {
    this.reset();
  }

  private fail(e: unknown) {
    // Kept for changed owner keys only, to read the invite again once the
    // user confirms them; dropped on close like any other.
    if (e instanceof KeyChangedError && e.keys && !namesOtherOwner(this.keyring, e.userId, e.vaultId)) {
      this.changed = { userId: e.userId, keys: e.keys, ...(e.vaultId && { vaultId: e.vaultId }) };
    } else this.link = null;
    this.error = this.explain(e);
    this.step = "error";
    this.busy = false;
  }

  private explain(e: unknown): string {
    if (e instanceof InviteError) return e.message;
    if (e instanceof KeyChangedError && namesOtherOwner(this.keyring, e.userId, e.vaultId)) return OTHER_OWNER;
    if (e instanceof KeyChangedError) {
      const pinned = this.keyring?.pins.get(e.userId);
      const now = e.keys ? safetyCode(e.keys.boxPublic, e.keys.signPublic) : this.vault?.ownerCode;
      const codes = [
        pinned ? `Pinned safety code: ${safetyCode(pinned.boxPublic, pinned.signPublic)}.` : "",
        now ? `Safety code in this invite: ${now}.` : "",
      ]
        .filter(Boolean)
        .join(" ");
      const check = e.keys
        ? 'Compare the safety code in this invite with the owner, in person or on a call. If it matches, choose "I checked the new safety code with them" to trust their new keys and read the invite again.'
        : "Compare safety codes with the owner, in person or on a call.";
      return `The owner's keys in this invite differ from the ones pinned for them earlier, so nothing was accepted.${codes ? ` ${codes}` : ""} ${check}`;
    }
    return describeError(e);
  }

  private get device() {
    const p = this.platform;
    return { name: p.deviceName ?? (p.isMobile ? "Phone" : "Desktop"), platform: p.os };
  }

  /** Start with a link. A link for the same server while one is being
   * handled replaces it. */
  async start(link: string): Promise<void> {
    this.reset();
    let serverUrl: string;
    try {
      serverUrl = parseInviteLink(link).serverUrl;
    } catch (e) {
      this.fail(e);
      return;
    }
    this.link = link;
    this.server = serverUrl;
    this.step = "working";
    this.message = "Checking the invite...";
    const generation = this.generation;
    const account = await this.findAccount(serverUrl);
    if (generation !== this.generation) return;
    if (!account) {
      this.step = "signin";
      return;
    }
    this.account = account;
    await this.preview();
  }

  /** An account signed in to the link's server: the open vault's, or the
   * one saved on this device. */
  private async findAccount(serverUrl: string): Promise<SyncAccount | null> {
    const sync = this.hooks.current()?.sync;
    if (sync?.account && sync.accountState === "active" && normalizeServerUrl(sync.account.api.baseUrl) === serverUrl) {
      return sync.account;
    }
    const secrets = this.platform.secrets;
    if (!secrets) return null;
    try {
      const saved = await SyncAccount.savedServer(secrets);
      if (!saved || normalizeServerUrl(saved) !== serverUrl) return null;
      return await SyncAccount.restore(new SyncApi(saved), secrets);
    } catch {
      return null;
    }
  }

  /** On a server that takes new accounts only with a sign-up code or a
   * vault invite, a sign-up names this link's invite (`signupCode`: one
   * from the server's admin, when the invite is not taken). */
  async signIn(mode: "login" | "signup", email: string, password: string, setupCode: string, signupCode = ""): Promise<void> {
    this.busy = true;
    this.error = null;
    try {
      const api = new SyncApi(this.server);
      if (mode === "signup") {
        if (password.length < 8) throw new Error("Use a password of at least 8 characters.");
        const code = signupCode.trim();
        const inviteId = this.link ? parseInviteLink(this.link).inviteId : undefined;
        let made: Awaited<ReturnType<typeof SyncAccount.signUp>>;
        try {
          made = await SyncAccount.signUp(api, email, password, setupCode || undefined, this.device, {
            ...(inviteId && { inviteId }),
            ...(code && { signupCode: code }),
          });
        } catch (e) {
          if (e instanceof SyncApiError && e.code === "bad_signup_code") {
            this.signupCodeNeeded = true;
            throw new Error(code ? SIGNUP_CODE_REFUSED : INVITE_SIGNUP_REFUSED, { cause: e });
          }
          throw e;
        }
        const { account, recoveryWords } = made;
        this.account = account;
        await this.persist(account);
        this.recoveryWords = recoveryWords;
        this.step = "recovery";
        return;
      }
      const account = await SyncAccount.logIn(api, email, password, this.device);
      this.account = account;
      await this.persist(account);
    } catch (e) {
      this.error = this.explain(e);
      return;
    } finally {
      this.busy = false;
    }
    await this.preview();
  }

  private async persist(account: SyncAccount) {
    if (this.platform.secrets) await account.save(this.platform.secrets);
  }

  /** The user compared the owner's new safety code with them: pin the
   * owner's keys from the invite (and its vault's owner), then read the
   * invite again. */
  async confirmChangedKeys(): Promise<void> {
    const changed = this.changed;
    const account = this.account;
    if (!changed || !account || !this.link || this.step !== "error") return;
    this.busy = true;
    const generation = this.generation;
    try {
      const keyring = await loadKeyring(account, (r) => this.conflicts.push(r));
      if (generation !== this.generation) return;
      await pinConfirmedKeys(keyring, changed.userId, changed.keys, changed.vaultId);
    } catch (e) {
      if (generation !== this.generation) return;
      this.busy = false;
      this.error = this.explain(e);
      return;
    }
    if (generation !== this.generation) return;
    this.changed = null;
    this.error = null;
    await this.preview();
  }

  /** After sign-up, once the user saved the recovery words: the server is
   * told, so the reminder does not show (it does when this fails). */
  async confirmRecoverySaved(): Promise<void> {
    const words = this.recoveryWords;
    this.recoveryWords = null;
    if (words) await this.account?.recoveryConfirm(words).catch(() => {});
    await this.preview();
  }

  /** Read the invite and ask before accepting: nothing changes until Join. */
  private async preview(): Promise<void> {
    const account = this.account;
    const link = this.link;
    if (!account || !link) return;
    this.step = "working";
    this.message = "Reading the invite...";
    this.busy = true;
    const generation = this.generation;
    try {
      const keyring = await loadKeyring(account, (r) => this.conflicts.push(r));
      // Closed or replaced meanwhile: nothing of this link is kept.
      if (generation !== this.generation) return;
      this.keyring = keyring;
      const p = await previewInvite(account.api, account, keyring, link);
      if (generation !== this.generation) return;
      this.vault = {
        vaultId: p.vaultId,
        vaultName: p.vaultName,
        role: p.role,
        ownerCode: safetyCode(p.ownerBoxPublic, p.ownerSignPublic),
      };
      this.step = "confirm";
      this.busy = false;
    } catch (e) {
      if (generation !== this.generation) return;
      this.failOrSignIn(e);
    }
  }

  /** The user said Join: accept the invite. */
  async join(): Promise<void> {
    const account = this.account;
    const link = this.link;
    const keyring = this.keyring;
    const shown = this.vault;
    if (!account || !link || !keyring || !shown || this.step !== "confirm") return;
    this.step = "working";
    this.message = "Accepting the invite...";
    this.busy = true;
    this.error = null;
    const generation = this.generation;
    try {
      const vault = await acceptInvite(account.api, account, keyring, link);
      // Closed meanwhile: accepted all the same, so it can be connected
      // later from Sync settings.
      if (generation !== this.generation) return;
      // Used: forget the secret.
      this.link = null;
      if (vault.vaultId !== shown.vaultId) {
        // The invite opened to another vault than the one the user agreed
        // to join: connect nothing.
        this.fail(new Error("The invite now leads to another vault than the one you were shown, so no folder was connected to it. Ask the owner for a new invite."));
        return;
      }
      this.vault = { ...vault, ownerCode: shown.ownerCode };
      this.step = "choose";
      this.busy = false;
    } catch (e) {
      if (generation !== this.generation) return;
      this.failOrSignIn(e);
    }
  }

  private failOrSignIn(e: unknown) {
    if (e instanceof SyncApiError && e.status === 401) {
      // The saved session is no longer valid: sign in again.
      this.account = null;
      this.error = describeError(e);
      this.step = "signin";
      this.busy = false;
      return;
    }
    this.fail(e);
  }

  /** Pick a folder for the vault, suggesting a new one named after it. A
   * folder that already holds files that would sync is opened only once the
   * user agrees to share them (`shareFiles`). */
  async chooseFolder(): Promise<void> {
    const vault = this.vault;
    if (!vault || !this.account || !this.keyring) return;
    this.error = null;
    const path = await this.platform.pickVaultFolder({ suggestedName: vault.vaultName });
    if (!path) return;
    const existing = await loadConnection(path).catch(() => null);
    if (existing && existing.vaultId !== vault.vaultId) {
      this.error = "This folder already syncs with another vault. Choose another folder.";
      return;
    }
    let count: number;
    try {
      count = await countSharedFiles(this.platform.createAdapter(path));
    } catch {
      this.error = "Could not read that folder. Choose another folder.";
      return;
    }
    if (count > 0) {
      this.picked = path;
      this.message = `${count} ${count === 1 ? "file" : "files"} here will be shared with the members of "${vault.vaultName}". Continue?`;
      this.step = "share-files";
      return;
    }
    await this.connectFolder(path);
  }

  /** The user agreed to share the files in the folder picked. */
  async shareFiles(): Promise<void> {
    const path = this.picked;
    if (!path || this.step !== "share-files") return;
    this.picked = null;
    await this.connectFolder(path);
  }

  /** Back to choosing a folder, without opening the one picked. */
  chooseAnother(): void {
    if (this.step !== "share-files") return;
    this.picked = null;
    this.message = "";
    this.step = "choose";
  }

  /** Open the folder and connect it. */
  private async connectFolder(path: string): Promise<void> {
    const vault = this.vault;
    const account = this.account;
    const keyring = this.keyring;
    if (!vault || !account || !keyring) return;
    this.step = "working";
    this.message = `Opening "${vault.vaultName}"...`;
    this.busy = true;
    const app = await this.hooks.open(path);
    if (!app) {
      this.fail(new Error("Could not open that folder."));
      return;
    }
    for (const r of this.conflicts.splice(0)) app.sync.keyringConflicts(r);
    const joined = await app.sync.joinAccepted(account, keyring, { id: vault.vaultId, name: vault.vaultName });
    if (!joined) {
      this.fail(new Error(app.sync.error ?? "Could not connect the folder to the vault."));
      return;
    }
    this.reset();
  }
}
