# Obsidian comparison

A dev tool for matching Tessera's look to Obsidian's default theme. It opens
`sample-vault/` in Obsidian (with a throwaway config folder, never your own)
and in Tessera, captures the same screens at 1280x800 in dark mode, measures
matching elements, and writes paired screenshots and `out/report.md`.

    pnpm compare:obsidian            # every screen
    pnpm compare:obsidian editor     # some screens

Needs Obsidian installed at /usr/lib/obsidian (it is skipped otherwise).
Screens and element pairs are in `pairs.mjs`. Nothing from Obsidian is
copied into Tessera: only measured values are compared.
