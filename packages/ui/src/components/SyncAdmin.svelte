<script lang="ts">
  import type { AdminSetting, AdminUser, SignupMode } from "@tessera-notes/sync";
  import { onDestroy } from "svelte";
  import type { TesseraApp } from "../app.svelte";
  import {
    cleanUpText,
    disableConfirmText,
    formatBytes,
    FROM_CONFIGURATION,
    lastBackupText,
    lastDrillText,
    SIGNUP_MODES,
    signupCodeText,
  } from "../sync/admin-text";
  import type { RetentionField } from "../sync/sync-controller.svelte";
  import DeleteAccountModal from "./DeleteAccountModal.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);
  const view = $derived(sync.admin);
  const self = $derived(sync.account?.userId ?? null);

  let codeNote = $state("");
  let codeDays = $state(7);
  let copied = $state(false);
  /** The account the "Delete account" dialog is open for. */
  let deleting = $state.raw<AdminUser | null>(null);

  $effect(() => {
    if (sync.isAdmin) void sync.loadAdmin();
  });
  // Shown once: leaving the section drops the new code.
  onDestroy(() => sync.dismissSignupCode());

  async function newCode() {
    copied = false;
    await sync.createSignupCode(codeNote, codeDays);
    if (sync.newSignupCode) codeNote = "";
  }

  async function copyCode() {
    const made = sync.newSignupCode;
    if (!made) return;
    copied = await navigator.clipboard.writeText(made.code).then(
      () => true,
      () => false,
    );
  }

  function setMode(value: string) {
    if (SIGNUP_MODES.some((m) => m.value === value)) void sync.setSignupMode(value as SignupMode);
  }

  /** An MB field: empty is null; anything else must be a whole number. */
  function mb(text: string): number | null {
    const t = text.trim();
    return t === "" ? null : Number(t);
  }

  function setDefaultQuota(e: Event) {
    e.preventDefault();
    const input = (e.currentTarget as HTMLFormElement).elements.namedItem("defaultQuotaMB") as HTMLInputElement;
    const value = mb(input.value);
    if (value !== null) void sync.setDefaultQuota(value);
  }

  function setQuota(u: AdminUser, text: string) {
    const value = mb(text);
    if (value === u.quotaMB) return;
    void sync.setUser(u.id, { quotaMB: value });
  }

  /** Disabling asks first; enabling does not. */
  async function setDisabled(u: AdminUser, input: HTMLInputElement) {
    const disable = input.checked;
    if (disable && !(await app.confirm("Disable account", disableConfirmText(u.email), "Disable"))) {
      input.checked = false;
      return;
    }
    await sync.setUser(u.id, { disabled: disable });
  }

  /** Lowering a retention period (or handing it back to the server's
   * configuration) asks first, with what the next clean-up would remove. */
  async function setRetention(field: RetentionField, days: number | null, input?: HTMLInputElement) {
    const question = await sync.retentionQuestion(field, days);
    const keep = () => {
      if (input && view) input.value = String(view.settings[field].value);
    };
    if (question === undefined) return keep();
    if (question !== null && !(await app.confirm("Lower how long notes are kept", question, "Lower it"))) return keep();
    await sync.setRetention(field, days);
  }

  function submitRetention(e: Event, field: RetentionField) {
    e.preventDefault();
    const input = (e.currentTarget as HTMLFormElement).elements.namedItem(field) as HTMLInputElement;
    const t = input.value.trim();
    if (t !== "") void setRetention(field, Number(t), input);
  }

  const RETENTION: { field: RetentionField; label: string; name: (n: number) => string; about: string }[] = [
    {
      field: "retentionDays",
      label: "Days to keep old versions",
      name: (n) => `Keep old versions for ${n} ${n === 1 ? "day" : "days"}`,
      about: "Versions of a note replaced by a newer one, for its history.",
    },
    {
      field: "deletedRetentionDays",
      label: "Days to keep deleted notes",
      name: (n) => `Keep deleted notes for ${n} ${n === 1 ? "day" : "days"}`,
      about: "Deleted notes can be restored until then. Never less than old versions.",
    },
  ];

  const date = (t: number) => new Date(t).toLocaleDateString();
  const dateTime = (t: number) => new Date(t).toLocaleString();
  const emailOf = (id: string) => view?.users.find((u) => u.id === id)?.email ?? id;
  const quotaText = (mbValue: number) => (mbValue === 0 ? "unlimited" : `${mbValue} MB`);
  const fromEnv = (s: AdminSetting<unknown>) => s.source === "env";
</script>

