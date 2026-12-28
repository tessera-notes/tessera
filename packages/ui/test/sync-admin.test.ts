// The server admin section's controller against a real test server: who
// sees it, sign-up codes, the sign-up mode, accounts, clean-up, backups,
// retention and deleting an account.

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

vi.mock("../src/sync/idb-sync-state", async () => (await import("./helpers/memory-idb")).memoryIdb());

import { SyncAccount, SyncApi, type BackupStatus } from "@tessera-notes/sync";
import { DELETED_MEMBER, SIGNUP_CODE_NEEDED, SIGNUP_CODE_REFUSED, type SyncController } from "../src/sync/sync-controller.svelte";
import {
  BACKUP_WARNINGS,
  cleanUpText,
  DELETE_ACCOUNT_NOTE,
  DELETE_EMAIL_MISMATCH,
  deleteAccountTitle,
  disableConfirmText,
  formatBytes,
  lastBackupText,
  lastDrillText,
  RETENTION_RESET_TEXT,
  retentionPreviewText,
  signupCodeText,
} from "../src/sync/admin-text";
import { INVITE_SIGNUP_REFUSED, InviteFlow } from "../src/sync/invite-flow.svelte";
import type { Platform } from "../src/platform";
import { startServer, type TestServer } from "../../sync/test/helpers/server";
import { appFor, nextEmail } from "./helpers/app";

let server: TestServer;
/** Lets the test post backup reports as the backup container does. */
const BACKUP_TOKEN = "backup-token-for-the-admin-tests-0123456789";
const controllers: SyncController[] = [];
/** The first account: the admin, signed in through the app. */
let admin: SyncController;
const adminEmail = nextEmail("admin");
const adminPassword = "admin password long";

async function app(name: string) {
  const a = await appFor(name);
  controllers.push(a.sync);
  return a;
}

