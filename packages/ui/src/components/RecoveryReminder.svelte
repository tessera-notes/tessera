<script lang="ts">
  // In Sync settings while the server says the recovery words were not
  // confirmed as saved, or new words made here may not have reached it:
  // confirm them by typing them in, or make new ones (which shows them once).
  import type { TesseraApp } from "../app.svelte";
  import { OLD_WORDS_STOP, RECOVERY_REMINDER, UNVERIFIED_WORDS } from "../sync/sync-controller.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);

  /** "type": typing the words in; "password": asking for it before new words. */
  let step = $state<"start" | "type" | "password">("start");
  let typed = $state("");
  let password = $state("");
  /** The server just confirmed the words as saved. */
  let confirmed = $state(false);

  function open(next: "type" | "password") {
    sync.recoveryError = null;
    confirmed = false;
    step = next;
  }

  function cancel() {
    sync.recoveryError = null;
    typed = password = "";
    step = "start";
  }

  async function confirmTyped(e: Event) {
    e.preventDefault();
    const ok = await sync.confirmRecoveryWords(typed);
    // Not kept in the field: they are the account's secret.
    typed = "";
    if (ok) {
      step = "start";
      confirmed = true;
    }
  }

  async function savedNew() {
    confirmed = await sync.confirmNewRecoveryWords();
    // Words the server did not take are gone: the start options show again,
    // under the reason.
    if (!confirmed && !sync.newRecoveryWords) step = "start";
  }

  async function makeNew(e: Event) {
    e.preventDefault();
    const ok = await sync.makeNewRecoveryWords(password);
    password = "";
    if (ok) step = "start";
  }

  const shown = $derived(!!sync.newRecoveryWords || !!sync.unverifiedRecoveryWords || sync.recoveryUnconfirmed || step !== "start" || confirmed);
</script>

{#if shown}
  <div class="sync-recovery-reminder">
    {#if sync.recoveryError}<div class="sync-error" role="alert">{sync.recoveryError}</div>{/if}
    {#if sync.newRecoveryWords}
      <div class="sync-recovery">
        <div class="setting-item-name">Your new recovery words</div>
        <p>Write these 24 words down and keep them somewhere safe. Your old recovery words no longer work. If you forget your password, these are the only way to get your notes back.</p>
        <ol class="sync-recovery-words">
          {#each sync.newRecoveryWords as w}<li>{w}</li>{/each}
        </ol>
        <button class="mod-cta sync-saved-new-words" disabled={sync.busy} onclick={() => void savedNew()}>I saved them</button>
      </div>
    {:else if step === "type"}
      <form class="sync-form sync-confirm-words" onsubmit={confirmTyped}>
        <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Type your 24 recovery words</div>
          <div class="setting-item-description">The server checks that they are your current recovery words. Nothing is changed.</div></div>
          <div class="setting-item-control"><textarea name="confirmWords" rows="4" autocomplete="off" spellcheck="false" bind:value={typed} required></textarea></div></label>
        <div class="setting-item"><div class="setting-item-info"></div><div class="setting-item-control">
          <button type="button" disabled={sync.busy} onclick={cancel}>Cancel</button>
          <button class="mod-cta" type="submit" disabled={sync.busy}>{sync.busy ? "Working..." : "Confirm"}</button></div></div>
      </form>
    {:else if step === "password"}
      <form class="sync-form sync-new-words" onsubmit={makeNew}>
        <p class="sync-error sync-old-words-warning">{OLD_WORDS_STOP}</p>
        <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Password</div>
          <div class="setting-item-description">New recovery words are made for your account and shown once.</div></div>
          <div class="setting-item-control"><input name="newWordsPassword" type="password" autocomplete="current-password" bind:value={password} required /></div></label>
        <div class="setting-item"><div class="setting-item-info"></div><div class="setting-item-control">
          <button type="button" disabled={sync.busy} onclick={cancel}>Cancel</button>
          <button class="mod-warning" type="submit" disabled={sync.busy}>{sync.busy ? "Working..." : "Make new recovery words"}</button></div></div>
      </form>
    {:else if sync.unverifiedRecoveryWords}
      <div class="setting-item sync-unverified">
        <div class="setting-item-info"><div class="setting-item-name">Recovery words not confirmed</div>
          <div class="setting-item-description">{UNVERIFIED_WORDS}</div>
          <ol class="sync-recovery-words sync-unverified-words">
            {#each sync.unverifiedRecoveryWords as w}<li>{w}</li>{/each}
          </ol></div>
        <div class="setting-item-control">
          <button disabled={sync.busy} onclick={() => open("type")}>Type them in</button>
          <button disabled={sync.busy} onclick={() => open("password")}>Make new recovery words</button>
        </div>
      </div>
    {:else if sync.recoveryUnconfirmed}
      <div class="setting-item sync-reminder">
        <div class="setting-item-info"><div class="setting-item-name">Recovery words</div>
          <div class="setting-item-description">{RECOVERY_REMINDER}</div></div>
        <div class="setting-item-control">
          <button class="mod-cta" disabled={sync.busy} onclick={() => open("type")}>I have them saved</button>
          <button disabled={sync.busy} onclick={() => open("password")}>Make new recovery words</button>
        </div>
      </div>
    {:else if confirmed}
      <p class="sync-note sync-words-confirmed">The server has your recovery words as saved.</p>
    {/if}
  </div>
{/if}
