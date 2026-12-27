<script lang="ts">
  import type { AdminSetting, AdminUser, SignupMode } from "@tessera-notes/sync";
  import { onDestroy } from "svelte";
  import type { TesseraApp } from "../app.svelte";
  import { cleanUpText, disableConfirmText, formatBytes, FROM_CONFIGURATION, SIGNUP_MODES } from "../sync/admin-text";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);
  const view = $derived(sync.admin);
  const self = $derived(sync.account?.userId ?? null);

  let codeNote = $state("");
  let codeDays = $state(7);
  let copied = $state(false);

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
            {#if c.usedBy}Used by {emailOf(c.usedBy)}{:else if c.expiresAt <= Date.now()}Expired {date(c.expiresAt)}{:else}Not used yet, expires {date(c.expiresAt)}{/if}
          </div></div>
        <div class="setting-item-control"><button disabled={sync.busy} onclick={() => void sync.deleteSignupCode(c.id)}>Delete</button></div>
      </div>
    {/each}

    <div class="setting-item setting-item-heading"><div class="setting-item-name">Accounts</div></div>
    <table class="sync-admin-users">
      <thead>
        <tr><th>Email</th><th>Storage</th><th>Quota</th><th>Last active</th><th>Disabled</th><th>Admin</th></tr>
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
          </tr>
        {/each}
      </tbody>
    </table>
    <p class="setting-item-description">A quota left empty follows the default. Disabling an account signs it out and refuses its log-ins; its vaults and files stay, and enabling it lets it in again.</p>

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
</div>
