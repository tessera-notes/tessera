import { beforeEach, describe, expect, test, vi } from "vitest";

const sync = vi.hoisted(() => ({ previewInvite: vi.fn(), acceptInvite: vi.fn() }));
const tools = vi.hoisted(() => ({ loadKeyring: vi.fn() }));
vi.mock("@tessera-notes/sync", async (real) => ({ ...(await real<object>()), ...sync }));
vi.mock("../src/sync/keyring-tools", async (real) => ({ ...(await real<object>()), ...tools }));
const idb = vi.hoisted(() => ({ loadConnection: vi.fn() }));
vi.mock("../src/sync/idb-sync-state", async (real) => ({ ...(await real<object>()), ...idb }));

import { MemoryAdapter } from "@tessera-notes/core";
import { KeyChangedError, safetyCode } from "@tessera-notes/sync";
import type { TesseraApp } from "../src/app.svelte";
import type { Platform } from "../src/platform";
import { InviteFlow, OTHER_OWNER } from "../src/sync/invite-flow.svelte";

const SERVER = "http://127.0.0.1:8484";
const LINK = `tessera://invite?server=${encodeURIComponent(SERVER)}&id=${"i".repeat(22)}#${"s".repeat(43)}`;
const KEY = new Uint8Array(32);
const preview = { vaultId: "v1", vaultName: "Team notes", role: "editor", ownerId: "o", ownerBoxPublic: KEY, ownerSignPublic: KEY };

/** A flow whose open vault is signed in to the link's server. */
function flow() {
  const app = { sync: { account: { api: { baseUrl: SERVER } }, accountState: "active" } } as unknown as TesseraApp;
  return new InviteFlow({ isMobile: false, os: "linux" } as unknown as Platform, { current: () => app, open: async () => null });
}

