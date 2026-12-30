<script lang="ts">
  import { startUpdateChecks } from "../update-checker.svelte";
  import { nativeUi } from "../native-ui.svelte";
  import { onMount, untrack } from "svelte";
  import { TesseraApp } from "../app.svelte";
  import type { Platform } from "../platform";
  import { askWhereToSave } from "../share";
  import { InviteFlow } from "../sync/invite-flow.svelte";
  import { RemoteVaultFlow } from "../sync/remote-vault-flow.svelte";
  import { writeWelcomeNote } from "../vault-create";
  import InviteAccept from "./InviteAccept.svelte";
  import RemoteVaultSetup from "./RemoteVaultSetup.svelte";
  import StartPage from "./StartPage.svelte";
  import WindowControls from "./WindowControls.svelte";
  import { phoneLayout, keyboardOpen } from "../screen.svelte";
  import WorkspaceView from "./WorkspaceView.svelte";

  let { platform }: { platform: Platform } = $props();
  let app = $state.raw<TesseraApp | null>(null);
  let loading = $state<string | null>(null);
  let error = $state<string | null>(null);

  const systemDark = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
  let systemIsDark = $state(systemDark?.matches ?? true);
  systemDark?.addEventListener("change", (e) => (systemIsDark = e.matches));

  async function open(path: string, opts: { created?: boolean } = {}): Promise<TesseraApp | null> {
    loading = path;
    error = null;
    try {
      // A new vault gets its welcome note before it opens, so the index sees it.
      if (opts.created) await writeWelcomeNote(platform.createAdapter(path));
      const next = await TesseraApp.open(platform, path);
      next.onInvite = (link) => void invites.start(link);
      app?.close();
      app = next;
      const recent = (await platform.loadRecentVaults()).filter((r) => r.path !== path);
      recent.unshift({ path, name: next.name, lastOpened: Date.now() });
      await platform.saveRecentVaults(recent.slice(0, 20));
      const welcome = opts.created ? next.vault.getFileByPath("Welcome.md") : null;
      if (welcome) await next.workspace.openFile(welcome);
      return next;
    } catch (e) {
      error = `Could not open "${path}": ${(e as Error).message}`;
      return null;
    } finally {
      loading = null;
    }
  }

  // Invite links: pasted in Sync settings or opened with the app.
  const invites = new InviteFlow(untrack(() => platform), { current: () => app, open });
  // "Open vault from Tessera Sync" on the start page.
  const remote = new RemoteVaultFlow(untrack(() => platform), { current: () => app, open });

  function switchVault() {
    app?.close();
    app = null;
  }

  // Shares can arrive before a vault is open; keep them until it is.
  let pendingShare = $state<{ text: string; subject?: string } | null>(null);
  $effect(() => {
    if (app && pendingShare) {
      const s = pendingShare;
      pendingShare = null;
      askWhereToSave(app, s);
    }
  });

  // body.is-focused while the window has focus, as Obsidian (themes style the frame with it).
  // Update checks while a vault is open (Settings, About).
  $effect(() => {
    if (app) return startUpdateChecks(app);
  });

  // When Android's keyboard closes (back, or its hide button) the editor keeps
  // focus; let go of it, so the header and the bottom bar come back.
  let wasOpen = false;
  $effect(() => {
    const open = keyboardOpen(platform.isMobile);
    if (wasOpen && !open) {
      const el = document.activeElement as HTMLElement | null;
      if (el?.isContentEditable || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.blur();
    }
    wasOpen = open;
  });

  onMount(() => {
    const set = () => document.body.classList.toggle("is-focused", document.hasFocus());
    set();
    window.addEventListener("focus", set);
    window.addEventListener("blur", set);
    return () => {
      window.removeEventListener("focus", set);
      window.removeEventListener("blur", set);
    };
  });

  onMount(() => {
    platform.onShare?.((s) => (pendingShare = s));
    platform.onInviteLink?.((url) => void invites.start(url));
    // Android back: close what is open, then go back in the note history.
    platform.onBackButton?.(() => app?.handleBack() ?? false);
    const initial = platform.initialVault?.();
    if (initial) void open(initial);
    platform.onBeforeClose?.(async () => {
      if (!app) return;
      await app.workspace.flushAll();
      await app.saveLayout();
      await app.metadataCache.flush();
      await app.sync.flush();
    });
  });

  // Body classes and appearance settings, as Obsidian applies them.
  $effect(() => {
    const ap = app ? (void app.settingsVersion, app.config.appearance()) : null;
    const scheme = ap?.theme ?? "system";
    const dark = scheme === "obsidian" || (scheme === "system" && systemIsDark);
    const b = document.body;
    b.classList.toggle("theme-dark", dark);
    b.classList.toggle("theme-light", !dark);
    platform.setSystemBarsDark?.(dark);
    b.classList.add(`mod-${platform.os}`, platform.isMobile ? "is-mobile" : "is-desktop");
    b.classList.toggle("is-phone", phoneLayout(platform.isMobile));
    b.classList.toggle("mod-native-ui", phoneLayout(platform.isMobile) && nativeUi.on);
    b.classList.toggle("is-keyboard-open", keyboardOpen(platform.isMobile));
    const hidden = platform.frameStyle === "hidden" && !!platform.windowControls && !platform.isMobile;
    b.classList.toggle("is-frameless", hidden);
    b.classList.toggle("is-hidden-frameless", hidden);
    // The start page (Obsidian's "starter" screen): its top strip drags the window.
    b.classList.toggle("starter", !app);
    // Appearance values go in a stylesheet placed before themes and snippets, so those can
    // override them (inline styles would win over everything).
    let el = document.getElementById("tessera-appearance") as HTMLStyleElement | null;
    if (!el) {
      el = document.createElement("style");
      el.id = "tessera-appearance";
      const first = document.head.querySelector('[id^="tessera-community-theme"], [id^="tessera-snippet-"]');
      document.head.insertBefore(el, first);
    }
    const rules = [`--font-text-size: ${ap?.baseFontSize ?? 16}px;`];
    if (ap?.accentColor) rules.push(`--tessera-accent-override: ${ap.accentColor};`);
    if (ap?.textFontFamily) rules.push(`--font-text-override: ${ap.textFontFamily};`);
    if (ap?.interfaceFontFamily) rules.push(`--font-interface-override: ${ap.interfaceFontFamily};`);
    if (ap?.monospaceFontFamily) rules.push(`--font-monospace-override: ${ap.monospaceFontFamily};`);
    el.textContent = `body { ${rules.join(" ")} }`;
    b.classList.toggle("has-accent-override", !!ap?.accentColor);
  });
</script>

{#if app}
  {#key app}
    <WorkspaceView {app} onSwitchVault={switchVault} />
  {/key}
{:else if loading}
  <div class="vault-loading">Opening {loading}...</div>
{:else}
  <StartPage {platform} onOpen={(p, o) => void open(p, o)} onSync={() => remote.start()} {error} />
{/if}
<WindowControls {platform} />
<InviteAccept flow={invites} />
<RemoteVaultSetup flow={remote} />
