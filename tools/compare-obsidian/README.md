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

## Phones

    COMPARE_DEVICE=phone pnpm compare:obsidian   # Obsidian's phone mode against Tessera's, 412x915

Tessera's desktop build renders its phone layout with `TESSERA_EMULATE_MOBILE=1`
(dev only). `emulator.mjs` pushes the sample vault to the Android emulator and
saves screenshots of either app there; Obsidian's start screen is compared
there only, since its desktop phone mode has no start screen.
