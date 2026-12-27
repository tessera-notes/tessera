<script lang="ts">
  // An admin deletes an account: what goes is listed from the server, and
  // the account's email must be typed to confirm.
  import type { AdminUser } from "@tessera-notes/sync";
  import type { TesseraApp } from "../app.svelte";
  import type { DeleteView } from "../sync/sync-controller.svelte";
  import { DELETE_ACCOUNT_NOTE, deleteAccountTitle } from "../sync/admin-text";

  let { app, user, onclose }: { app: TesseraApp; user: AdminUser; onclose: () => void } = $props();
  const sync = $derived(app.sync);

  let preview = $state.raw<DeleteView | null>(null);
  let loading = $state(true);
  let typed = $state("");

  $effect(() => {
    const id = user.id;
    loading = true;
    void sync.deletePreview(id).then((p) => {
      if (user.id !== id) return;
      preview = p;
      loading = false;
    });
  });

  const matches = $derived(typed.trim().toLowerCase() === user.email.toLowerCase());

  async function submit(e: Event) {
    e.preventDefault();
    if (!matches) return;
    if (await sync.deleteAccount(user.id, typed)) onclose();
  }

  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
</script>

<div class="modal-container mod-dim">
  <div class="modal-bg" role="presentation" onclick={onclose}></div>
  <div class="modal delete-account" role="dialog" aria-modal="true" aria-labelledby="delete-account-title">
    <div class="modal-title" id="delete-account-title">{deleteAccountTitle(user.email)}</div>
    <div class="modal-content">
      {#if sync.adminError}<div class="sync-error" role="alert">{sync.adminError}</div>{/if}
      {#if loading}
        <p class="sync-note">Reading what would be deleted...</p>
      {:else if preview}
        <p>This deletes the account from this server, with:</p>
        <ul class="delete-account-list">
          <li class="delete-account-vaults">
            {plural(preview.ownedVaults.length, "vault they own", "vaults they own")}, with every note in {preview.ownedVaults.length === 1 ? "it" : "them"} on the server{preview.ownedVaults.length ? ":" : ""}
            {#if preview.ownedVaults.length}
              <ul>
                {#each preview.ownedVaults as v (v.id)}
                  <li>{v.name ?? "A vault you are not a member of, so its name cannot be shown"}{v.members ? ` (${plural(v.members, "other member", "other members")} lose it too)` : ""}</li>
                {/each}
              </ul>
            {/if}
          </li>
          <li class="delete-account-devices">{plural(preview.devices, "device", "devices")}, signed out</li>
          <li class="delete-account-memberships">{plural(preview.memberships, "place in another person's vault", "places in other people's vaults")}; those vaults stay</li>
        </ul>
      {/if}
      <p>{DELETE_ACCOUNT_NOTE}</p>
      <form class="sync-form" onsubmit={submit}>
        <label class="setting-item"><div class="setting-item-info"><div class="setting-item-name">Type their email to confirm</div></div>
          <div class="setting-item-control"><input name="confirmEmail" type="text" autocomplete="off" spellcheck="false" bind:value={typed} /></div></label>
        <div class="modal-button-container">
          <button class="mod-warning" type="submit" disabled={sync.busy || loading || !preview || !matches}>{sync.busy ? "Working..." : "Delete account"}</button>
          <button type="button" disabled={sync.busy} onclick={onclose}>Cancel</button>
        </div>
      </form>
    </div>
  </div>
</div>
