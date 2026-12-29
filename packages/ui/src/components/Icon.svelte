<script lang="ts">
  import { createElement, icons } from "lucide";

  // 16 px by default, as Obsidian draws its icons (--icon-size).
  // Without a size, icons follow --icon-size (16 px on desktop, 20 px on phones).
  let { name, size }: { name: string; size?: number } = $props();

  function pascal(n: string) {
    return n.replace(/(^|-)([a-z0-9])/g, (_m, _d, c: string) => c.toUpperCase());
  }

  function render(node: HTMLElement, n: string) {
    const draw = (iconName: string) => {
      node.replaceChildren();
      const def = (icons as Record<string, unknown>)[pascal(iconName)];
      if (!def) return;
      const svg = createElement(def as Parameters<typeof createElement>[0]);
      if (size) {
        svg.setAttribute("width", String(size));
        svg.setAttribute("height", String(size));
      } else {
        svg.style.width = "var(--icon-size)";
        svg.style.height = "var(--icon-size)";
      }
      svg.classList.add("svg-icon", `lucide-${iconName}`);
      node.append(svg);
    };
    draw(n);
    return { update: draw };
  }
</script>

<span class="icon-wrap" use:render={name}></span>

<style>
  .icon-wrap {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
</style>
