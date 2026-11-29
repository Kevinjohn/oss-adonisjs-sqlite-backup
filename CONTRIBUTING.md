# Contributing

## Before you start

- For a bug, open an issue with a reproduction first, unless the fix is a one-line change.
- For a new feature or a behaviour change, open an issue to agree on the shape before writing code.
  This package keeps a small public surface on purpose.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md). Do not open a
  public issue.

## Local setup

You need Node.js 24 and pnpm on a POSIX system (Linux or macOS). The repository pins Node 24 in
`.nvmrc`; `better-sqlite3` is compiled against it and the tests fail under other versions.

```sh
nvm use
pnpm install
pnpm quick:test
```

## Checks

Run the repository scripts, not the bare tools. They carry the flags used by CI.

| Script              | What it does                                               |
| ------------------- | ---------------------------------------------------------- |
| `pnpm format:check` | Checks formatting on repository files                      |
| `pnpm lint`         | Runs ESLint with the AdonisJS config (`--max-warnings 0`)  |
| `pnpm typecheck`    | Runs TypeScript without emitting                           |
| `pnpm quick:test`   | Runs the Japa test suite                                   |
| `pnpm test`         | Runs `pnpm lint` and `pnpm quick:test` with coverage gates |
| `pnpm build`        | Compiles to `build/` and emits declarations and stubs      |
| `pnpm release`      | Runs the release readiness gate (`bin/release_check.sh`)   |

## Code of conduct

Everyone taking part in this project follows the [code of conduct](CODE_OF_CONDUCT.md).
