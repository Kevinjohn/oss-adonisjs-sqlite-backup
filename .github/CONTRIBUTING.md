# Contributing

## Before you start

- For a bug, open an issue with a reproduction first, unless the fix is a one-line change.
- For a new feature or a behaviour change, open an issue to agree on the shape before writing code.
  This package keeps a small public surface on purpose.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md). Do not open a
  public issue.

## Local setup

You need Node.js 24 (24.11.1 or later) and pnpm on a POSIX system (Linux or macOS). The repository pins Node 24 in
`.nvmrc`; `better-sqlite3` is compiled against it and the tests fail under other versions.

```sh
nvm use
pnpm install
pnpm quick:test
```

## Checks

Run the repository scripts, not the bare tools. They carry the flags used by CI.

| Script                    | What it does                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`       | Checks formatting on repository files                                                                                                                                   |
| `pnpm lint`               | Runs ESLint with the AdonisJS config (`--max-warnings 0`)                                                                                                               |
| `pnpm typecheck`          | Runs TypeScript without emitting                                                                                                                                        |
| `pnpm quick:test`         | Runs the Japa test suite                                                                                                                                                |
| `pnpm test`               | Runs `pnpm lint` and `pnpm quick:test` with coverage gates                                                                                                              |
| `pnpm check`              | Runs formatting, lint, typecheck and the covered SQLite suite                                                                                                           |
| `pnpm build`              | Compiles to `build/` and emits declarations and stubs                                                                                                                   |
| `pnpm test:built-exports` | After `pnpm build`, checks every built entry point and the packed file list                                                                                             |
| `pnpm test:consumer`      | Packs the package and runs it in consumer applications at the peer floors and the latest peers (`--profile=floor\|latest\|all`, `--package=<archive.tgz or https URL>`) |
| `pnpm release`            | Runs the release readiness gate (`bin/release_check.sh`)                                                                                                                |

## Documentation

After installing dependencies with `pnpm install --frozen-lockfile`, use these scripts from the
repository root.

| Script              | What it does                                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pnpm docs:check`   | Checks local links, heading anchors and marked source examples in authored Markdown. Runs in a fresh source checkout. |
| `pnpm docs:api`     | Generates the public API Markdown from TypeScript with TypeDoc.                                                       |
| `pnpm docs:dev`     | Generates the API Markdown and starts the Astro development server.                                                   |
| `pnpm docs:build`   | Generates the API Markdown and builds the Astro Starlight site.                                                       |
| `pnpm docs:preview` | Serves the built site locally with search enabled.                                                                    |

Generated API Markdown and site output are ignored by Git. `pnpm check:changed` selects
`pnpm docs:check` and `pnpm docs:build` for changes to Markdown, docs tooling and configuration,
or inputs to the generated API. Under `--static`, the source check still runs and the site build is
reported as skipped.

The docs workflow uploads the built site on pull requests and deploys successful builds from `main`
to GitHub Pages. Before the first deployment, set **Settings → Pages → Source** to **GitHub Actions**.
The workflow also supports a manual deployment from `main`.
