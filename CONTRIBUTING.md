# Contributing

Bug reports and small fixes are welcome. For a larger change, open an issue
first, so we can agree on it before you spend time.

## Report a problem

- **A bug or an idea:** [open an issue](https://github.com/Kol-yan/gloss/issues/new/choose).
  Never paste private text or an API key.
- **A security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).

## Where things are

One repository holds three products. Each has its own version and changelog.

| Folder | What it is | What it uses from the rest |
|---|---|---|
| `src`, `db`, `public` | Web app, server and database schema | Nothing from `desktop` or `extension` |
| `extension` | Browser extension | `src/shared` |
| `desktop` | Mac app: Rust in `src-tauri`, windows in `src` | `src/shared`, and a build of the web server that it runs on the Mac |
| `tests` | Tests for all three products | Everything |
| `eval` | Model quality runs and learning simulations | `src` |
| `scripts` | Command-line tools for development and servers | `src`, `extension` |

A change in `src/shared` can affect all three products. `npm run lint` fails when
the Mac app, the extension or `src/shared` imports anything else from `src`. The
allowed paths are listed in [eslint.config.mjs](eslint.config.mjs).

The folders inside `src` are described in
[docs/development.md](docs/development.md#project-layout). Read
[ARCHITECTURE.md](ARCHITECTURE.md) before you change server code, stored data or
the API.

## Run it

- Web app: [README](README.md#run-it-locally), with all settings in
  [docs/development.md](docs/development.md)
- Extension: [README](README.md#browser-extension)
- Mac app: [desktop/README.md](desktop/README.md#run-it-on-macos)

## Before you open a pull request

1. Add or update a test for the behavior you change.
2. Run the [checks](docs/development.md#checks). They need no API key.
3. Write commits as [Conventional Commits](https://www.conventionalcommits.org)
   with the product as the scope, for example
   `fix(extension): keep the cursor in place after Apply`. Change one product per
   commit. The subject of a `feat` or `fix` becomes a line in the changelog; the
   full rules are in [AGENTS.md](AGENTS.md#commits-and-releases).
4. Do not change versions or changelogs by hand.
