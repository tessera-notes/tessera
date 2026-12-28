import { describe, expect, it } from "vitest";
import { MemoryAdapter } from "@tessera-notes/core";
import { nextFreeName, validateVaultName, WELCOME_NOTE, writeWelcomeNote } from "../src/vault-create";

describe("validateVaultName", () => {
  it("asks for a name when empty or blank", () => {
    expect(validateVaultName("", "linux")).toBe("Enter a name for the vault.");
    expect(validateVaultName("   ", "linux")).toBe("Enter a name for the vault.");
  });

  it("names the bad character", () => {
    expect(validateVaultName("a/b", "linux")).toContain("/");
    expect(validateVaultName("a:b", "android")).toContain(":");
    expect(validateVaultName("a\\b", "windows")).toContain("\\");
  });

  it("refuses desktop-only characters on desktop, allows them on android", () => {
    for (const os of ["linux", "windows", "darwin"]) expect(validateVaultName("a*b", os)).toContain("*");
    expect(validateVaultName("a*b", "android")).toBeNull();
  });

  it("refuses names starting with a dot", () => {
    expect(validateVaultName(".hidden", "linux")).not.toBeNull();
  });

  it("accepts an ordinary name", () => {
    expect(validateVaultName("My notes", "linux")).toBeNull();
  });
});

describe("nextFreeName", () => {
  it("adds the first free number", async () => {
    const taken = new Set(["Tessera Vault", "Tessera Vault 2"]);
    expect(await nextFreeName("Tessera Vault", async (n) => taken.has(n))).toBe("Tessera Vault 3");
  });

  it("keeps the base when it is free", async () => {
    expect(await nextFreeName("Tessera Vault", async () => false)).toBe("Tessera Vault");
  });
});

describe("writeWelcomeNote", () => {
  it("writes Welcome.md into an empty vault", async () => {
    const a = new MemoryAdapter();
    await writeWelcomeNote(a);
    expect(await a.read("Welcome.md")).toBe(WELCOME_NOTE);
    expect(WELCOME_NOTE.startsWith("# Welcome to Tessera\n")).toBe(true);
  });

  it("leaves an existing Welcome.md unchanged", async () => {
    const a = new MemoryAdapter();
    await a.write("Welcome.md", "mine");
    await writeWelcomeNote(a);
    expect(await a.read("Welcome.md")).toBe("mine");
  });
});
