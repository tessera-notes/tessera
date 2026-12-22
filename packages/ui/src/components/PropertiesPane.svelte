<script lang="ts">
  import { parseProperties, type Properties } from "@tessera-notes/core";
  import type { TesseraApp } from "../app.svelte";
  import PropertiesEditor from "./PropertiesEditor.svelte";

  let { app }: { app: TesseraApp } = $props();
  const ws = app.workspace;

  let tick = $state(0);
  $effect(() => {
    const id = setInterval(() => tick++, 1000);
    return () => clearInterval(id);
  });

  let lastText = "";
  let noteProps = $state.raw<Properties | null>(null);
  $effect(() => {
    void tick;
    void ws.version;
    const v = ws.activeMarkdownView;
    const text = v?.getEditorValue() ?? "";
    if (v && text === lastText && noteProps) return;
    lastText = text;
    noteProps = v ? parseProperties(text) : null;
  });
</script>

<div class="file-properties-pane">
  {#if !ws.activeMarkdownView}
    <div class="pane-empty">No file is open.</div>
  {:else if noteProps === null}
    <div class="pane-empty">The properties of this note are not valid YAML.</div>
  {:else}
    {#key lastText}
      <PropertiesEditor {app} properties={noteProps} sourcePath={ws.activeFile?.path ?? ""} onChange={(fn) => ws.activeMarkdownView?.updateProperties(fn)} />
    {/key}
  {/if}
</div>
