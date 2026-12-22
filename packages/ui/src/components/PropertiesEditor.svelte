<script lang="ts">
  import { coerceValue, type Properties, type PropertyType, propertyType } from "@tessera-notes/core";
  import type { TesseraApp } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let {
    app,
    properties,
    onChange,
    sourcePath,
    focusNew = false,
  }: {
    app: TesseraApp;
    properties: Properties;
    /** Apply a change; the callback edits a copy of the properties in place. */
    onChange: (fn: (p: Properties) => void) => void;
    sourcePath: string;
    focusNew?: boolean;
  } = $props();

  const ICONS: Record<PropertyType, string> = {
    text: "text",
    multitext: "list",
    number: "binary",
    checkbox: "square-check",
    date: "calendar",
    datetime: "clock",
    tags: "tags",
    aliases: "forward",
  };
  const TYPE_NAMES: [PropertyType, string][] = [
    ["text", "Text"],
    ["multitext", "List"],
    ["number", "Number"],
    ["checkbox", "Checkbox"],
    ["date", "Date"],
    ["datetime", "Date & time"],
  ];

  const types = $derived.by(() => {
    void app.settingsVersion;
    const raw = app.config.getRaw("types.json") as { types?: Record<string, string> };
    return (raw && !Array.isArray(raw) && raw.types) || {};
  });
  const entries = $derived(Object.entries(properties));
  let collapsed = $state(false);
  let newKey = $state<string | null>(focusNew ? "" : null);

  const typeOf = (k: string, v: unknown) => propertyType(k, v, types);
  const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x ?? "")) : v === null || v === undefined || v === "" ? [] : [String(v)]);

  function set(key: string, value: unknown) {
    onChange((p) => void (p[key] = value));
  }

  function rename(oldKey: string, nextKey: string) {
    const k = nextKey.trim();
    if (!k || k === oldKey) return;
    if (k in properties) {
      app.notice(`A property named "${k}" already exists.`);
      return;
    }
    // Keep the property's position in the list.
    onChange((p) => {
      const copy = { ...p };
      for (const key of Object.keys(p)) delete p[key];
      for (const [key, v] of Object.entries(copy)) p[key === oldKey ? k : key] = v;
    });
  }

  async function changeType(key: string, type: PropertyType) {
    const raw = app.config.getRaw("types.json") as { types?: Record<string, string> };
    const current = (raw && !Array.isArray(raw) && raw.types) || {};
    await app.config.set("types.json", { types: { ...current, [key]: type } });
    app.settingsVersion++;
    set(key, coerceValue(properties[key], type));
  }

  function propertyMenu(e: MouseEvent, key: string) {
    const t = typeOf(key, properties[key]);
    app.showMenu(e, [
      ...TYPE_NAMES.map(([id, name]) => ({
        title: (id === t ? "\u2713 " : "") + name,
        icon: ICONS[id],
        action: () => void changeType(key, id),
      })),
      "separator" as const,
      { title: "Remove", icon: "trash-2", warning: true, action: () => onChange((p) => void delete p[key]) },
    ]);
  }

  function addPill(key: string, input: HTMLInputElement) {
    const v = input.value.trim();
    if (!v) return;
    const value = typeOf(key, properties[key]) === "tags" ? v.replace(/^#/, "") : v;
    set(key, [...asList(properties[key]), value]);
    input.value = "";
  }

  function commitNew(input: HTMLInputElement) {
    const k = input.value.trim();
    newKey = null;
    if (!k) return;
    if (k in properties) return;
    const type = types[k];
    onChange((p) => void (p[k] = type === "multitext" || type === "tags" || type === "aliases" ? [] : type === "checkbox" ? false : null));
  }

  function focus(node: HTMLElement) {
    node.focus();
  }

  function openLink(text: string, e: MouseEvent) {
    const m = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(text.trim());
    if (!m) return false;
    e.preventDefault();
    void app.openLinkText(m[1]!, sourcePath, e.ctrlKey || e.metaKey);
    return true;
  }
</script>

<div class="metadata-container" class:is-collapsed={collapsed} data-property-count={entries.length}>
  <div class="metadata-properties-heading" role="button" tabindex="0" onclick={() => (collapsed = !collapsed)} onkeydown={(e) => e.key === "Enter" && (collapsed = !collapsed)}>
    <div class="collapse-indicator collapse-icon" class:is-collapsed={collapsed}><Icon name="chevron-down" size={14} /></div>
    <div class="metadata-properties-title">Properties</div>
  </div>
  {#if !collapsed}
    <div class="metadata-content">
      <div class="metadata-properties">
        {#each entries as [key, value] (key)}
          {@const t = typeOf(key, value)}
          <div class="metadata-property" data-property-key={key} data-property-type={t}>
            <div class="metadata-property-key">
              <button class="metadata-property-icon clickable-icon" aria-label="Property type and actions" onclick={(e) => propertyMenu(e, key)}><Icon name={ICONS[t]} size={16} /></button>
              <input class="metadata-property-key-input" type="text" spellcheck="false" value={key} aria-label="Property name"
                onchange={(e) => rename(key, e.currentTarget.value)} onkeydown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
            </div>
            <div class="metadata-property-value">
              {#if t === "checkbox"}
                <input class="metadata-input-checkbox" type="checkbox" checked={value === true} aria-label={key} onchange={(e) => set(key, e.currentTarget.checked)} />
              {:else if t === "number"}
                <input class="metadata-input metadata-input-number" type="number" value={typeof value === "number" ? value : ""} aria-label={key}
                  onchange={(e) => set(key, e.currentTarget.value === "" ? null : Number(e.currentTarget.value))} />
              {:else if t === "date"}
                <input class="metadata-input metadata-input-date" type="date" value={typeof value === "string" ? value.slice(0, 10) : ""} aria-label={key}
                  onchange={(e) => set(key, e.currentTarget.value || null)} />
              {:else if t === "datetime"}
                <input class="metadata-input metadata-input-datetime" type="datetime-local" value={typeof value === "string" ? value.slice(0, 16) : ""} aria-label={key}
                  onchange={(e) => set(key, e.currentTarget.value || null)} />
              {:else if t === "multitext" || t === "tags" || t === "aliases"}
                <div class="multi-select-container">
                  {#each asList(value) as item, i (i + item)}
                    <div class="multi-select-pill" class:is-tag={t === "tags"}>
                      <span class="multi-select-pill-content" role="link" tabindex="-1"
                        onclick={(e) => { if (!openLink(item, e) && t === "tags") app.openSearch(`tag:#${item}`); }} onkeydown={() => {}}>{t === "tags" ? `#${item}` : item}</span>
                      <button class="multi-select-pill-remove-button clickable-icon" aria-label="Remove" onclick={() => set(key, asList(value).filter((_, j) => j !== i))}><Icon name="x" size={12} /></button>
                    </div>
                  {/each}
                  <input class="multi-select-input" type="text" spellcheck="false" aria-label={`Add to ${key}`}
                    onkeydown={(e) => {
                      if (e.key === "Enter" || e.key === ",") {
                        e.preventDefault();
                        addPill(key, e.currentTarget);
                      } else if (e.key === "Backspace" && !e.currentTarget.value && asList(value).length) {
                        set(key, asList(value).slice(0, -1));
                      }
                    }}
                    onblur={(e) => addPill(key, e.currentTarget)} />
                </div>
              {:else}
                {@const text = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value)}
                {#if /^\[\[[^\]]+\]\]$/.test(text.trim())}
                  <div class="metadata-link"><span class="metadata-link-inner internal-link" role="link" tabindex="0" onclick={(e) => openLink(text, e)} onkeydown={() => {}}>{text.trim().slice(2, -2).split("|").pop()}</span>
                    <button class="clickable-icon" aria-label="Edit" onclick={(e) => { const el = (e.currentTarget.parentElement?.nextElementSibling as HTMLInputElement | null); if (el) { el.style.display = ""; el.focus(); } }}><Icon name="pencil" size={12} /></button></div>
                  <input class="metadata-input metadata-input-text" type="text" style="display: none" value={text} aria-label={key}
                    onchange={(e) => set(key, e.currentTarget.value === "" ? null : e.currentTarget.value)} onkeydown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
                {:else}
                  <input class="metadata-input metadata-input-text" type="text" value={text} placeholder="Empty" aria-label={key}
                    onchange={(e) => set(key, e.currentTarget.value === "" ? null : e.currentTarget.value)} onkeydown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
                {/if}
              {/if}
            </div>
          </div>
        {/each}
        {#if newKey !== null}
          <div class="metadata-property">
            <div class="metadata-property-key">
              <span class="metadata-property-icon"><Icon name="text" size={16} /></span>
              <input class="metadata-property-key-input" type="text" spellcheck="false" placeholder="Property name" use:focus
                onkeydown={(e) => {
                  if (e.key === "Enter") commitNew(e.currentTarget);
                  if (e.key === "Escape") newKey = null;
                }}
                onblur={(e) => commitNew(e.currentTarget)} />
            </div>
          </div>
        {/if}
      </div>
      <button class="metadata-add-button text-icon-button" onclick={() => (newKey = "")}><Icon name="plus" size={14} /> Add property</button>
    </div>
  {/if}
</div>
