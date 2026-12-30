# Changelog

## 0.1.0 (public beta)

The first public release. Tessera is a local-first Markdown notes app that opens Obsidian vaults as they are, with optional end-to-end encrypted sync to a server you run yourself.

### What works

- Opens any folder of Markdown files as a vault, including existing Obsidian vaults and their `.obsidian` settings.
- Editor with Live Preview and source mode, reading view, wiki links and embeds, callouts, tasks, tables, properties, tags, footnotes.
- Tabs and splits, the file explorer, search, backlinks, outgoing links, outline, tags and properties views, bookmarks, the command palette and quick switcher.
- Core plugins: daily notes, templates, unique note creator, file recovery, slash commands, page preview, random note.
- Obsidian themes and CSS snippets.
- Sync (optional): end-to-end encrypted, to your own server; shared vaults with members and roles; version history; recovery words; lost device protection.
- Desktop (Linux, Windows) laid out like Obsidian's desktop app; Android laid out like Obsidian's Android app, with its "Native interface" setting.
- Checks GitHub for new versions (can be turned off in Settings, About).

### Known limits

- Beta: back up your vault before trying it on notes you care about.
- Windows: the installer is not code-signed, so Windows asks you to confirm before running it. The Windows build passes its tests on GitHub's Windows machines but has not been tried on real Windows hardware yet; reports are welcome.
- Not yet: graph view, Canvas, Bases, community plugins, macOS and iPhone.
