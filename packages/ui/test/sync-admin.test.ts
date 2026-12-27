// The server admin section's controller against a real test server: who
// sees it, sign-up codes, the sign-up mode, accounts and clean-up.

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

vi.mock("../src/sync/idb-sync-state", async () => (await import("./helpers/memory-idb")).memoryIdb());

import { SyncAccount, SyncApi } from "@tessera-notes/sync";
import { SIGNUP_CODE_NEEDED, SIGNUP_CODE_REFUSED, type SyncController } from "../src/sync/sync-controller.svelte";
import { cleanUpText, disableConfirmText, formatBytes } from "../src/sync/admin-text";
import { INVITE_SIGNUP_REFUSED, InviteFlow } from "../src/sync/invite-flow.svelte";
import type { Platform } from "../src/platform";
import { startServer, type TestServer } from "../../sync/test/helpers/server";
import { appFor, nextEmail } from "./helpers/app";

let server: TestServer;
const controllers: SyncController[] = [];
/** The first account: the admin, signed in through the app. */
let admin: SyncController;
const adminEmail = nextEmail("admin");

async function app(name: string) {
  const a = await appFor(name);
  controllers.push(a.sync);
  return a;
}

beforeAll(async () => {
  server = await startServer();
  const a = await appFor("admin");
  admin = a.sync;
  await admin.signUp(server.url, adminEmail, "admin password long", server.setupCode);
  expect(admin.error).toBeNull();
  admin.confirmRecoverySaved();
}, 120_000);
afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose();
});
afterAll(async () => {
  admin?.dispose();
  await server?.stop();
});

