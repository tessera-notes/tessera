<script lang="ts">
  import type { RemoteVaultFlow } from "../sync/remote-vault-flow.svelte";

  let { flow }: { flow: RemoteVaultFlow } = $props();

  let address = $state("");
  let mode = $state<"login" | "signup">("login");
  let email = $state("");
  let password = $state("");
  let setupCode = $state("");
  let signupCode = $state("");
  let saved = $state(false);

  // The saved server, once the flow found it.
  $effect(() => {
    if (flow.step === "server" && flow.server && !address) address = flow.server;
  });

  async function submitServer(e: Event) {
    e.preventDefault();
    await flow.setServer(address);
  }

  async function submit(e: Event) {
    e.preventDefault();
    await flow.signIn(mode, email, password, setupCode, signupCode);
    password = "";
  }

  const ROLE: Record<string, string> = { owner: "Owner", editor: "Editor", reader: "Reader", pending: "Waiting for approval" };
</script>

{#if flow.open}
  <div class="modal-container mod-dim">
    <div class="modal-bg" role="presentation"></div>
    <div class="modal remote-vault-setup" role="dialog" aria-modal="true" aria-labelledby="remote-vault-title">
      <div class="modal-title" id="remote-vault-title">Open vault from Tessera Sync</div>
      <div class="modal-content">
        {#if flow.error}<div class="sync-error" role="alert">{flow.error}</div>{/if}

        {#if flow.step === "server"}
          <form class="sync-form" onsubmit={submitServer}>
            <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Server address</div>
              <div class="setting-item-description">The address of your Tessera sync server, such as https://sync.example.com.</div></div>
              <div class="setting-item-control"><input name="server" type="text" inputmode="url" autocomplete="url" spellcheck="false" bind:value={address} required /></div></label>
            <div class="setting-item"><div class="setting-item-info"></div><div class="setting-item-control">
              <button class="mod-cta" type="submit" disabled={flow.busy}>Continue</button></div></div>
          </form>
        {:else if flow.step === "signin"}
          <div class="sync-auth-mode" role="tablist">
            <button class={{ "mod-cta": mode === "login" }} role="tab" aria-selected={mode === "login"} onclick={() => (mode = "login")}>Log in</button>
            <button class={{ "mod-cta": mode === "signup" }} role="tab" aria-selected={mode === "signup"} onclick={() => (mode = "signup")}>Create account</button>
          </div>
          <form class="sync-form" onsubmit={submit}>
            <div class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Server address</div>
              <div class="setting-item-description">{flow.server}</div></div>
              <div class="setting-item-control"><button type="button" onclick={() => flow.changeServer()}>Change</button></div></div>
            <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Email</div></div>
              <div class="setting-item-control"><input name="email" type="email" autocomplete="username" bind:value={email} required /></div></label>
            <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Password</div>
              {#if mode === "signup"}<div class="setting-item-description">This one password protects your encryption keys. Nobody can reset it for you; you get a recovery key instead.</div>{/if}</div>
              <div class="setting-item-control"><input name="password" type="password" autocomplete={mode === "signup" ? "new-password" : "current-password"} bind:value={password} required /></div></label>
            {#if mode === "signup"}
              <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Sign-up code</div>
                <div class="setting-item-description">From the server's admin, if the server asks for one. Each code creates one account.</div></div>
                <div class="setting-item-control"><input name="signupCode" type="text" autocomplete="off" spellcheck="false" bind:value={signupCode} /></div></label>
              <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Setup code</div>
                <div class="setting-item-description">Only for the first account on a new server: the code printed in the server's log.</div></div>
                <div class="setting-item-control"><input name="setupCode" type="text" autocomplete="off" bind:value={setupCode} /></div></label>
            {/if}
            <div class="setting-item"><div class="setting-item-info"></div><div class="setting-item-control">
              <button class="mod-cta" type="submit" disabled={flow.busy}>{flow.busy ? "Working..." : mode === "signup" ? "Create account" : "Log in"}</button></div></div>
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
        {:else if flow.step === "vaults"}
          {#if flow.vaults.length === 0}
            <p>This account has no vaults yet. Open or create a vault on this device, then connect it from Settings, Sync.</p>
          {:else}
            <p>Choose the vault to open on this device.</p>
            <div class="remote-vault-list">
              {#each flow.vaults as v (v.id)}
                <div class="setting-item remote-vault-item" class:is-disabled={!v.verified}>
                  <div class="setting-item-info">
                    <div class="setting-item-name">{v.name}</div>
                    <div class="setting-item-description">{v.verified ? (ROLE[v.role] ?? v.role) : "Could not be verified on this device"}</div>
                  </div>
                  <div class="setting-item-control"><button disabled={!v.verified} onclick={() => flow.pick(v)}>Open</button></div>
                </div>
              {/each}
            </div>
          {/if}
        {:else if flow.step === "choose" && flow.vault}
          <div class="invite-choose">
            <p>Choose a folder on this device for the notes of "{flow.vault.name}". A new, empty folder is suggested; files already in a folder you choose are kept and merged, never overwritten.</p>
            <div class="modal-button-container">
              <button class="mod-cta" disabled={flow.busy} onclick={() => void flow.chooseFolder()}>Choose folder</button>
              <button onclick={() => flow.backToVaults()}>Back</button>
            </div>
          </div>
        {:else if flow.step === "share-files" && flow.vault}
          <div class="invite-share-files">
            <p class="setting-item-name">{flow.message}</p>
            <p>The folder you chose already holds files. Opening it uploads them to the vault, where every member can read them. Choose an empty folder to keep them to yourself.</p>
            <div class="modal-button-container">
              <button class="mod-warning" disabled={flow.busy} onclick={() => void flow.shareFiles()}>Continue</button>
              <button onclick={() => flow.chooseAnother()}>Choose another folder</button>
            </div>
          </div>
        {/if}
      </div>
      <!-- Opening the folder cannot be undone once started. -->
      {#if flow.step !== "share-files" && !(flow.step === "working" && flow.vault)}
        <div class="modal-button-container">
          <button onclick={() => flow.close()}>{flow.step === "error" ? "Close" : "Cancel"}</button>
        </div>
      {/if}
    </div>
  </div>
{/if}
