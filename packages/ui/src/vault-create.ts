import type { DataAdapter } from "@tessera-notes/core";

/** Thrown by `Platform.createVault` when something already exists at the target path. */
export class VaultExistsError extends Error {
  constructor(public readonly path: string) {
    super(`A file or folder named "${path.split(/[\\/]/).pop()}" already exists there.`);
    this.name = "VaultExistsError";
  }
}

const ALWAYS_BAD = ["/", "\\", ":"];
const DESKTOP_BAD = ["*", "?", '"', "<", ">", "|"];

/** Returns an error message for an unusable vault folder name, or null when it is fine. */
export function validateVaultName(name: string, os: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name for the vault.";
  if (trimmed.startsWith(".")) return "A vault name cannot start with a dot.";
  const bad = os === "android" ? ALWAYS_BAD : [...ALWAYS_BAD, ...DESKTOP_BAD];
  const hit = bad.find((c) => trimmed.includes(c));
  if (hit) return `A vault name cannot contain ${hit}`;
  return null;
}

/** The base name, or the base with the first free number after it ("Tessera Vault 2", ...). */
export async function nextFreeName(base: string, taken: (name: string) => Promise<boolean>): Promise<string> {
  if (!(await taken(base))) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!(await taken(candidate))) return candidate;
  }
}

export const WELCOME_NOTE = `# Welcome to Tessera

This is your new vault: a folder of plain Markdown files that you own.

- Make a note of something, or [[create a link]] to a note that does not exist yet.
- Press Ctrl+O to switch notes and Ctrl+P for every command.
- Sync it between your devices from Settings, Sync.

When you are ready, delete this note and make the vault your own.
`;

/** Writes `Welcome.md` into a new vault, unless a file of that name is already there. */
export async function writeWelcomeNote(adapter: DataAdapter): Promise<void> {
  if (await adapter.exists("Welcome.md")) return;
  await adapter.write("Welcome.md", WELCOME_NOTE);
}
