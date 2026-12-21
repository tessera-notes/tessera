// Metadata types, shaped like Obsidian's public API (obsidian.d.ts) so a plugin layer can reuse them.

export interface Loc {
  /** 0-based line number. */
  line: number;
  /** 0-based column (UTF-16 code units). */
  col: number;
  /** Offset from the start of the document. */
  offset: number;
}

export interface Pos {
  start: Loc;
  end: Loc;
}

export interface Reference {
  /** Link destination, without alias, e.g. "Note#Heading". */
  link: string;
  /** The raw source text of the link. */
  original: string;
  /** Text shown to the user. */
  displayText?: string;
}

export interface ReferenceCache extends Reference {
  position: Pos;
}

export type LinkCache = ReferenceCache;
export type EmbedCache = ReferenceCache;

export interface FrontmatterLinkCache extends Reference {
  /** Property key, with list indexes as ".0", ".1"... */
  key: string;
}

export interface TagCache {
  /** Includes the leading "#". */
  tag: string;
  position: Pos;
}

export interface HeadingCache {
  heading: string;
  level: number;
  position: Pos;
}

export interface BlockCache {
  id: string;
  position: Pos;
}

export interface SectionCache {
  id?: string;
  type: string;
  position: Pos;
}

export interface ListItemCache {
  id?: string;
  /** Status character for tasks, undefined for plain list items. */
  task?: string;
  /** Line of the parent item, or negative line of the list start for top-level items. */
  parent: number;
  position: Pos;
}

export interface FootnoteCache {
  id: string;
  position: Pos;
}

export type FootnoteRefCache = FootnoteCache;

export type FrontMatterCache = Record<string, unknown>;

export interface CachedMetadata {
  links?: LinkCache[];
  embeds?: EmbedCache[];
  tags?: TagCache[];
  headings?: HeadingCache[];
  sections?: SectionCache[];
  listItems?: ListItemCache[];
  frontmatter?: FrontMatterCache;
  frontmatterPosition?: Pos;
  frontmatterLinks?: FrontmatterLinkCache[];
  blocks?: Record<string, BlockCache>;
  footnotes?: FootnoteCache[];
  footnoteRefs?: FootnoteRefCache[];
}
