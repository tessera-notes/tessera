import { beforeEach, describe, expect, test, vi } from "vitest";

const sync = vi.hoisted(() => ({ previewInvite: vi.fn(), acceptInvite: vi.fn() }));
const tools = vi.hoisted(() => ({ loadKeyring: vi.fn() }));
vi.mock("@tessera-notes/sync", async (real) => ({ ...(await real<object>()), ...sync }));
vi.mock("../src/sync/keyring-tools", async (real) => ({ ...(await real<object>()), ...tools }));

import type { TesseraApp } from "../src/app.svelte";
import type { Platform } from "../src/platform";
import { InviteFlow } from "../src/sync/invite-flow.svelte";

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
});