beforeAll(async () => {
  process.env.TESSERA_BACKUP_TOKEN = BACKUP_TOKEN;
  try {
    server = await startServer();
  } finally {
    delete process.env.TESSERA_BACKUP_TOKEN;
  }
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

  test("backup warnings", { timeout: 60_000 }, async () => {
    const post = async (report: Record<string, unknown>) => {
      const res = await fetch(`${server.url}/api/v1/admin/backup-status`, {
        method: "POST",
        headers: { Authorization: `Bearer ${BACKUP_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(report),
      });
      expect(res.status).toBe(204);
    };
    await admin.loadAdmin();
    expect(admin.admin!.stats.backup).toEqual({ lastBackup: null, lastDrill: null, warning: "none" });
    expect(admin.backupWarning).toBe("No automatic backups are set up");

    // The last backup is older than 2 days.
    const day = 86_400_000;
    const old = Date.now() - 3 * day;
    await post({ kind: "backup", ok: true, at: old, bytes: 5 * 1024 * 1024, snapshot: "a1b2", error: "" });
    await admin.loadAdmin();
    expect(admin.backupWarning).toBe("No backup in 2 days");
    expect(lastBackupText(admin.admin!.stats.backup!.lastBackup!)).toBe(`Last backup: ${new Date(old).toLocaleString()}, 5.0 MB`);

    // The panel's banner reads the status afresh, without the admin section.
    const failedAt = Date.now() - 1000;
    await post({ kind: "backup", ok: false, at: failedAt, bytes: 0, snapshot: "", error: "the backup machine did not answer" });
    await admin.refreshBackup();
    expect(admin.backupWarning).toBe("The last backup failed");
    expect(lastBackupText(admin.backup!.lastBackup!)).toBe(`Last backup: ${new Date(failedAt).toLocaleString()}, failed: the backup machine did not answer`);

    const now = Date.now();
    await post({ kind: "backup", ok: true, at: now, bytes: 1536, snapshot: "c3d4", error: "" });
    await post({ kind: "drill", ok: false, at: now, bytes: 0, snapshot: "c3d4", error: "a blob is missing" });
    await admin.refreshBackup();
    expect(admin.backupWarning).toBe("The last restore check failed");
    expect(lastDrillText(admin.backup!.lastDrill!)).toBe(`Last restore check: ${new Date(now).toLocaleString()}, failed: a blob is missing`);

    await post({ kind: "drill", ok: true, at: now, bytes: 1536, snapshot: "c3d4", error: "" });
    await admin.refreshBackup();
    expect(admin.backupWarning).toBeNull();
    expect(lastBackupText(admin.backup!.lastBackup!)).toBe(`Last backup: ${new Date(now).toLocaleString()}, 1.5 KB`);
    expect(lastDrillText(admin.backup!.lastDrill!)).toBe(`Last restore check: ${new Date(now).toLocaleString()}`);

    // Restore checks that stopped running.
    await post({ kind: "drill", ok: true, at: now - 41 * day, bytes: 1536, snapshot: "c3d4", error: "" });
    await admin.refreshBackup();
    expect(admin.backup!.warning).toBe("drill_stale");
    expect(admin.backupWarning).toBe("No restore check in over a month");
    await post({ kind: "drill", ok: true, at: now, bytes: 1536, snapshot: "c3d4", error: "" });
    await admin.refreshBackup();
    expect(admin.backupWarning).toBeNull();

    // A warning a newer server knows and this app does not still shows.
    admin.backup = { ...admin.backup!, warning: "something_new" as NonNullable<BackupStatus["warning"]> };
    expect(admin.backupWarning).toBe("The backups need attention");

    expect(BACKUP_WARNINGS).toEqual({
      none: "No automatic backups are set up",
      failed: "The last backup failed",
      stale: "No backup in 2 days",
      drill_failed: "The last restore check failed",
      drill_stale: "No restore check in over a month",
    });

    // Not an admin: no banner, and nothing is asked for.
    const b = await app("not-admin");
    await b.sync.signUp(server.url, nextEmail("not-admin"), "not admin password", "");
    await b.sync.refreshBackup();
    expect(b.sync.backup).toBeNull();
    expect(b.sync.backupWarning).toBeNull();
  });

  test("lowering retention shows the preview", { timeout: 60_000 }, async () => {
    await admin.loadAdmin();
    expect(admin.admin!.settings.retentionDays).toEqual({ value: 30, source: "env" });
    expect(admin.admin!.settings.deletedRetentionDays).toEqual({ value: 90, source: "env" });

    // Raising asks nothing.
    expect(await admin.retentionQuestion("retentionDays", 40)).toBeNull();
    expect(await admin.retentionQuestion("deletedRetentionDays", 90)).toBeNull();

    // Lowering tells what the next clean-up removes, from the server.
    const q = await admin.retentionQuestion("deletedRetentionDays", 60);
    expect(q).toMatch(/^The next clean-up will remove \d+ old versions? and \d+ deleted notes? \(.+\)\.$/);
    await admin.setRetention("deletedRetentionDays", 60);
    expect(admin.adminError).toBeNull();
    expect(admin.admin!.settings.deletedRetentionDays).toEqual({ value: 60, source: "admin" });
    expect(await admin.retentionQuestion("retentionDays", 7)).toMatch(/^The next clean-up will remove /);
    await admin.setRetention("retentionDays", 7);
    expect(admin.admin!.settings.retentionDays).toEqual({ value: 7, source: "admin" });

    // Deleted notes are never kept for less time than old versions.
    expect(await admin.retentionQuestion("deletedRetentionDays", 3)).toBeUndefined();
    expect(admin.adminError).toBe("Deleted notes cannot be kept for less time than old versions.");
    await admin.setRetention("retentionDays", 0);
    expect(admin.adminError).toBe("Enter a whole number of days, from 1 to 36500.");
    expect(admin.admin!.settings.retentionDays).toEqual({ value: 7, source: "admin" });

    // Handing a stored value back may lower it too: that asks as well.
    expect(await admin.retentionQuestion("retentionDays", null)).toBe(RETENTION_RESET_TEXT);
    await admin.setRetention("retentionDays", null);
    await admin.setRetention("deletedRetentionDays", null);
    expect(admin.admin!.settings.retentionDays).toEqual({ value: 30, source: "env" });
    expect(admin.admin!.settings.deletedRetentionDays).toEqual({ value: 90, source: "env" });
    // Nothing stored: nothing to hand back, nothing to ask.
    expect(await admin.retentionQuestion("retentionDays", null)).toBeNull();

    expect(retentionPreviewText({ versions: 3, deletedFiles: 1, bytes: 1536 })).toBe("The next clean-up will remove 3 old versions and 1 deleted note (1.5 KB).");
    expect(retentionPreviewText({ versions: 1, deletedFiles: 0, bytes: 0 })).toBe("The next clean-up will remove 1 old version and 0 deleted notes (0 bytes).");
  });

  test("delete account needs the typed email", { timeout: 120_000 }, async () => {
    // B signs up with a sign-up code, owns a vault the admin is a member of,
    // and is a member of a vault of the admin's.
    await admin.setSignupMode("invite");
    await admin.createSignupCode("for B", 7);
    const code = admin.newSignupCode!;
    const b = await app("doomed");
    const email = nextEmail("doomed");
    try {
      await b.sync.signUp(server.url, email, "doomed password long", "", code.code);
    } finally {
      await admin.setSignupMode(null);
    }
    expect(b.sync.error).toBeNull();
    await b.sync.confirmRecoverySaved();
    await b.sync.connectNew("Doomed notes");
    await b.sync.syncNow();
    const doomedVault = b.sync.connection!.vaultId;

    const joined = await app("admin-joins");
    await joined.sync.logIn(server.url, adminEmail, adminPassword);
    const join = async (who: Awaited<ReturnType<typeof app>>, link: string) => {
      const flow = new InviteFlow(who.app.platform, { current: () => who.app, open: async () => null });
      await flow.start(link);
      expect(flow.error).toBeNull();
      expect(flow.step).toBe("confirm");
      await flow.join();
      expect(flow.error).toBeNull();
      expect(flow.step).toBe("choose");
    };
    await join(joined, (await b.sync.createInviteLink("editor"))!);
    await b.sync.syncNow();

    const team = await app("admin-team");
    await team.sync.logIn(server.url, adminEmail, adminPassword);
    await team.sync.connectNew("Admin team");
    await team.sync.syncNow();
    await join(b, (await team.sync.createInviteLink("editor"))!);
    await team.sync.syncNow();
    expect((await team.sync.members())!.members.find((m) => m.email === email)).toMatchObject({ role: "editor", deleted: false });

    await admin.loadAdmin();
    const row = admin.admin!.users.find((u) => u.email === email)!;
    const preview = await admin.deletePreview(row.id);
    expect(admin.adminError).toBeNull();
    expect(preview).toEqual({ ownedVaults: [{ id: doomedVault, name: "Doomed notes", members: 1 }], memberships: 1, devices: 1 });
    expect(deleteAccountTitle(email)).toBe(`Delete ${email}?`);
    expect(DELETE_ACCOUNT_NOTE).toBe("Their notes on their own devices are not touched. They can sign up again with the same email.");

    // A vault the admin cannot read is named as such.
    const other = await app("unreadable");
    const otherEmail = nextEmail("unreadable");
    await other.sync.signUp(server.url, otherEmail, "unreadable password", "");
    await other.sync.connectNew("Private");
    await other.sync.syncNow();
    await admin.loadAdmin();
    const otherRow = admin.admin!.users.find((u) => u.email === otherEmail)!;
    expect((await admin.deletePreview(otherRow.id))!.ownedVaults).toEqual([{ id: other.sync.connection!.vaultId, name: null, members: 0 }]);

    // Another email deletes nothing.
    expect(await admin.deleteAccount(row.id, otherEmail)).toBe(false);
    expect(admin.adminError).toBe(DELETE_EMAIL_MISMATCH);
    expect(await admin.deleteAccount(row.id, "")).toBe(false);
    expect(admin.admin!.users.some((u) => u.id === row.id)).toBe(true);
    // The admin's own account cannot be deleted.
    expect(await admin.deleteAccount(admin.account!.userId, adminEmail)).toBe(false);
    expect(admin.adminError).toBe("You cannot delete your own account.");

    // Typed as the email, case and spaces aside.
    expect(await admin.deleteAccount(row.id, `  ${email.toUpperCase()} `)).toBe(true);
    expect(admin.adminError).toBeNull();
    expect(admin.admin!.users.some((u) => u.id === row.id)).toBe(false);
    expect(admin.admin!.users.some((u) => u.id === admin.account!.userId)).toBe(true);
    // Gone already: said so.
    expect(await admin.deleteAccount(row.id, email)).toBe(false);
    expect(admin.adminError).toBe("This account no longer exists on the server.");

    // The code it used says so.
    const used = admin.admin!.codes.find((c) => c.id === code.id)!;
    expect(used.usedByDeleted).toBe(true);
    expect(signupCodeText(used, () => "nobody")).toBe("Used by a deleted account");

    // The admin's vault shows B as deleted, and the owner removes them.
    const m = (await team.sync.members())!.members.find((x) => x.userId === row.id)!;
    expect(m).toMatchObject({ deleted: true, role: "editor" });
    expect(DELETED_MEMBER).toBe("This member's account was deleted from the server");
    expect(team.sync.mayRemove(row.id)).toBe(true);
    await team.sync.removeMember(row.id);
    expect(team.sync.error).toBeNull();
    expect((await team.sync.members())!.members.some((x) => x.userId === row.id)).toBe(false);

    // B's device is signed out; the email signs up again.
    await b.sync.syncNow();
    expect(b.sync.uiState).toBe("signed-out");
    const again = await app("again");
    await again.sync.signUp(server.url, email, "a new password long", "");
    expect(again.sync.error).toBeNull();
    expect(again.sync.recoveryWords).toHaveLength(24);
  });
});
