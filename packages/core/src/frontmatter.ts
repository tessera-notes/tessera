// Frontmatter (properties): locate, parse, rewrite like Obsidian, and property types (types.json).

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface FrontMatterInfo {
  exists: boolean;
  /** The YAML between the fences. */
  yaml: string;
  /** Offset just after the closing fence line (including its newline), or 0. */
  end: number;
}

const FM_RE = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;

export function getFrontMatterInfo(text: string): FrontMatterInfo {
  // Frontmatter must start at the very beginning of the note.
  const m = FM_RE.exec(text);
  if (!m || m.index !== 0) return { exists: false, yaml: "", end: 0 };
  return { exists: true, yaml: (m[1] ?? "").replace(/\r?\n$/, ""), end: m[0].length };
}

export type Properties = Record<string, unknown>;

export function parseProperties(text: string): Properties | null {
  const fm = getFrontMatterInfo(text);
  if (!fm.exists) return {};
  try {
    const v = parseYaml(fm.yaml) as unknown;
    if (v === null || v === undefined) return {};
    return typeof v === "object" && !Array.isArray(v) ? (v as Properties) : null;
  } catch {
    return null;
  }
}

/** Serialise properties the way Obsidian writes them: block lists, plain strings when safe. */
export function stringifyProperties(props: Properties): string {
  if (Object.keys(props).length === 0) return "";
  return stringifyYaml(props, {
    lineWidth: 0,
    indentSeq: true,
    nullStr: "",
    defaultStringType: "PLAIN",
    defaultKeyType: "PLAIN",
    doubleQuotedMinMultiLineLength: 1e9,
  })
    .replace(/: \n/g, ":\n")
    .replace(/:[ \t]+$/gm, ":");
}

/**
 * Change the properties of a note. `fn` edits the parsed object in place. The whole block is
 * rewritten (as Obsidian does); the body is untouched. Removing every property removes the block.
 * Returns null if the existing YAML is invalid (it is never overwritten).
 */
export function processFrontMatter(text: string, fn: (props: Properties) => void): string | null {
  const props = parseProperties(text);
  if (props === null) return null;
  fn(props);
  const fm = getFrontMatterInfo(text);
  const body = text.slice(fm.end);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const yaml = stringifyProperties(props);
  if (!yaml) return fm.exists ? body.replace(/^\r?\n/, "") : text;
  const block = `---${nl}${yaml.replace(/\n/g, nl)}---${nl}`;
  return block + (fm.exists ? body : body);
}

// ---------- types ----------

export type PropertyType =
  "text" | "multitext" | "number" | "checkbox" | "date" | "datetime" | "tags" | "aliases";

/** Types Obsidian assigns without types.json. */
export const BUILTIN_TYPES: Record<string, PropertyType> = {
  tags: "tags",
  aliases: "aliases",
  cssclasses: "multitext",
};

export function inferType(value: unknown): PropertyType {
  if (typeof value === "boolean") return "checkbox";
  if (typeof value === "number") return "number";
  if (Array.isArray(value)) return "multitext";
  if (value instanceof Date) return "datetime";
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return "date";
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return "datetime";
  }
  return "text";
}

/** The type of a property: types.json first, then the built-in names, then the value. */
export function propertyType(
  name: string,
  value: unknown,
  types: Record<string, string>,
): PropertyType {
  const t = types[name] ?? BUILTIN_TYPES[name.toLowerCase()];
  if (
    t &&
    ["text", "multitext", "number", "checkbox", "date", "datetime", "tags", "aliases"].includes(t)
  ) {
    return t as PropertyType;
  }
  return inferType(value);
}

/** Convert a value to fit a type, as when the user changes a property's type. */
export function coerceValue(value: unknown, type: PropertyType): unknown {
  const asList = (v: unknown): string[] =>
    v === null || v === undefined || v === "" ? [] : Array.isArray(v) ? v.map(String) : [String(v)];
  switch (type) {
    case "multitext":
    case "tags":
    case "aliases":
      return asList(value);
    case "number": {
      const n = Number(Array.isArray(value) ? value[0] : value);
      return Number.isFinite(n) && value !== "" && value !== null ? n : null;
    }
    case "checkbox":
      return value === true || value === "true";
    case "date":
    case "datetime":
      return typeof value === "string" ? value : null;
    default:
      return Array.isArray(value)
        ? value.join(", ")
        : value === null || value === undefined
          ? null
          : String(value);
  }
}
