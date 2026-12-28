<script lang="ts">
  import type { DeviceInfo } from "@tessera-notes/sync";
  import { untrack } from "svelte";
  import type { TesseraApp } from "../app.svelte";
  import { KEYS_UNSAVED, RECONNECT_WARNING, RESTORE_HINT, VAULT_GONE, type RemoteVault } from "../sync/sync-controller.svelte";
  import { SERVER_RESTORED_MESSAGE } from "@tessera-notes/sync";
  import ForgotPassword from "./ForgotPassword.svelte";
  import LostDeviceModal from "./LostDeviceModal.svelte";
  import RecoveryReminder from "./RecoveryReminder.svelte";
  import SyncAdmin from "./SyncAdmin.svelte";
  import SyncChoices from "./SyncChoices.svelte";
  import SyncMembers from "./SyncMembers.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);

  let mode = $state<"login" | "signup">("login");
  /** "Forgot password?" is open: it stays until closed, also once the
   * reset signed in, for its question about a lost device. */
  let forgot = $state(false);
  let server = $state(untrack(() => app.sync.serverUrl));
  let email = $state("");
  let password = $state("");
  let setupCode = $state("");
  let signupCode = $state("");
  let saved = $state(false);
  let vaultName = $state(untrack(() => app.name));
  let remote = $state.raw<RemoteVault[] | null>(null);
  let devices = $state.raw<DeviceInfo[] | null>(null);
  /** The device the "I lost this device" flow is open for, or "any" for
   * the account-level "I lost a device" (a device signed out already is
   * no longer listed). */
  let lost = $state.raw<DeviceInfo | "any" | null>(null);
  let inviteLink = $state("");
  let protectPassword = $state("");

  async function protect(e: Event) {
    e.preventDefault();
    await sync.protectAccount(protectPassword);
    protectPassword = "";
  }

  async function closeLost() {
    lost = null;
    await loadDevices();
  }

  function join(e: Event) {
    e.preventDefault();
    const link = inviteLink.trim();
    // Not kept in the field: it holds the invite's secret.
    inviteLink = "";
    if (link) app.onInvite?.(link);
  }

  async function submit(e: Event) {
    e.preventDefault();
    if (mode === "signup") await sync.signUp(server, email, password, setupCode, signupCode);
    else await sync.logIn(server, email, password);
    password = "";
  }

  const signedIn = $derived(sync.account !== null && sync.accountState === "active");
  $effect(() => {
    if (signedIn && !sync.connection && !sync.recoveryWords && remote === null) void sync.remoteVaults().then((r) => (remote = r));
  });

  async function reconnect() {
    if (await app.confirm("Reconnect this vault", RECONNECT_WARNING, "Reconnect")) await sync.reconnect();
  }

  async function loadDevices() {
    devices = await sync.devices();
  }

  const statusText: Record<string, string> = {
    idle: "Up to date",
    syncing: "Syncing",
    offline: "Offline: changes will sync when the server is reachable",
    error: "Some files could not sync",
    "signed-out": "Signed out",
    removed: "You were removed from this vault; your files here stay as they are",
    restored: "Stopped: this server was restored from a backup",
    gone: VAULT_GONE,
    off: "Not syncing",
    "log-in": "Log in to sync",
  };
</script>

