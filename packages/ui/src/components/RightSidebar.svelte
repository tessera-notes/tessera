<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import BacklinksPane from "./BacklinksPane.svelte";
  import FootnotesPane from "./FootnotesPane.svelte";
  import Icon from "./Icon.svelte";
  import OutgoingPane from "./OutgoingPane.svelte";
  import OutlinePane from "./OutlinePane.svelte";
  import PropertiesPane from "./PropertiesPane.svelte";
  import TagsPane from "./TagsPane.svelte";
  import DrawerTabBar from "./DrawerTabBar.svelte";

  let { app, onSearch, phone = false }: { app: TesseraApp; onSearch: (q: string) => void; phone?: boolean } = $props();
  const ws = app.workspace;
  const tabs = [
    { id: "backlinks", icon: "arrow-down-to-dot", label: "Backlinks" },
    { id: "outgoing", icon: "arrow-up-from-dot", label: "Outgoing links" },
    { id: "tags", icon: "tags", label: "Tags" },
    { id: "outline", icon: "list", label: "Outline" },
    { id: "properties", icon: "info", label: "Properties" },
    { id: "footnotes", icon: "footprints", label: "Footnotes" },
  ] as const;
  const enabled: Record<string, string> = {
    backlinks: "backlink",
    outgoing: "outgoing-link",
    tags: "tag-pane",
    outline: "outline",
    properties: "properties",
    footnotes: "footnotes",
  };
</script>

<div class="workspace-split mod-horizontal mod-sidedock mod-right-split" class:workspace-drawer={phone} class:mod-right={phone}>
  <div class="workspace-tabs mod-top">
    <div class="workspace-tab-header-container sidebar-tab-header">
      {#each tabs.filter((t) => app.corePluginEnabled(enabled[t.id]!)) as t (t.id)}
        <button class="clickable-icon workspace-tab-header" class:is-active={ws.rightTab === t.id} aria-label={t.label} onclick={() => (ws.rightTab = t.id)}>
          <Icon name={t.icon} />
        </button>
      {/each}
    </div>
    <div class="workspace-tab-container">
      <div class="workspace-leaf-content sidebar-pane" data-type={ws.rightTab}>
        {#if ws.rightTab === "backlinks"}<BacklinksPane {app} />
        {:else if ws.rightTab === "outgoing"}<OutgoingPane {app} />
        {:else if ws.rightTab === "tags"}<TagsPane {app} {onSearch} />
        {:else if ws.rightTab === "properties"}<PropertiesPane {app} />
        {:else if ws.rightTab === "footnotes"}<FootnotesPane {app} />
        {:else}<OutlinePane {app} />{/if}
      </div>
    </div>
    {#if phone}
      <DrawerTabBar {app} tabs={tabs.filter((t) => app.corePluginEnabled(enabled[t.id]!))} active={ws.rightTab} onSelect={(id) => (ws.rightTab = id as typeof ws.rightTab)} />
    {/if}
  </div>
</div>
