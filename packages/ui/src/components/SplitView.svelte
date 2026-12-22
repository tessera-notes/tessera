<script lang="ts">
  import type { TesseraApp } from "../app.svelte";
  import { type Split, TabGroup } from "../workspace.svelte";
  import Self from "./SplitView.svelte";
  import TabGroupView from "./TabGroupView.svelte";

  let { app, node }: { app: TesseraApp; node: Split } = $props();
  let el: HTMLDivElement | undefined = $state();

  /** Drag the divider after child `i` to resize it against the next one. */
  function startResize(e: PointerEvent, i: number) {
    e.preventDefault();
    const vertical = node.direction === "vertical";
    const children = [...el!.children].filter((c) => !c.classList.contains("workspace-leaf-resize-handle")) as HTMLElement[];
    const a = children[i]!.getBoundingClientRect();
    const b = children[i + 1]!.getBoundingClientRect();
    const total = vertical ? a.width + b.width : a.height + b.height;
    const start = vertical ? e.clientX : e.clientY;
    const startA = vertical ? a.width : a.height;
    const sum = node.sizes[i]! + node.sizes[i + 1]!;
    const move = (ev: PointerEvent) => {
      const pos = vertical ? ev.clientX : ev.clientY;
      const nextA = Math.min(total - 120, Math.max(120, startA + pos - start));
      const ratio = nextA / total;
      node.sizes[i] = sum * ratio;
      node.sizes[i + 1] = sum * (1 - ratio);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      app.workspace.version++;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
</script>

<div class="workspace-split" class:mod-vertical={node.direction === "vertical"} class:mod-horizontal={node.direction === "horizontal"} bind:this={el}>
  {#each node.children as child, i (child.id)}
    {#if i > 0}
      <div class="workspace-leaf-resize-handle" role="separator" aria-orientation={node.direction === "vertical" ? "vertical" : "horizontal"} onpointerdown={(e) => startResize(e, i - 1)}></div>
    {/if}
    <div class="workspace-split-child" style:flex-grow={node.sizes[i] ?? 1}>
      {#if child instanceof TabGroup}
        <TabGroupView {app} group={child} />
      {:else}
        <Self {app} node={child} />
      {/if}
    </div>
  {/each}
</div>