<div class="sync-settings">
  <div class="setting-item setting-item-heading"><div class="setting-item-name">Sync</div></div>
  <p class="setting-item-description">
    Notes are encrypted on this device before they leave it. The server cannot read your notes, file names or folder names.
  </p>

  {#if sync.keysUnsaved}
    <div class="sync-error sync-keys-unsaved" role="alert">{KEYS_UNSAVED}
      <button disabled={sync.busy} onclick={() => void sync.saveNewKeys()}>Try again</button></div>
  {:else if sync.error && !forgot}<div class="sync-error" role="alert">{sync.error}</div>{/if}
  {#if sync.restoreHint && !signedIn && !forgot}<p class="sync-note sync-restore-hint">{RESTORE_HINT}</p>{/if}

  <form class="setting-item sync-join" onsubmit={join}>
    <div class="setting-item-info"><div class="setting-item-name">Join a shared vault</div>
      <div class="setting-item-description">Paste the invite link someone sent you. You choose a folder for the vault next.</div></div>
    <div class="setting-item-control">
      <input name="inviteLink" type="text" autocomplete="off" spellcheck="false" placeholder="tessera://invite?..." bind:value={inviteLink} aria-label="Invite link" />
      <button type="submit" disabled={!inviteLink.trim()}>Join</button>
    </div>
  </form>

  {#if forgot}
    <ForgotPassword {app} bind:server onclose={() => (forgot = false)} />
  {:else if !signedIn}
    {#if sync.account && sync.accountState === "signed-out"}
      <p class="sync-note">This device was signed out (the password may have changed on another device). Log in again to keep syncing. Your files here are untouched.</p>
    {:else if sync.connection}
      <p class="sync-note sync-log-in-note">Log in to keep syncing this folder with "{sync.connection.vaultName}".{#if !app.platform.secrets} This device has no system keystore to keep you signed in, so the password is asked for each time the app starts.{/if}</p>
    {/if}
    <div class="sync-auth-mode" role="tablist">
      <button class={{ "mod-cta": mode === "login" }} role="tab" aria-selected={mode === "login"} onclick={() => (mode = "login")}>Log in</button>
      <button class={{ "mod-cta": mode === "signup" }} role="tab" aria-selected={mode === "signup"} onclick={() => (mode = "signup")}>Create account</button>
    </div>
    <form class="sync-form" onsubmit={submit}>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Server address</div>
        <div class="setting-item-description">Your own server, for example https://sync.example.com</div></div>
        <div class="setting-item-control"><input name="server" type="url" placeholder="https://" bind:value={server} required /></div></label>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Email</div></div>
        <div class="setting-item-control"><input name="email" type="email" autocomplete="username" bind:value={email} required /></div></label>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Password</div>
        {#if mode === "signup"}<div class="setting-item-description">This one password protects your encryption keys. Nobody can reset it for you; you get a recovery key instead.</div>{/if}</div>
        <div class="setting-item-control"><input name="password" type="password" autocomplete={mode === "signup" ? "new-password" : "current-password"} bind:value={password} required /></div></label>
      {#if mode === "signup" && sync.signupCodeNeeded}
        <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Sign-up code</div>
          <div class="setting-item-description">From the server's admin. Each code creates one account.</div></div>
          <div class="setting-item-control"><input name="signupCode" type="text" autocomplete="off" spellcheck="false" bind:value={signupCode} /></div></label>
      {/if}
      {#if mode === "signup"}
        <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Setup code</div>
          <div class="setting-item-description">Only for the first account on a new server: the code printed in the server's log.</div></div>
          <div class="setting-item-control"><input name="setupCode" type="text" autocomplete="off" bind:value={setupCode} /></div></label>
      {/if}
      <div class="setting-item"><div class="setting-item-info"></div><div class="setting-item-control">
        {#if mode === "login"}<button type="button" class="sync-forgot-link" onclick={() => (forgot = true)}>Forgot password?</button>{/if}
        <button class="mod-cta sync-submit" type="submit" disabled={sync.busy}>{sync.busy ? "Working..." : mode === "signup" ? "Create account" : "Log in"}</button></div></div>
    </form>
  {:else if sync.recoveryWords && !lost}
    <div class="sync-recovery">
      <div class="setting-item-name">Your recovery key</div>
      <p>Write these 24 words down and keep them somewhere safe. If you forget your password, they are the only way to get your notes back. Nobody else, not even the server's owner, can recover them for you.</p>
      <ol class="sync-recovery-words">
        {#each sync.recoveryWords as w}<li>{w}</li>{/each}
      </ol>
      <label class="sync-recovery-check"><input type="checkbox" name="recoverySaved" bind:checked={saved} /> I saved my recovery key</label>
      <button class="mod-cta sync-continue" disabled={!saved || sync.busy} onclick={() => void sync.confirmRecoverySaved()}>{sync.busy ? "Working..." : "Continue"}</button>
    </div>
  {:else}
    <div class="setting-item">
      <div class="setting-item-info"><div class="setting-item-name">Signed in as {sync.account?.email}</div>
        <div class="setting-item-description">{sync.serverUrl}</div></div>
      <div class="setting-item-control"><button onclick={() => void sync.logOut()}>Log out</button></div>
    </div>

    <RecoveryReminder {app} />

    {#if sync.nextKeyMissing}
      <form class="setting-item sync-protect" onsubmit={protect}>
        <div class="setting-item-info"><div class="setting-item-name">Protect your account against a lost device</div>
          <div class="setting-item-description">Enter your password once. This prepares the key that lets you cut off a lost or stolen device later.</div></div>
        <div class="setting-item-control">
          <input name="protectPassword" type="password" autocomplete="current-password" bind:value={protectPassword} aria-label="Password" required />
          <button class="mod-cta" type="submit" disabled={sync.busy}>Protect</button>
        </div>
      </form>
    {/if}

    {#if sync.connection}
      <div class="sync-connected">
        <div class="setting-item">
          <div class="setting-item-info"><div class="setting-item-name">This folder syncs with "{sync.connection.vaultName}"</div>
            <div class="setting-item-description">{statusText[sync.uiState]}{#if sync.status.pending > 0}: {sync.status.pending} waiting{/if}</div>
            {#if sync.uiState !== "removed" && sync.access === "pending"}<div class="setting-item-description sync-pending-note">Waiting for the owner to approve</div>{/if}</div>
          <div class="setting-item-control">
            <button onclick={() => void sync.syncNow()}>Sync now</button>
            <button onclick={() => void sync.disconnect()}>Stop syncing</button>
          </div>
        </div>
        {#if sync.uiState === "restored"}
          <div class="setting-item sync-restored">
            <div class="setting-item-info"><div class="setting-item-description">{SERVER_RESTORED_MESSAGE}</div></div>
            <div class="setting-item-control"><button class="mod-cta" disabled={sync.busy} onclick={() => void reconnect()}>Reconnect</button></div>
          </div>
        {:else if sync.uiState === "gone"}
          <div class="setting-item sync-vault-gone">
            <div class="setting-item-info"><div class="setting-item-name">{VAULT_GONE}</div>
              <div class="setting-item-description">The backup the server was restored from is older than this vault. Upload it as a new vault to sync it again: every file in this folder is uploaded, and none is changed. Other members must be invited again.</div></div>
            <div class="setting-item-control"><button class="mod-cta" disabled={sync.busy} onclick={() => void sync.uploadAsNew()}>Upload it as a new vault</button></div>
          </div>
        {/if}
        {#if sync.uiState !== "removed" && sync.uiState !== "gone"}
          <SyncChoices {app} />
          <SyncMembers {app} />
        {/if}
      </div>
    {:else}
      <div class="sync-connect">
        <div class="setting-item">
          <div class="setting-item-info"><div class="setting-item-name">Create remote vault from this folder</div>
            <div class="setting-item-description">Uploads every note and attachment here, encrypted.</div></div>
          <div class="setting-item-control">
            <input name="vaultName" type="text" bind:value={vaultName} aria-label="Remote vault name" />
            <button class="mod-cta" disabled={sync.busy} onclick={() => void sync.connectNew(vaultName)}>Create remote vault</button>
          </div>
        </div>
        <div class="setting-item setting-item-heading"><div class="setting-item-name">Or connect to an existing remote vault</div></div>
        {#if remote === null}
          <p class="setting-item-description">Loading your remote vaults...</p>
        {:else if remote.length === 0}
          <p class="setting-item-description">No remote vaults yet.</p>
        {:else}
          {#each remote as v (v.id)}
            <div class="setting-item sync-remote-vault">
              <div class="setting-item-info"><div class="setting-item-name">{v.name}</div>
                <div class="setting-item-description">Files already in this folder are kept and merged, never overwritten.</div></div>
              <div class="setting-item-control"><button disabled={sync.busy} onclick={() => void sync.connectExisting(v)}>Connect</button></div>
            </div>
          {/each}
        {/if}
      </div>
    {/if}

    <div class="setting-item setting-item-heading"><div class="setting-item-name">Devices</div></div>
    <div class="setting-item sync-lost-any">
      <div class="setting-item-info"><div class="setting-item-name">Lost or stolen device</div>
        <div class="setting-item-description">Replaces your keys and password, so the device can no longer read what is written from now on or make changes as you, even if it was signed out already.</div></div>
      <div class="setting-item-control"><button class="mod-warning" onclick={() => (lost = "any")}>I lost a device</button></div>
    </div>
    {#if devices === null}
      <button onclick={loadDevices}>Show devices</button>
    {:else}
      {#each devices as d (d.id)}
        <div class="setting-item sync-device">
          <div class="setting-item-info"><div class="setting-item-name">{d.name}{d.current ? " (this device)" : ""}</div>
            <div class="setting-item-description">{d.platform}, last seen {new Date(d.lastSeen).toLocaleString()}</div></div>
          {#if !d.current}<div class="setting-item-control">
            <button onclick={async () => { await sync.signOutDevice(d.id); await loadDevices(); }}>Sign out</button>
            <button class="mod-warning" onclick={() => (lost = d)}>I lost this device</button>
          </div>{/if}
        </div>
      {/each}
      <p class="setting-item-description">Signing a device out ends its session only. If a device was lost or stolen, choose "I lost this device": it also replaces your keys, so the device can no longer read what is written from now on or make changes as you.</p>
    {/if}
    {#if lost}<LostDeviceModal {app} device={lost === "any" ? undefined : lost} onclose={() => void closeLost()} />{/if}

    {#if sync.isAdmin}<SyncAdmin {app} />{/if}
  {/if}
</div>
