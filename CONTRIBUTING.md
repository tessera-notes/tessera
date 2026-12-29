# Contributing

Thank you for helping with the Tessera app.

## Before you start

- For a bug, open an issue with the steps to reproduce it, unless one exists already.
- For a larger change or a new feature, open an issue first to talk it through, so your work fits where the project is going.
- Security problems go through [SECURITY.md](SECURITY.md), not issues.

## Making a change

You need `pnpm install`, then `pnpm check` (type-check, lint and tests). End-to-end tests: `pnpm --filter @tessera-notes/desktop test:e2e`. The sync tests build the server from a checkout of [tessera-server](https://github.com/tessera-notes/tessera-server) next to this one (or set `TESSERA_SERVER_DIR`), so they need Go.

- Keep each pull request to one change, with tests that show it works.
- Run the checks above before you open the pull request.
- Write in plain English in code comments, commit messages and documentation.

## Licence of contributions

Tessera is licensed under the GNU Affero General Public License, version 3 or later. By opening a pull request you agree that your contribution is licensed under the same licence (AGPL-3.0-or-later). You keep the copyright to your contribution; there is no contributor agreement to sign.
