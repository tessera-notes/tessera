# Tessera

A local-first Markdown knowledge base that opens Obsidian vaults as they are.

Status: early development (milestone 1: open and edit, Linux and Android).

## Requirements

- Node 22 or newer, with pnpm (`corepack enable pnpm`)
- For Android: Android SDK and a JDK

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Install everything |
| `pnpm test` | Run all unit tests |
| `pnpm typecheck` | Type-check every package |
| `pnpm lint` | Lint |
| `pnpm check` | Type-check, lint and test (run before every commit) |
| `pnpm dev:desktop` | Run the desktop app in development |
| `pnpm build:desktop` | Build the Linux AppImage and .deb |

## Layout

| Path | Contents |
|---|---|
| `packages/core` | Vault, files, links, settings. No DOM, runs in Node |
| `packages/markdown` | Obsidian-flavoured Markdown parsing, metadata, reading view |
| `packages/editor` | CodeMirror 6 editor: Live Preview and Source mode |
| `packages/ui` | Svelte app shell and views |
| `apps/desktop` | Electron shell for Linux |
| `apps/android` | Capacitor shell for Android |
| `fixtures` | Test vaults covering Obsidian syntax and link rules |
