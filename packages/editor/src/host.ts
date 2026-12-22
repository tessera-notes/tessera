// What the editor needs from the app around it. Keeps the editor free of vault and UI code.

import { Facet } from "@codemirror/state";

export interface LinkSuggestion {
  /** Shown in the list. */
  label: string;
  /** Text inserted between [[ and ]]. */
  insert: string;
  /** Secondary text, such as the folder. */
  detail?: string;
}

export interface EditorHost {
  /** Vault path of the note being edited. */
  sourcePath(): string;
  /** Open a link. `newLeaf` is true for ctrl/cmd-click. */
  openLink(linktext: string, newLeaf: boolean): void;
  /** Open an external URL. */
  openExternal(url: string): void;
  linkExists(linktext: string): boolean;
  /** Render an embed (![[...]]) into an element. */
  renderEmbed(linktext: string, alt: string): HTMLElement;
  /** Render a block of Markdown (callout, table) the way the reading view does. */
  renderMarkdown(markdown: string): HTMLElement;
  /** Render TeX. */
  renderMath(tex: string, display: boolean): HTMLElement;
  /** Suggestions for [[ link autocomplete. */
  suggestLinks(query: string): LinkSuggestion[] | Promise<LinkSuggestion[]>;
  /**
   * Save a pasted or dropped file as an attachment and return the link to insert
   * (already in the user's link format), or null to ignore it.
   */
  saveAttachment(name: string, data: ArrayBuffer): Promise<string | null>;
  /** Link text to insert when a vault file is dragged in (for example from the file explorer). */
  linkForVaultPath(path: string): string | null;
  /** How frontmatter shows in Live Preview (Obsidian's "Properties in document" setting). */
  propertiesMode(): "visible" | "hidden" | "source";
  /** False for YAML the properties editor cannot show (it is then left as source). */
  canRenderProperties(yaml: string): boolean;
  /** Render the properties editor for this YAML. */
  renderProperties(yaml: string): HTMLElement | null;
  /** Called when a widget element made by the host is removed. */
  destroyWidget(el: HTMLElement): void;
  /** Commands offered after typing "/" (empty when slash commands are off). */
  slashCommands(query: string): { id: string; name: string; hotkey?: string }[];
  runCommand(id: string): void;
  /** Tags used in the vault (without "#"), most used first. */
  suggestTags(query: string): string[];
  /** Property names used in the vault's frontmatter. */
  suggestPropertyNames(query: string): string[];
  /** Values used for a property across the vault. */
  suggestPropertyValues(name: string, query: string): string[];
}

/** Drag data type used when dragging vault files inside the app. */
export const VAULT_PATH_MIME = "application/x-tessera-vault-path";

export const nullHost: EditorHost = {
  sourcePath: () => "",
  openLink: () => {},
  openExternal: () => {},
  linkExists: () => true,
  renderEmbed: (link) => {
    const el = document.createElement("span");
    el.className = "internal-embed";
    el.textContent = link;
    return el;
  },
  renderMarkdown: (md) => {
    const el = document.createElement("div");
    el.textContent = md;
    return el;
  },
  renderMath: (tex) => {
    const el = document.createElement("span");
    el.className = "math";
    el.textContent = tex;
    return el;
  },
  suggestLinks: () => [],
  saveAttachment: async () => null,
  linkForVaultPath: () => null,
  propertiesMode: () => "source",
  canRenderProperties: () => false,
  renderProperties: () => null,
  destroyWidget: () => {},
  slashCommands: () => [],
  runCommand: () => {},
  suggestTags: () => [],
  suggestPropertyNames: () => [],
  suggestPropertyValues: () => [],
};

export const editorHost = Facet.define<EditorHost, EditorHost>({
  combine: (values) => values[values.length - 1] ?? nullHost,
});
