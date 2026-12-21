# Fixtures

Test vaults used by the unit tests. Expected results live in the tests that use them.

## links-vault

Link resolution cases (`packages/core/test/links.test.ts`).

Verification against real Obsidian: NOT YET DONE. Before relying on a case,
open this vault in the current Obsidian release, hover each link in `Home.md`
and `Folder/Linker.md`, and record the Obsidian version here.

Cases where Tessera's behaviour is a guess until checked:
- `Folder/Linker.md` -> `[[Note]]`: Tessera resolves the vault-root path (`Note.md`) before a same-named note in the linking folder (`Folder/Note.md`).
- `Home.md` -> `[[Same]]`: Tessera picks the shortest path (`B/Same.md`).
