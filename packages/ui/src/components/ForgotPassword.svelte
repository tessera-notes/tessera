<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { resetNotes, type ResetResult } from "../sync/sync-controller.svelte";
  import LostDeviceModal from "./LostDeviceModal.svelte";

  /** "Forgot password?" from the log-in form: a new password with the
   * recovery words, then the question whether a device was lost too. */
  let { app, server = $bindable(), onclose }: { app: TesseraApp; server: string; onclose: () => void } = $props();
  const sync = $derived(app.sync);

  let email = $state("");
  let words = $state("");
  let next = $state("");
  let repeat = $state("");
  let mismatch = $state(false);
  /** Errors show only from this form's own attempt. */
  let tried = $state(false);
  let result = $state.raw<ResetResult | null>(null);
  /** The password just set, kept only until the question is answered. */
  let password = $state("");
  let lost = $state(false);

  async function submit(e: Event) {
    e.preventDefault();
    mismatch = next !== repeat;
    if (mismatch) return;
    tried = true;
    const r = await sync.recover(server, email, words, next);
    if (!r) return;
    password = next;
    words = next = repeat = "";
    result = r;
  }

  function finish() {
    password = "";
    lost = false;
    onclose();
  }
</script>

<div class="sync-forgot">
  {#if result}
    <div class="sync-forgot-done">
      {#each resetNotes(result) as note (note)}<p class="sync-reset-note">{note}</p>{:else}<p>Your password is reset.</p>{/each}
      <p>Your other devices were signed out: log in on them with the new password.</p>
      <div class="setting-item-name">Did you also lose a device?</div>
      <p class="setting-item-description">If a device was lost or stolen, replace your keys too, so that it can no longer read what is written from now on or make changes as you. If your devices are safe, the reset is all you need.</p>
      <div class="sync-forgot-answer">
        <button class="mod-warning" onclick={() => (lost = true)}>Yes</button>
        <button onclick={finish}>No</button>
      </div>
    </div>
    {#if lost}<LostDeviceModal {app} currentPassword={password} onclose={finish} />{/if}
  {:else}
    <div class="setting-item setting-item-heading"><div class="setting-item-name">Reset your password</div></div>
    <p class="setting-item-description">Use the 24 recovery words you saved when you created the account. Your notes and keys stay as they are, and your other devices are signed out.</p>
    {#if tried && sync.error}<div class="sync-error" role="alert">{sync.error}</div>{/if}
    <form class="sync-form" onsubmit={submit}>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Server address</div></div>
        <div class="setting-item-control"><input name="server" type="url" placeholder="https://" bind:value={server} required /></div></label>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Email</div></div>
        <div class="setting-item-control"><input name="email" type="email" autocomplete="username" bind:value={email} required /></div></label>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Recovery words</div>
        <div class="setting-item-description">All 24, in order. Pasting them all at once works.</div></div>
        <div class="setting-item-control"><textarea name="recoveryWords" rows="4" autocomplete="off" spellcheck="false" bind:value={words} required></textarea></div></label>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">New password</div>
        <div class="setting-item-description">At least 8 characters.</div></div>
        <div class="setting-item-control"><input name="newPassword" type="password" autocomplete="new-password" bind:value={next} required /></div></label>
      <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Repeat new password</div>
        {#if mismatch}<div class="setting-item-description sync-mismatch">The new passwords do not match.</div>{/if}</div>
        <div class="setting-item-control"><input name="repeatPassword" type="password" autocomplete="new-password" bind:value={repeat} required /></div></label>
      <div class="setting-item"><div class="setting-item-info"></div><div class="setting-item-control">
        <button type="button" disabled={sync.busy} onclick={onclose}>Cancel</button>
        <button class="mod-cta" type="submit" disabled={sync.busy}>{sync.busy ? "Working..." : "Reset password"}</button></div></div>
    </form>
  {/if}
</div>
