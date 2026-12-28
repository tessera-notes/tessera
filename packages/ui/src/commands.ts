// Commands and hotkeys, compatible with Obsidian's command ids and `.obsidian/hotkeys.json`.

export type Modifier = "Mod" | "Ctrl" | "Meta" | "Shift" | "Alt";

export interface Hotkey {
  modifiers: Modifier[];
  /** As Obsidian stores it: "N", ",", "ArrowLeft", "Tab", "F2"... */
  key: string;
}

export interface Command {
  id: string;
  name: string;
  icon?: string;
  hotkeys?: Hotkey[];
  /** Runs the command. Return false if it did not apply (the key then passes through). */
  callback?: () => void | boolean;
  /** If given, called with `checking = true` to see whether the command is available now. */
  checkCallback?: (checking: boolean) => boolean | void;
}

export interface KeyInfo {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** Normalise a key the way Obsidian writes it in hotkeys.json. */
export function normalizeKey(e: KeyInfo): string {
  // Letters and digits come from the physical key so Shift and layouts do not change them.
  if (e.code && /^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
  if (e.code && /^Digit[0-9]$/.test(e.code)) return e.code.slice(5);
  if (e.key.length === 1) return e.key.toUpperCase();
  return e.key;
}

export function hotkeyMatches(hk: Hotkey, e: KeyInfo, isMac: boolean): boolean {
  if (normalizeKey(e).toLowerCase() !== hk.key.toLowerCase()) return false;
  const mods = new Set(hk.modifiers);
  const want = {
    ctrl: mods.has("Ctrl") || (!isMac && mods.has("Mod")),
    meta: mods.has("Meta") || (isMac && mods.has("Mod")),
    shift: mods.has("Shift"),
    alt: mods.has("Alt"),
  };
  return (
    want.ctrl === e.ctrlKey &&
    want.meta === e.metaKey &&
    want.shift === e.shiftKey &&
    want.alt === e.altKey
  );
}

export function formatHotkey(hk: Hotkey, isMac: boolean): string {
  const names: Record<Modifier, string> = isMac
    ? { Mod: "\u2318", Ctrl: "\u2303", Meta: "\u2318", Shift: "\u21e7", Alt: "\u2325" }
    : { Mod: "Ctrl", Ctrl: "Ctrl", Meta: "Win", Shift: "Shift", Alt: "Alt" };
  const keyNames: Record<string, string> = {
    ArrowLeft: "\u2190",
    ArrowRight: "\u2192",
    ArrowUp: "\u2191",
    ArrowDown: "\u2193",
    " ": "Space",
  };
  const parts = hk.modifiers.map((m) => names[m]);
  parts.push(keyNames[hk.key] ?? hk.key);
  return parts.join(isMac ? "" : " + ");
}

/** Shape of `.obsidian/hotkeys.json`: command id to its hotkeys (an empty list removes defaults). */
export type HotkeyOverrides = Record<string, Hotkey[]>;

export class CommandManager {
  private commands = new Map<string, Command>();
  private overrides: HotkeyOverrides = {};
  private recent: string[] = [];

  constructor(private readonly isMac = false) {}

  add(cmd: Command) {
    this.commands.set(cmd.id, cmd);
  }

  remove(id: string) {
    this.commands.delete(id);
  }

  get(id: string) {
    return this.commands.get(id);
  }

  setOverrides(overrides: HotkeyOverrides) {
    this.overrides = overrides;
  }

  /** Effective hotkeys: the user's override if present, otherwise the default. */
  hotkeysFor(id: string): Hotkey[] {
    if (Object.prototype.hasOwnProperty.call(this.overrides, id)) return this.overrides[id] ?? [];
    return this.commands.get(id)?.hotkeys ?? [];
  }

  /** Whether the command `id` exists and can run now. */
  canRun(id: string): boolean {
    const cmd = this.commands.get(id);
    return !!cmd && this.isAvailable(cmd);
  }

  isAvailable(cmd: Command): boolean {
    if (cmd.checkCallback) return cmd.checkCallback(true) !== false;
    return true;
  }

  /** Available commands, most recently used first, then by name. */
  list(): Command[] {
    const cmds = [...this.commands.values()].filter((c) => this.isAvailable(c));
    const rank = (c: Command) => {
      const i = this.recent.indexOf(c.id);
      return i < 0 ? Infinity : i;
    };
    return cmds.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  execute(id: string): boolean {
    const cmd = this.commands.get(id);
    if (!cmd || !this.isAvailable(cmd)) return false;
    let ran: boolean | void;
    if (cmd.checkCallback) ran = cmd.checkCallback(false);
    else ran = cmd.callback?.();
    if (ran === false) return false;
    this.recent = [id, ...this.recent.filter((r) => r !== id)].slice(0, 20);
    return true;
  }

  /** Run the command bound to a key event, if any. Returns true if one ran. */
  handleKey(e: KeyInfo): boolean {
    for (const cmd of this.commands.values()) {
      for (const hk of this.hotkeysFor(cmd.id)) {
        if (hotkeyMatches(hk, e, this.isMac) && this.execute(cmd.id)) return true;
      }
    }
    return false;
  }

  format(id: string): string[] {
    return this.hotkeysFor(id).map((h) => formatHotkey(h, this.isMac));
  }
}

/** Parse hotkeys.json content, ignoring anything malformed. */
export function parseHotkeyOverrides(raw: unknown): HotkeyOverrides {
  const out: HotkeyOverrides = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    out[id] = list
      .filter(
        (h): h is Hotkey =>
          !!h &&
          typeof h === "object" &&
          typeof (h as Hotkey).key === "string" &&
          Array.isArray((h as Hotkey).modifiers),
      )
      .map((h) => ({ key: h.key, modifiers: h.modifiers.filter((m) => typeof m === "string") }));
  }
  return out;
}