const keyringOf = (f: InviteFlow) => (f as unknown as { keyring: unknown }).keyring;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("InviteFlow", () => {
  test("a preview for a link closed meanwhile neither keeps its keyring nor reads the invite", async () => {
    let loaded!: (ring: unknown) => void;
    tools.loadKeyring.mockReturnValueOnce(new Promise((ok) => (loaded = ok)));
    sync.previewInvite.mockResolvedValue(preview);
    const f = flow();
    const started = f.start(LINK);
    await vi.waitFor(() => expect(tools.loadKeyring).toHaveBeenCalled());
    f.close();
    loaded({ ring: 1 });
    await started;
    expect(keyringOf(f)).toBeNull();
    expect(sync.previewInvite).not.toHaveBeenCalled();
    expect(f.step).toBe("closed");
  });

  test("join refuses an invite accepted for another vault than the one previewed", async () => {
    tools.loadKeyring.mockResolvedValue({ ring: 1 });
    sync.previewInvite.mockResolvedValue(preview);
    sync.acceptInvite.mockResolvedValue({ vaultId: "v2", vaultName: "Other notes", role: "editor" });
    const f = flow();
    await f.start(LINK);
    expect(f.step).toBe("confirm");
    await f.join();
    expect(sync.acceptInvite).toHaveBeenCalledOnce();
    expect(f.step).toBe("error");
    expect(f.error).toMatch(/another vault/);
    expect(f.vault?.vaultId).not.toBe("v2");
  });

  test("a folder that already holds files asks before sharing them, and the picker suggests a new folder", async () => {
    tools.loadKeyring.mockResolvedValue({ ring: 1 });
    sync.previewInvite.mockResolvedValue(preview);
    sync.acceptInvite.mockResolvedValue({ vaultId: "v1", vaultName: "Team notes", role: "editor" });
    idb.loadConnection.mockResolvedValue(null);
    const folders: Record<string, Record<string, string>> = {
      "/full": { "a.md": "a", "Sub/b.md": "b", "Sub/pic.png": "p", ".obsidian/app.json": "{}", ".git/HEAD": "x" },
      "/empty": {},
    };
    const picks = ["/full", "/full", "/empty"];
    const pickVaultFolder = vi.fn(async () => picks.shift() ?? null);
    const joinAccepted = vi.fn(async () => true);
    const open = vi.fn(async () => ({ sync: { keyringConflicts: () => {}, joinAccepted, error: null } }) as unknown as TesseraApp);
    const app = { sync: { account: { api: { baseUrl: SERVER } }, accountState: "active" } } as unknown as TesseraApp;
    const platform = { isMobile: false, os: "linux", pickVaultFolder, createAdapter: (p: string) => new MemoryAdapter(folders[p]) };
    const f = new InviteFlow(platform as unknown as Platform, { current: () => app, open });
    await f.start(LINK);
    await f.join();
    expect(f.step).toBe("choose");

    // Three files would be shared: asked first, nothing opened; Cancel goes back.
    await f.chooseFolder();
    expect(pickVaultFolder).toHaveBeenLastCalledWith({ suggestedName: "Team notes" });
    expect(f.step).toBe("share-files");
    expect(f.message).toBe('3 files here will be shared with the members of "Team notes". Continue?');
    expect(open).not.toHaveBeenCalled();
    f.chooseAnother();
    expect(f.step).toBe("choose");

    // Continue opens that folder.
    await f.chooseFolder();
    expect(f.step).toBe("share-files");
    await f.shareFiles();
    expect(open).toHaveBeenCalledWith("/full");
    expect(joinAccepted).toHaveBeenCalledOnce();

    // An empty folder is opened without asking.
    await f.start(LINK);
    await f.join();
    await f.chooseFolder();
    expect(open).toHaveBeenLastCalledWith("/empty");
  });

  test("confirming the owner's new safety code replaces the pins and reads the invite again", async () => {
    const old = new Uint8Array(32).fill(7);
    const save = vi.fn(async () => ({ conflicts: [], vaultConflicts: [] }));
    const ring = {
      pins: new Map([["o", { boxPublic: old, signPublic: old, via: "invite", at: 1 }]]),
      vaults: new Map([["v1", { ownerId: "o", ownerSignPublic: old }]]),
      replacePin: vi.fn(),
      save,
    };
    tools.loadKeyring.mockResolvedValue(ring);
    sync.previewInvite.mockRejectedValueOnce(new KeyChangedError("o", { boxPublic: KEY, signPublic: KEY }, "v1")).mockResolvedValue(preview);
    const f = flow();
    await f.start(LINK);
    expect(f.step).toBe("error");
    expect(f.error).toContain(safetyCode(old, old));
    expect(f.error).toContain(safetyCode(KEY, KEY));
    expect(f.error).not.toMatch(/ask for a new invite/);
    expect(f.changed).not.toBeNull();

    await f.confirmChangedKeys();
    expect(ring.replacePin).toHaveBeenCalledWith("o", { boxPublic: KEY, signPublic: KEY }, "safety-code");
    expect(ring.vaults.get("v1")).toEqual({ ownerId: "o", ownerSignPublic: KEY });
    expect(save).toHaveBeenCalled();
    expect(sync.previewInvite).toHaveBeenCalledTimes(2);
    expect(f.step).toBe("confirm");
    expect(f.changed).toBeNull();
    expect(f.error).toBeNull();
  });

  test("an invite naming another owner than the vault's pin offers no confirmation", async () => {
    const old = new Uint8Array(32).fill(7);
    const ring = {
      pins: new Map(),
      vaults: new Map([["v1", { ownerId: "the-owner-i-know", ownerSignPublic: old }]]),
      replacePin: vi.fn(),
      save: vi.fn(),
    };
    tools.loadKeyring.mockResolvedValue(ring);
    sync.previewInvite.mockRejectedValueOnce(new KeyChangedError("o", { boxPublic: KEY, signPublic: KEY }, "v1"));
    const f = flow();
    await f.start(LINK);
    expect(f.step).toBe("error");
    expect(f.error).toBe(OTHER_OWNER);
    expect(f.changed).toBeNull();
    await f.confirmChangedKeys();
    expect(ring.replacePin).not.toHaveBeenCalled();
    expect(ring.vaults.get("v1")).toEqual({ ownerId: "the-owner-i-know", ownerSignPublic: old });
  });
});
