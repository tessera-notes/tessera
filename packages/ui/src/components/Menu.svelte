<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: TesseraApp } = $props();
  let el: HTMLDivElement | undefined = $state();

  $effect(() => {
    if (!app.menu || !el) return;
    // Keep the menu on screen, also when it grows as its icons load.
    // Android popups (the native interface) keep 8 px from the screen edge.
    const menu = el;
    const gap = document.body.classList.contains("mod-native-ui") ? 8 : 4;
    const fit = () => {
      const r = menu.getBoundingClientRect();
      if (r.right > window.innerWidth - gap) menu.style.left = `${Math.max(gap, window.innerWidth - r.width - gap)}px`;
      if (r.bottom > window.innerHeight) menu.style.top = `${Math.max(0, window.innerHeight - r.height - 4)}px`;
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(menu);
    menu.focus();
    return () => watch.disconnect();
  });

  function close() {
    app.menu = null;
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && close()} />

{#if app.menu}
  <div class="menu-backdrop" role="presentation" onmousedown={close} oncontextmenu={(e) => { e.preventDefault(); close(); }}></div>
  <div class="menu" bind:this={el} tabindex="-1" role="menu" style="left: {app.menu.x}px; top: {app.menu.y}px">
    {#each app.menu.items as item, i (i)}
      {#if item === "separator"}
        <div class="menu-separator"></div>
      {:else}
        <div
          class="menu-item"
          class:is-warning={item.warning}
          role="menuitem"
          tabindex="0"
          onclick={() => { close(); item.action(); }}
          onkeydown={(e) => e.key === "Enter" && (close(), item.action())}
        >
          {#if item.icon}<div class="menu-item-icon"><Icon name={item.icon} size={16} /></div>{/if}
          <div class="menu-item-title">{item.title}</div>
        </div>
      {/if}
    {/each}
  </div>
{/if}
