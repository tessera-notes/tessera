<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { DELETED_MEMBER, type InviteRow, type MemberRow, type MembersView } from "../sync/sync-controller.svelte";

  let { app }: { app: TesseraApp } = $props();
  const sync = $derived(app.sync);

  let view = $state.raw<MembersView | null>(null);
  let inviteRole = $state<"editor" | "reader">("editor");
  /** The newest invite link: shown here once, until dismissed. */
  let link = $state<string | null>(null);
  let copied = $state(false);

  /** Bumped by every refresh: only the newest one's answer is shown, so a
   * slower earlier one never brings back what it saw. */
  let refreshes = 0;
  async function refresh() {
    const n = ++refreshes;
    const next = await sync.members();
    if (n === refreshes) view = next;
  }
  // Load again whenever a sync verified new keys.
  $effect(() => {
    void sync.vaultKeys;
    void refresh();
  });

  async function copyLink() {
    link = null;
    const made = await sync.createInviteLink(inviteRole);
    if (made) {
      link = made;
      copied = await navigator.clipboard.writeText(made).then(
        () => true,
        () => false,
      );
    }
    await refresh();
  }

  const who = (m: MemberRow) => m.email ?? "this member";

  async function remove(m: MemberRow) {
    const ok = await app.confirm(
      "Remove member",
      `Remove ${who(m)} from this vault? The vault gets a new key that only the remaining members receive, so they cannot read anything written from now on. The copies already on their devices stay there.`,
      "Remove",
    );
    if (!ok) return;
    await sync.removeMember(m.userId);
    await refresh();
  }

  async function makeOwner(m: MemberRow) {
    const ok = await app.confirm(
      "Make owner",
      `Hand this vault to ${who(m)}? They become its owner and you become an editor. Only they can then invite people, remove them or change roles. Nobody can save changes until their device has synced once.`,
      "Make owner",
    );
    if (!ok) return;
    await sync.makeOwner(m.userId);
    await refresh();
  }

  async function setRole(m: MemberRow, role: string) {
    if (role !== "editor" && role !== "reader") return;
    await sync.setRole(m.userId, role);
    await refresh();
  }

  async function revoke(i: InviteRow) {
    await sync.revokeInvite(i.id);
    await refresh();
  }

  const ROLE: Record<string, string> = { owner: "Owner", editor: "Editor", reader: "Reader", pending: "Waiting to be added" };
  const date = (t: number) => new Date(t).toLocaleDateString();
</script>

<div class="sync-members">
  <div class="setting-item setting-item-heading"><div class="setting-item-name">Members</div></div>
  {#if view === null}
    <p class="setting-item-description">The members show once this vault has synced.</p>
  {:else}
    <p class="setting-item-description">Email as reported by the server. Compare safety codes to be sure.</p>
    {#each view.members as m (m.userId)}
      <div class="setting-item sync-member" data-role={m.role}>
        <div class="setting-item-info">
          <div class="setting-item-name">{who(m)}{m.self ? " (you)" : ""}</div>
          <div class="setting-item-description">
            {ROLE[m.role]}{#if m.safetyCode}, safety code <span class="sync-safety-code">{m.safetyCode}</span>{:else}: the owner's device adds them on its next sync{/if}
          </div>
          {#if m.deleted}
            <div class="setting-item-description sync-member-deleted">{DELETED_MEMBER}{view.isOwner && !m.self ? ". Remove them from this vault." : "."}</div>
          {/if}
          {#if sync.keyNotices.some((n) => n.userId === m.userId)}
            <div class="setting-item-description sync-member-key-changed">Changed keys after losing a device. Compare the new safety code with them{view.isOwner && !m.self ? ", and remove them if the change was not theirs" : ""}.</div>
          {/if}
        </div>
        {#if view.isOwner && !m.self && m.role !== "owner" && m.role !== "pending"}
          <div class="setting-item-control">
            <select name="memberRole" aria-label="Role" value={m.role} disabled={sync.busy} onchange={(e) => void setRole(m, e.currentTarget.value)}>
              <option value="editor">Editor</option>
              <option value="reader">Reader</option>
            </select>
            {#if m.role === "editor"}<button disabled={sync.busy} onclick={() => void makeOwner(m)}>Make owner</button>{/if}
            <button class="mod-warning" disabled={sync.busy} onclick={() => void remove(m)}>Remove</button>
          </div>
        {/if}
      </div>
    {/each}

    {#if view.isOwner}
      <div class="setting-item sync-invite">
        <div class="setting-item-info"><div class="setting-item-name">Invite someone</div>
          <div class="setting-item-description">Makes a link for one person. Send it to them privately.</div></div>
        <div class="setting-item-control">
          <select name="inviteRole" aria-label="Role for the invite" bind:value={inviteRole}>
            <option value="editor">Editor</option>
            <option value="reader">Reader</option>
          </select>
          <button class="mod-cta" disabled={sync.busy} onclick={() => void copyLink()}>Copy invite link</button>
        </div>
      </div>
      {#if link}
        <div class="sync-invite-made">
          <input class="sync-invite-link" type="text" readonly value={link} aria-label="Invite link" onfocus={(e) => e.currentTarget.select()} />
          <p class="sync-note">{copied ? "Copied. " : ""}Anyone with this link can join until it is used or expires in 7 days.</p>
          <button onclick={() => (link = null)}>Done</button>
        </div>
      {/if}

      {#if view.invites.length}
        <div class="setting-item setting-item-heading"><div class="setting-item-name">Open invites</div></div>
        {#each view.invites as i (i.id)}
          <div class={["setting-item sync-open-invite", { "is-revoking": i.revoking }]}>
            <div class="setting-item-info">
              <div class="setting-item-name">Invite for {i.role === "editor" ? "an editor" : "a reader"}</div>
              <div class="setting-item-description">
                {#if i.revoking}Being revoked: not finished yet, it will be retried.
                {:else if i.accepted}Accepted: your device adds them on its next sync.
                {:else}Expires {date(i.expiresAt)}.{/if}
              </div>
            </div>
            <div class="setting-item-control"><button disabled={sync.busy} onclick={() => void revoke(i)}>Revoke</button></div>
          </div>
        {/each}
      {/if}
    {/if}
  {/if}
</div>
