# Tessera

A local-first Markdown notes app that opens Obsidian vaults as they are, with optional end-to-end encrypted sync to a server you run yourself.

Status: **public beta** (0.1.0). Back up your vault before trying it on notes you care about.

<p>
  <img src="docs/screenshots/desktop.png" alt="Tessera on the desktop, editing a note" width="640">
  <img src="docs/screenshots/android.png" alt="Tessera on Android" width="180">
</p>

## What it does

- Your notes are plain Markdown files in a folder you choose. Existing Obsidian vaults open as they are, settings included.
- Live Preview editor, reading view, wiki links and embeds, callouts, tasks, tables, properties, tags and footnotes.
- Tabs and splits, search, backlinks, outline, bookmarks, the command palette and quick switcher, daily notes and templates.
- Obsidian themes and CSS snippets.
- Sync, if you want it: notes are encrypted on your device, to a [server you run yourself](https://github.com/tessera-notes/tessera-server). Share vaults with others, with version history and recovery words.
- Linux, Windows and Android. macOS and iPhone are not available yet.

## Install

Download from the [latest release](https://github.com/tessera-notes/tessera/releases/latest):

- **Linux:** `Tessera-<version>-x86_64.AppImage` (make it executable and run it; some systems need `libfuse2`), or `tessera_<version>_amd64.deb`.
- **Windows:** `Tessera-Setup-<version>.exe`. It is not code-signed yet, so Windows shows "Windows protected your PC": choose **More info**, then **Run anyway**.
- **Android:** `Tessera-<version>.apk`. Open it on the phone and allow installing from your browser or file manager when Android asks.

Tessera checks GitHub for new versions and tells you when one is out. Turn it off in Settings, About.

## Develop

### Requirements

- Node 22 or newer, with pnpm (`corepack enable pnpm`)
- For Android: Android SDK and a JDK (Gradle downloads the Java 21 toolchain it needs)
- For the .deb package on Arch Linux: `libxcrypt-compat` (the packaging tool needs `libcrypt.so.1`)

### Commands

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

### Layout

| Path | Contents |
|---|---|
| `packages/core` | Vault, files, links, settings. No DOM, runs in Node |
| `packages/markdown` | Obsidian-flavoured Markdown parsing, metadata, reading view |
| `packages/editor` | CodeMirror 6 editor: Live Preview and Source mode |
| `packages/ui` | Svelte app shell and views |
| `apps/desktop` | Electron shell for Linux and Windows |
| `apps/android` | Capacitor shell for Android |
| `fixtures` | Test vaults covering Obsidian syntax and link rules |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Not affiliated with Obsidian

Tessera opens Obsidian vaults but is not affiliated with or endorsed by Obsidian.

## Licence

Copyright (C) 2026 retransmit

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.