<div class="sync-admin">
  <div class="setting-item setting-item-heading"><div class="setting-item-name">Server admin</div>
    <div class="setting-item-control"><button disabled={sync.busy} onclick={() => void sync.loadAdmin()}>Refresh</button></div></div>
  <p class="setting-item-description">Accounts show only their email, sizes and times. Nobody, admins included, can read anyone's notes or file names on the server.</p>
  {#if sync.adminError}<div class="sync-error" role="alert">{sync.adminError}</div>{/if}

  {#if view === null}
    <p class="setting-item-description">Loading...</p>
  {:else}
    <!-- Drawn afresh on each load, so a control the server refused shows
      the stored value again. -->
    {#key view}
    <div class="setting-item sync-admin-signup-mode">
      <div class="setting-item-info"><div class="setting-item-name">Who can sign up</div>
        <div class="setting-item-description">
          {#if fromEnv(view.settings.signupMode)}{FROM_CONFIGURATION}{:else}Set here. The server's configuration applies again once you hand it back.{/if}
        </div></div>
      <div class="setting-item-control">
        <select name="signupMode" aria-label="Who can sign up" value={view.settings.signupMode.value} disabled={sync.busy}
          onchange={(e) => setMode(e.currentTarget.value)}>
          {#each SIGNUP_MODES as m (m.value)}<option value={m.value}>{m.label}</option>{/each}
        </select>
        {#if !fromEnv(view.settings.signupMode)}
          <button disabled={sync.busy} onclick={() => void sync.setSignupMode(null)}>Use the server's configuration</button>
        {/if}
      </div>
    </div>

    <form class="setting-item sync-admin-default-quota" onsubmit={setDefaultQuota}>
      <div class="setting-item-info"><div class="setting-item-name">Default storage quota</div>
        <div class="setting-item-description">
          For every account without its own quota, in MB: 0 is unlimited. Now {quotaText(view.settings.defaultQuotaMB.value)}{#if fromEnv(view.settings.defaultQuotaMB)}
            {" "}{FROM_CONFIGURATION}{/if}.
        </div></div>
      <div class="setting-item-control">
        <input name="defaultQuotaMB" type="number" min="0" step="1" value={view.settings.defaultQuotaMB.value} aria-label="Default storage quota in MB" />
        <button type="submit" disabled={sync.busy}>Save</button>
        {#if !fromEnv(view.settings.defaultQuotaMB)}
          <button type="button" disabled={sync.busy} onclick={() => void sync.setDefaultQuota(null)}>Use the server's configuration</button>
        {/if}
      </div>
    </form>

    <div class="setting-item setting-item-heading"><div class="setting-item-name">Sign-up codes</div></div>
    <div class="setting-item sync-admin-new-code">
      <div class="setting-item-info"><div class="setting-item-name">New sign-up code</div>
        <div class="setting-item-description">Lets one person create an account while only sign-up codes or vault invites are taken. The code is shown once.</div></div>
      <div class="setting-item-control">
        <input name="signupCodeNote" type="text" placeholder="Note (optional)" aria-label="Note for the code" bind:value={codeNote} />
        <select name="signupCodeDays" aria-label="Valid for" bind:value={codeDays}>
          {#each [1, 7, 14, 30] as d (d)}<option value={d}>{d === 1 ? "1 day" : `${d} days`}</option>{/each}
        </select>
        <button class="mod-cta" disabled={sync.busy} onclick={() => void newCode()}>New sign-up code</button>
      </div>
    </div>
    {#if sync.newSignupCode}
      <div class="sync-signup-code-made">
        <input class="sync-signup-code" type="text" readonly value={sync.newSignupCode.code} aria-label="Sign-up code" onfocus={(e) => e.currentTarget.select()} />
        <button onclick={() => void copyCode()}>Copy</button>
        <p class="sync-note">{copied ? "Copied. " : ""}Shown only now. It creates one account and expires on {date(sync.newSignupCode.expiresAt)}.</p>
        <button onclick={() => sync.dismissSignupCode()}>Done</button>
      </div>
    {/if}
    {#each view.codes as c (c.id)}
      <div class="setting-item sync-admin-code">
        <div class="setting-item-info"><div class="setting-item-name">{c.note || "Sign-up code"}</div>
          <div class="setting-item-description">
            {signupCodeText(c, emailOf)}
          </div></div>
        <div class="setting-item-control"><button disabled={sync.busy} onclick={() => void sync.deleteSignupCode(c.id)}>Delete</button></div>
      </div>
    {/each}

    <div class="setting-item setting-item-heading"><div class="setting-item-name">Accounts</div></div>
    <table class="sync-admin-users">
      <thead>
        <tr><th>Email</th><th>Storage</th><th>Quota</th><th>Last active</th><th>Disabled</th><th>Admin</th><th></th></tr>
      </thead>
      <tbody>
        {#each view.users as u (u.id)}
          <tr class="sync-admin-user">
            <td>{u.email}{u.id === self ? " (you)" : ""}</td>
            <td>{formatBytes(u.ownedBytes)}</td>
            <td>
              <input name="quotaMB" type="number" min="0" step="1" placeholder="Default" value={u.quotaMB ?? ""} aria-label={`Quota of ${u.email} in MB`}
                disabled={sync.busy} onchange={(e) => setQuota(u, e.currentTarget.value)} />
            </td>
            <td>{u.lastSeen === 0 ? "Never" : dateTime(u.lastSeen)}</td>
            <td>
              <input name="disabled" type="checkbox" checked={u.disabled} aria-label={`${u.email} is disabled`}
                disabled={sync.busy || u.id === self} title={u.id === self ? "You cannot disable your own account." : undefined}
                onchange={(e) => void setDisabled(u, e.currentTarget)} />
            </td>
            <td>
              <input name="admin" type="checkbox" checked={u.admin} aria-label={`${u.email} is an admin`} disabled={sync.busy}
                onchange={(e) => void sync.setUser(u.id, { admin: e.currentTarget.checked })} />
            </td>
            <td>
              <button class="mod-warning sync-admin-delete" disabled={sync.busy || u.id === self} title={u.id === self ? "You cannot delete your own account." : undefined}
                onclick={() => (deleting = u)}>Delete account</button>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
    <p class="setting-item-description">A quota left empty follows the default. Disabling an account signs it out and refuses its log-ins; its vaults and files stay, and enabling it lets it in again. Deleting an account removes it and the vaults it owns from this server, after showing what goes.</p>

    <div class="setting-item setting-item-heading"><div class="setting-item-name">Backups</div></div>
    <div class="setting-item sync-admin-backup">
      <div class="setting-item-info">
        {#if sync.backupWarning}<div class="sync-error sync-backup-warning" role="alert">{sync.backupWarning}</div>{/if}
        {#if view.stats.backup}
          {#if view.stats.backup.lastBackup}<div class="setting-item-description sync-last-backup">{lastBackupText(view.stats.backup.lastBackup)}</div>{/if}
          {#if view.stats.backup.lastDrill}
            <div class="setting-item-description sync-last-drill">{lastDrillText(view.stats.backup.lastDrill)}</div>
          {:else if view.stats.backup.lastBackup}
            <div class="setting-item-description sync-last-drill">No restore check has run yet.</div>
          {/if}
        {:else}
          <div class="setting-item-description">This server does not report backups.</div>
        {/if}
        <div class="setting-item-description">Automatic backups copy the server's encrypted data to another machine every night, and check once a month that the latest one restores. The server's guide explains how to set them up.</div>
      </div>
    </div>

    <div class="setting-item setting-item-heading"><div class="setting-item-name">Retention</div></div>
    {#each RETENTION as r (r.field)}
      <form class={`setting-item sync-admin-retention sync-admin-${r.field}`} onsubmit={(e) => submitRetention(e, r.field)}>
        <div class="setting-item-info"><div class="setting-item-name">{r.name(view.settings[r.field].value)}</div>
          <div class="setting-item-description">{r.about}{#if fromEnv(view.settings[r.field])}{" "}{FROM_CONFIGURATION}{/if}</div></div>
        <div class="setting-item-control">
          <input name={r.field} type="number" min="1" step="1" value={view.settings[r.field].value} aria-label={r.label} />
          <button type="submit" disabled={sync.busy}>Save</button>
          {#if !fromEnv(view.settings[r.field])}
            <button type="button" disabled={sync.busy} onclick={() => void setRetention(r.field, null)}>Use the server's configuration</button>
          {/if}
        </div>
      </form>
    {/each}

    <div class="setting-item setting-item-heading"><div class="setting-item-name">Storage</div></div>
    <div class="setting-item sync-admin-stats">
      <div class="setting-item-info">
        <div class="setting-item-description">
          {view.stats.users} {view.stats.users === 1 ? "account" : "accounts"}, {view.stats.vaults} {view.stats.vaults === 1 ? "vault" : "vaults"}, {formatBytes(view.stats.storedBytes)} stored in {view.stats.blobs} {view.stats.blobs === 1 ? "file" : "files"}.
        </div>
        <div class="setting-item-description">
          {#if view.stats.lastHousekeeping}Last clean-up {dateTime(view.stats.lastHousekeeping.at)}: {cleanUpText(view.stats.lastHousekeeping)}.{:else}No clean-up has run yet.{/if}
        </div>
        {#if sync.cleanUpResult}<div class="setting-item-description sync-admin-cleaned">{sync.cleanUpResult}.</div>{/if}
      </div>
      <div class="setting-item-control"><button disabled={sync.busy} onclick={() => void sync.cleanUp()}>Clean up now</button></div>
    </div>
    {/key}
  {/if}
  {#if deleting}<DeleteAccountModal {app} user={deleting} onclose={() => (deleting = null)} />{/if}
</div>
