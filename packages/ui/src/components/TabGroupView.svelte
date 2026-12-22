<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import type { Leaf, TabGroup, View } from "../workspace.svelte";
  import Icon from "./Icon.svelte";

  let { app, group, mobile = false }: { app: TesseraApp; group: TabGroup; mobile?: boolean } = $props();
  const ws = app.workspace;
  const focused = $derived(ws.activeLeaf?.group === group);

  function mount(node: HTMLElement, view: View) {
    let current = view.containerEl;
    node.append(current);
    return {
      update(v: View) {
        if (v.containerEl !== current) {
          current.remove();
          current = v.containerEl;
          node.append(current);
        }
      },
    };
  }

  function tabMenu(e: MouseEvent, leaf: Leaf) {
    const others = ws.leaves.filter((l) => l !== leaf);
    app.showMenu(e, [
      { title: "Close", icon: "x", action: () => void ws.closeLeaf(leaf) },
      {
        title: "Close others",
        icon: "x-circle",
        action: () => {
          for (const l of [...group.leaves]) if (l !== leaf && !l.pinned) void ws.closeLeaf(l);
        },
      },
      { title: leaf.pinned ? "Unpin" : "Pin", icon: "pin", action: () => (leaf.pinned = !leaf.pinned) },
      "separator",
      { title: "Split right", icon: "separator-vertical", action: () => { ws.setActive(leaf); void ws.split("vertical"); } },
      { title: "Split down", icon: "separator-horizontal", action: () => { ws.setActive(leaf); void ws.split("horizontal"); } },
      "separator",
      ...(leaf.linkGroup
        ? [{ title: "Unlink tab", icon: "unlink", action: () => ws.unlink(leaf) }]
        : others.map((o) => ({ title: `Link with "${o.title}"`, icon: "link", action: () => ws.link(leaf, o) }))),
    ]);
  }
</script>

<div class="workspace-tabs mod-top" class:mod-active={focused} role="presentation" onmousedown={() => { const a = group.activeLeaf; if (a && ws.activeId !== a.id) ws.setActive(a); }}>
  {#if !mobile}
    <div class="workspace-tab-header-container">
      <div class="workspace-tab-header-container-inner" role="tablist">
        {#each group.leaves as leaf (leaf.id)}
          <div
            class="workspace-tab-header tappable"
            class:is-active={leaf.id === group.activeLeaf?.id}
            class:mod-active={leaf.id === ws.activeId}
            role="tab"
            tabindex="0"
            aria-selected={leaf.id === group.activeLeaf?.id}
            aria-label={leaf.title}
            onclick={() => ws.setActive(leaf)}
            onauxclick={(e) => e.button === 1 && void ws.closeLeaf(leaf)}
            onkeydown={(e) => e.key === "Enter" && ws.setActive(leaf)}
            oncontextmenu={(e) => tabMenu(e, leaf)}
          >
            <div class="workspace-tab-header-inner">
              <div class="workspace-tab-header-inner-title">{leaf.title}</div>
              {#if leaf.linkGroup}<div class="workspace-tab-header-status-container" title="Linked"><Icon name="link" size={13} /></div>{/if}
              {#if leaf.pinned}
                <div class="workspace-tab-header-status-container"><Icon name="pin" size={14} /></div>
              {:else}
                <button class="workspace-tab-header-inner-close-button clickable-icon" aria-label="Close" onclick={(e) => { e.stopPropagation(); void ws.closeLeaf(leaf); }}><Icon name="x" size={14} /></button>
              {/if}
            </div>
          </div>
        {/each}
        <button class="workspace-tab-header-new-tab clickable-icon" aria-label="New tab" onclick={() => ws.newTab(group)}><Icon name="plus" /></button>
      </div>
    </div>
  {/if}
  <div class="workspace-tab-container">
    {#each group.leaves as leaf (leaf.id)}
      <div class="workspace-leaf" class:mod-active={leaf.id === ws.activeId} style:display={leaf.id === group.activeLeaf?.id ? "" : "none"} use:mount={leaf.view}></div>
    {/each}
  </div>
</div>
