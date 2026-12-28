<script lang="ts">
  import type { DeviceInfo } from "@tessera-notes/sync";
  import type { TesseraApp } from "../app.svelte";
  import { untrack } from "svelte";
  import { KEYS_UNSAVED } from "../sync/sync-controller.svelte";

  /** Without `device`: the account-level flow, for any lost device.
   * `currentPassword`: the password just set by a reset with the recovery
   * words, so it is not asked for again. */
  let { app, device, currentPassword, onclose }: { app: TesseraApp; device?: DeviceInfo; currentPassword?: string; onclose: () => void } =
    $props();
  const sync = $derived(app.sync);

  let current = $state(untrack(() => currentPassword ?? ""));
  const afterReset = untrack(() => currentPassword !== undefined);
  let next = $state("");
  let repeat = $state("");
  let mismatch = $state(false);
  /** Errors show only from this modal's own attempt. */
  let tried = $state(false);
  let saved = $state(false);
  /** The new recovery words, once the keys were replaced. */
  let words = $state.raw<string[] | null>(null);

  async function submit(e: Event) {
    e.preventDefault();
    mismatch = next !== repeat;
    if (mismatch) return;
    tried = true;
    await sync.lostDevice(current, next);
    if (sync.recoveryWords) {
      words = sync.recoveryWords;
      current = next = repeat = "";
    }
  }

  async function done() {
    await sync.confirmRecoverySaved();
    onclose();
  }
</script>

<div class="modal-container mod-dim">
  <div class="modal-bg" role="presentation"></div>
  <div class="modal lost-device" role="dialog" aria-modal="true" aria-labelledby="lost-device-title">
    <div class="modal-title" id="lost-device-title">{device ? `I lost "${device.name}"` : "I lost a device"}</div>
    <div class="modal-content">
      {#if sync.keysUnsaved}
        <div class="sync-error sync-keys-unsaved" role="alert">{KEYS_UNSAVED}
          <button disabled={sync.busy} onclick={() => void sync.saveNewKeys()}>{sync.busy ? "Working..." : "Try again"}</button></div>
      {:else if tried && sync.error}<div class="sync-error" role="alert">{sync.error}</div>{/if}
      {#if words}
        <p>Your keys and password were replaced, and your other devices were signed out.</p>
        {#if sync.keyChangePending > 0}
          <p class="sync-note">Shared vaults waiting for their owner to accept your new keys: {sync.keyChangePending}. You can read them meanwhile; your changes in them sync once accepted.</p>
        {/if}
        {#if sync.error && !sync.keysUnsaved}
          <p class="sync-note">Some vaults were not moved to your new keys yet. They move on your devices' next syncs, or now:</p>
          <button disabled={sync.busy} onclick={() => void sync.finishKeys()}>{sync.busy ? "Working..." : "Try again"}</button>
        {/if}
        <div class="sync-recovery">
          <div class="setting-item-name">Your new recovery key</div>
          <p>Write these 24 words down and keep them somewhere safe. They replace your old recovery key. If you forget your password, they are the only way to get your notes back. Nobody else, not even the server's owner, can recover them for you.</p>
          <ol class="sync-recovery-words">
            {#each words as w}<li>{w}</li>{/each}
          </ol>
          <label class="sync-recovery-check"><input type="checkbox" name="recoverySaved" bind:checked={saved} /> I saved my recovery key</label>
          <button class="mod-cta sync-continue" disabled={!saved || sync.busy} onclick={() => void done()}>{sync.busy ? "Working..." : "Continue"}</button>
        </div>
      {:else}
        <p>This signs out all your other devices, replaces your keys and password, and moves every vault you are in to new keys. Log in again on your other devices with the new password.</p>
        <form class="sync-form" onsubmit={submit}>
          {#if afterReset}
            <p class="sync-note">Choose a new password once more: replacing your keys needs one that differs from the password you just set.</p>
          {:else}
            <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Current password</div></div>
              <div class="setting-item-control"><input name="currentPassword" type="password" autocomplete="current-password" bind:value={current} required /></div></label>
          {/if}
          <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">New password</div>
            <div class="setting-item-description">At least 8 characters, different from the {afterReset ? "one you just set" : "current one"}.</div></div>
            <div class="setting-item-control"><input name="newPassword" type="password" autocomplete="new-password" bind:value={next} required /></div></label>
          <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Repeat new password</div>
            {#if mismatch}<div class="setting-item-description sync-mismatch">The new passwords do not match.</div>{/if}</div>
            <div class="setting-item-control"><input name="repeatPassword" type="password" autocomplete="new-password" bind:value={repeat} required /></div></label>
          <div class="modal-button-container">
            <button class="mod-warning" type="submit" disabled={sync.busy}>{sync.busy ? "Working..." : "Replace keys and password"}</button>
            <button type="button" disabled={sync.busy} onclick={onclose}>Cancel</button>
          </div>
        </form>
      {/if}
    </div>
  </div>
</div>
