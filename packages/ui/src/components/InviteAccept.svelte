<script lang="ts">
  import type { InviteFlow } from "../sync/invite-flow.svelte";

  let { flow }: { flow: InviteFlow } = $props();

  let mode = $state<"login" | "signup">("login");
  let email = $state("");
  let password = $state("");
  let setupCode = $state("");
  let signupCode = $state("");
  let saved = $state(false);

  async function submit(e: Event) {
    e.preventDefault();
    await flow.signIn(mode, email, password, setupCode, signupCode);
    password = "";
  }

  const ROLE: Record<string, string> = { editor: "an editor", reader: "a reader" };
  const CAN: Record<string, string> = {
    editor: "Editors can read and change its notes.",
    reader: "Readers can read its notes but not change them.",
  };
</script>

{#if flow.open}
  <div class="modal-container mod-dim">
    <div class="modal-bg" role="presentation"></div>
    <div class="modal invite-accept" role="dialog" aria-modal="true" aria-labelledby="invite-accept-title">
      <div class="modal-title" id="invite-accept-title">Join a shared vault</div>
      <div class="modal-content">
        {#if flow.error}<div class="sync-error" role="alert">{flow.error}</div>{/if}
        {#if flow.step === "error" && flow.changed}
          <button class="sync-confirm-keys" disabled={flow.busy} onclick={() => void flow.confirmChangedKeys()}>I checked the new safety code with them</button>
        {/if}

        {#if flow.step === "signin"}
          <p>This invite is for the sync server below. Log in to it, or create an account there, to accept the invite.</p>
          <div class="sync-auth-mode" role="tablist">
            <button class={{ "mod-cta": mode === "login" }} role="tab" aria-selected={mode === "login"} onclick={() => (mode = "login")}>Log in</button>
            <button class={{ "mod-cta": mode === "signup" }} role="tab" aria-selected={mode === "signup"} onclick={() => (mode = "signup")}>Create account</button>
          </div>
          <form class="sync-form" onsubmit={submit}>
            <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Server address</div>
              <div class="setting-item-description">Set by the invite.</div></div>
              <div class="setting-item-control"><input name="server" type="url" value={flow.server} readonly disabled /></div></label>
            <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Email</div></div>
              <div class="setting-item-control"><input name="email" type="email" autocomplete="username" bind:value={email} required /></div></label>
            <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Password</div>
              {#if mode === "signup"}<div class="setting-item-description">This one password protects your encryption keys. Nobody can reset it for you; you get a recovery key instead.</div>{/if}</div>
              <div class="setting-item-control"><input name="password" type="password" autocomplete={mode === "signup" ? "new-password" : "current-password"} bind:value={password} required /></div></label>
            {#if mode === "signup" && flow.signupCodeNeeded}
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
              <button class="mod-cta invite-submit" type="submit" disabled={flow.busy}>{flow.busy ? "Working..." : mode === "signup" ? "Create account" : "Log in"}</button></div></div>
          </form>
        {:else if flow.step === "recovery" && flow.recoveryWords}
          <div class="sync-recovery">
            <div class="setting-item-name">Your recovery key</div>
            <p>Write these 24 words down and keep them somewhere safe. If you forget your password, they are the only way to get your notes back. Nobody else, not even the server's owner, can recover them for you.</p>
            <ol class="sync-recovery-words">
              {#each flow.recoveryWords as w}<li>{w}</li>{/each}
            </ol>
            <label class="sync-recovery-check"><input type="checkbox" name="recoverySaved" bind:checked={saved} /> I saved my recovery key</label>
            <button class="mod-cta" disabled={!saved} onclick={() => void flow.confirmRecoverySaved()}>Continue</button>
          </div>
        {:else if flow.step === "working"}
          <p class="invite-working">{flow.message}</p>
        {:else if flow.step === "confirm" && flow.vault}
          <div class="invite-confirm">
            <p class="setting-item-name">Join "{flow.vault.vaultName}" as {ROLE[flow.vault.role]}?</p>
            <p>{CAN[flow.vault.role]} Nothing changes until you join.</p>
            <p>The owner's safety code: <span class="sync-safety-code">{flow.vault.ownerCode}</span>. Compare it with the owner to be sure the invite is theirs.</p>
            <div class="modal-button-container">
              <button class="mod-cta" disabled={flow.busy} onclick={() => void flow.join()}>Join</button>
              <button onclick={() => flow.close()}>Cancel</button>
            </div>
          </div>
        {:else if flow.step === "choose" && flow.vault}
          <div class="invite-choose">
            <p>You joined "{flow.vault.vaultName}" as {ROLE[flow.vault.role]}.</p>
            <p>Choose a folder on this device for its notes. Files already in that folder are kept and merged, never overwritten. Until the owner's device approves you, you can read the notes but not change them.</p>
            <button class="mod-cta" disabled={flow.busy} onclick={() => void flow.chooseFolder()}>Choose folder</button>
          </div>
        {:else if flow.step === "share-files" && flow.vault}
          <div class="invite-share-files">
            <p class="setting-item-name">{flow.message}</p>
            <p>The folder you chose already holds files. Joining uploads them to the vault, where every member can read them. Choose an empty folder to keep them to yourself.</p>
            <div class="modal-button-container">
              <button class="mod-warning" disabled={flow.busy} onclick={() => void flow.shareFiles()}>Continue</button>
              <button onclick={() => flow.chooseAnother()}>Choose another folder</button>
            </div>
          </div>
        {/if}
      </div>
      {#if flow.step !== "confirm" && flow.step !== "share-files"}
        <div class="modal-button-container">
          <button onclick={() => flow.close()}>{flow.step === "choose" ? "Later" : flow.step === "error" ? "Close" : "Cancel"}</button>
        </div>
      {/if}
      {#if flow.step === "choose"}
        <p class="setting-item-description">Later: connect this vault from Settings, Sync, on any of your devices.</p>
      {/if}
    </div>
  </div>
{/if}
