# Tessera

A local-first Markdown knowledge base that opens Obsidian vaults as they are.

Status: early development (milestone 1: open and edit, Linux and Android).

## Requirements

- Node 22 or newer, with pnpm (`corepack enable pnpm`)
- For Android: Android SDK and a JDK (Gradle downloads the Java 21 toolchain it needs)
- For the .deb package on Arch Linux: `libxcrypt-compat` (the packaging tool needs `libcrypt.so.1`)

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Install everything |
| `pnpm test` | Run all unit tests |
| `pnpm typecheck` | Type-check every package |
| `pnpm lint` | Lint |
| `pnpm check` | Type-check, lint and test (run before every commit) |
| `pnpm dev:desktop` | Run the desktop app in development |
| `pnpm build:desktop` | Build the desktop app (unpackaged) |
| `pnpm --filter @tessera-notes/desktop dist` | Package the Linux AppImage and .deb into `apps/desktop/release/` |
| `pnpm --filter @tessera-notes/desktop test:e2e` | Build and run end-to-end tests against the real app |
| `pnpm --filter @tessera-notes/android apk` | Build a debug APK (needs `JAVA_HOME` set to a JDK, for example Android Studio's `jbr`) |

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