describe("server admin", () => {
  test("admin section shows only for admins", { timeout: 60_000 }, async () => {
    expect(admin.isAdmin).toBe(true);
    await admin.loadAdmin();
    expect(admin.adminError).toBeNull();
    expect(admin.admin?.users.some((u) => u.id === admin.account!.userId && u.admin)).toBe(true);

    const b = await app("member");
    const email = nextEmail("member");
    await b.sync.signUp(server.url, email, "member password long", "");
    expect(b.sync.error).toBeNull();
    expect(b.sync.isAdmin).toBe(false);
    // Nothing loads for a non-admin, even when asked.
    await b.sync.loadAdmin();
    expect(b.sync.admin).toBeNull();

    // Made an admin, the next log-in shows the section; made a member
    // again, it goes away once the server refuses the next admin call.
    await admin.loadAdmin();
    const row = admin.admin!.users.find((u) => u.email === email)!;
    await admin.setUser(row.id, { admin: true });
    expect(admin.admin!.users.find((u) => u.id === row.id)!.admin).toBe(true);
    const c = await app("member-again");
    await c.sync.logIn(server.url, email, "member password long");
    expect(c.sync.isAdmin).toBe(true);
    await admin.setUser(row.id, { admin: false });
    await c.sync.loadAdmin();
    expect(c.sync.isAdmin).toBe(false);
    expect(c.sync.admin).toBeNull();

    // Logging out hides it.
    await admin.logOut();
    expect(admin.isAdmin).toBe(false);
    await admin.logIn(server.url, adminEmail, "admin password long");
    expect(admin.isAdmin).toBe(true);
  });

  test("creating a sign-up code shows it once", { timeout: 60_000 }, async () => {
    await admin.loadAdmin();
    expect(admin.admin!.settings.signupMode).toEqual({ value: "open", source: "env" });
    await admin.setSignupMode("invite");
    expect(admin.admin!.settings.signupMode).toEqual({ value: "invite", source: "admin" });

    await admin.createSignupCode("for Sam", 7);
    const made = admin.newSignupCode;
    expect(made?.code).toMatch(/^[A-Z2-7-]{16,}$/);
    // The list knows the code by its id and note only.
    const listed = admin.admin!.codes.find((c) => c.id === made!.id);
    expect(listed).toMatchObject({ note: "for Sam", usedBy: null });
    expect(JSON.stringify(admin.admin)).not.toContain(made!.code);
    // A refresh keeps it on screen; dismissing it, or the next action, drops it.
    await admin.loadAdmin();
    expect(admin.newSignupCode?.code).toBe(made!.code);
    admin.dismissSignupCode();
    expect(admin.newSignupCode).toBeNull();

    // Without the code, the sign-up form asks for it.
    const b = await app("invited");
    const email = nextEmail("invited");
    expect(b.sync.signupCodeNeeded).toBe(false);
    await b.sync.signUp(server.url, email, "invited password long", "");
    expect(b.sync.error).toBe(SIGNUP_CODE_NEEDED);
    expect(b.sync.signupCodeNeeded).toBe(true);
    expect(b.sync.account).toBeNull();
    await b.sync.signUp(server.url, email, "invited password long", "", made!.code.toLowerCase());
    expect(b.sync.error).toBeNull();
    expect(b.sync.recoveryWords).toHaveLength(24);
    expect(b.sync.signupCodeNeeded).toBe(false);

    // Used: it admits nobody else, and the list names who used it.
    const c = await app("late");
    await c.sync.signUp(server.url, nextEmail("late"), "late password long", "", made!.code);
    expect(c.sync.error).toBe(SIGNUP_CODE_REFUSED);
    await admin.loadAdmin();
    expect(admin.admin!.codes.find((x) => x.id === made!.id)!.usedBy).toBe(b.sync.account!.userId);

    // Another code, then deleting it, drops the shown one and the listing.
    await admin.createSignupCode("", 1);
    const second = admin.newSignupCode!;
    await admin.deleteSignupCode(second.id);
    expect(admin.newSignupCode).toBeNull();
    expect(admin.admin!.codes.some((x) => x.id === second.id)).toBe(false);

    // Handed back to the server's configuration.
    await admin.setSignupMode(null);
    expect(admin.admin!.settings.signupMode).toEqual({ value: "open", source: "env" });
  });

  test("a vault invite lets its person sign up while the server takes only sign-up codes", { timeout: 60_000 }, async () => {
    const owner = await app("owner");
    await owner.sync.signUp(server.url, nextEmail("owner"), "owner password long", "");
    owner.sync.confirmRecoverySaved();
    await owner.sync.connectNew("Team notes");
    await owner.sync.syncNow();
    const link = (await owner.sync.createInviteLink("editor"))!;
    expect(link).toMatch(/^tessera:\/\/invite\?/);
    await admin.setSignupMode("invite");
    try {
      const platform = { isMobile: false, os: "linux" } as unknown as Platform;
      const flow = new InviteFlow(platform, { current: () => null, open: async () => null });
      await flow.start(link);
      expect(flow.step).toBe("signin");
      await flow.signIn("signup", nextEmail("friend"), "friend password long", "");
      expect(flow.error).toBeNull();
      expect(flow.step).toBe("recovery");
      expect(flow.recoveryWords).toHaveLength(24);

      // The invite admitted one account: the next one needs a sign-up code.
      const again = new InviteFlow(platform, { current: () => null, open: async () => null });
      await again.start(link);
      await again.signIn("signup", nextEmail("second"), "second password long", "");
      expect(again.error).toBe(INVITE_SIGNUP_REFUSED);
      expect(again.signupCodeNeeded).toBe(true);
      await admin.createSignupCode("", 7);
      await again.signIn("signup", nextEmail("second"), "second password long", "", admin.newSignupCode!.code);
      expect(again.error).toBeNull();
      expect(again.step).toBe("recovery");
    } finally {
      await admin.setSignupMode(null);
    }
  });

  test("accounts, quotas and clean-up", { timeout: 60_000 }, async () => {
    const b = await app("quota");
    const email = nextEmail("quota");
    await b.sync.signUp(server.url, email, "quota password long", "");
    await admin.loadAdmin();
    const row = admin.admin!.users.find((u) => u.email === email)!;
    expect(row).toMatchObject({ lastSeen: expect.any(Number), quotaMB: null, disabled: false, admin: false });

    await admin.setUser(row.id, { quotaMB: 5 });
    expect(admin.admin!.users.find((u) => u.id === row.id)!.quotaMB).toBe(5);
    await admin.setUser(row.id, { quotaMB: null });
    expect(admin.admin!.users.find((u) => u.id === row.id)!.quotaMB).toBeNull();

    await admin.setDefaultQuota(100);
    expect(admin.admin!.settings.defaultQuotaMB).toEqual({ value: 100, source: "admin" });
    await admin.setDefaultQuota(null);
    expect(admin.admin!.settings.defaultQuotaMB.source).toBe("env");

    // Disabling refuses the account's log-ins; enabling lets it in again.
    await admin.setUser(row.id, { disabled: true });
    expect(admin.admin!.users.find((u) => u.id === row.id)!.disabled).toBe(true);
    await expect(SyncAccount.logIn(new SyncApi(server.url), email, "quota password long")).rejects.toMatchObject({ code: "account_disabled" });
    await admin.setUser(row.id, { disabled: false });
    await SyncAccount.logIn(new SyncApi(server.url), email, "quota password long");

    // An admin cannot disable their own account.
    await admin.setUser(admin.account!.userId, { disabled: true });
    expect(admin.adminError).toBe("You cannot disable your own account.");
    expect(admin.admin!.users.find((u) => u.id === admin.account!.userId)!.disabled).toBe(false);

    await admin.cleanUp();
    expect(admin.adminError).toBeNull();
    expect(admin.cleanUpResult).toMatch(/^Removed \d+ old versions? and freed /);
    expect(admin.admin!.stats.lastHousekeeping).not.toBeNull();
    expect(admin.admin!.stats.users).toBeGreaterThanOrEqual(2);
  });

  test("clean-up and storage texts", () => {
    expect(cleanUpText({ versions: 3, tombstones: 2, blobs: 1, invites: 0, signupCodes: 0, bytesFreed: 1536, at: 0 })).toBe(
      "Removed 5 old versions and freed 1.5 KB",
    );
    expect(cleanUpText({ versions: 1, tombstones: 0, blobs: 0, invites: 0, signupCodes: 0, bytesFreed: 0, at: 0 })).toBe(
      "Removed 1 old version and freed 0 bytes",
    );
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(123 * 1024 * 1024 * 1024)).toBe("123 GB");
  });

  test("disabling asks first", () => {
    expect(disableConfirmText("b@example.com")).toBe("Disable b@example.com? They are signed out on every device until you enable them again.");
  });
});
