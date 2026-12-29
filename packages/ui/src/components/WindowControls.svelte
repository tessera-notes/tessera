<script lang="ts">
  import type { Platform } from "../platform";
  import Icon from "./Icon.svelte";

  let { platform }: { platform: Platform } = $props();
  const controls = $derived(platform.frameStyle === "hidden" && !platform.isMobile ? platform.windowControls : undefined);
  let maximized = $state(false);

  $effect(() => {
    if (!controls) return;
    void controls.isMaximized().then((m) => (maximized = m));
    return controls.onMaximizedChange((m) => (maximized = m));
  });

  const keys = (act: () => void) => (e: KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      act();
    }
  };
</script>

{#if controls}
  {@const c = controls}
  <div class="titlebar">
    <div class="titlebar-inner">
      <div class="titlebar-button-container mod-right">
        <div class="titlebar-button mod-minimize" role="button" tabindex="0" aria-label="Minimize" onclick={() => c.minimize()} onkeydown={keys(() => c.minimize())}>
          <Icon name="minus" size={16} />
        </div>
        <div class="titlebar-button mod-maximize" role="button" tabindex="0" aria-label={maximized ? "Restore" : "Maximize"}
          onclick={() => c.toggleMaximize()} onkeydown={keys(() => c.toggleMaximize())}>
          <Icon name={maximized ? "copy" : "square"} size={14} />
        </div>
        <div class="titlebar-button mod-close" role="button" tabindex="0" aria-label="Close" onclick={() => c.close()} onkeydown={keys(() => c.close())}>
          <Icon name="x" size={16} />
        </div>
      </div>
    </div>
  </div>
{/if}
