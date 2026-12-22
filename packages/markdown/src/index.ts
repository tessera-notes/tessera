export * from "./types";
export * from "./linktext";
export { LineIndex } from "./position";
export {
  obsidianParser,
  obsidianExtensions,
  ObsidianMarkdown,
  isValidTagBody,
  tagBodyEnd,
} from "./syntax";
export { extractMetadata, getAllTags, parseMarkdown, isCallout } from "./metadata";
export { renderToHtml, escapeHtml, type RenderOptions } from "./render";
export { createSanitizer, type Sanitizer } from "./sanitize";

/** Bump when the shape or rules of extracted metadata change, so stored caches are rebuilt. */
export const METADATA_VERSION = 1;
