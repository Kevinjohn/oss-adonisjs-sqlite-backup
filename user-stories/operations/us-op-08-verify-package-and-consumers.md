# US-OP-08 — Verify the package and installed consumers

As a package maintainer, I want to run the repository and packed-consumer checks so that I can verify the package and its public imports in supported host profiles.

**Status:** Operator
**Access:** Package maintainer with the Node.js 24 and pnpm toolchain; installed consumer checks need the supported peer and database environments.
**Entry:** Run `pnpm check`, then `pnpm test:consumer` or `pnpm release` from the repository root as appropriate.
**Documentation:** [Contributor checks](../../.github/CONTRIBUTING.md), [release gate](../../bin/release_check.sh).
**Source:** [Package scripts](../../package.json), [test runner](../../bin/test.ts), [consumer CLI](../../bin/test_consumer.ts), [release gate](../../bin/release_check.sh).
**Coverage:** [Test runner specifications](../../tests/tooling/test_runner.spec.ts), [consumer support specifications](../../tests/tooling/test_consumer_support.spec.ts), [release workflow](../../.github/workflows/release.yml).

## Acceptance criteria

- `pnpm check` runs formatting, type checking and the covered SQLite suite; the suite runs lint and Japa tests. `pnpm test:built-exports` verifies built public exports and packaged files after a build.
- `pnpm test:consumer` packs the checkout and tests consumer hosts at the peer floors and latest peers. `--profile=floor|latest|all` selects the profile; `--package=<archive.tgz or https URL>` selects an existing candidate archive instead of packing the checkout.
- `pnpm release` checks the version and changelog, builds or accepts the named readiness archive, runs the installed-consumer gate, and produces its checksum and release notes. It fails on a failed prerequisite or consumer check.
- The package test runner fails when no tests execute or any are skipped or pending, even if Japa would otherwise exit successfully. Failed tests and regressions also fail the run.
- A passing result establishes only the checks and consumer profile that ran; it does not establish a profile that was skipped.

## User flow

```mermaid
flowchart TD
    A["Choose repository checks or package release checks"] --> B["Run the selected pnpm command"]
    B --> C{"All selected checks and consumer profiles pass?"}
    C -->|No| D["Read the failing step and correct or retry"]
    C -->|Yes| E["Review which package and peer profiles were checked"]
```

## Code flow

Scope: test-runner result enforcement and packed-consumer/release command handoff; this story does not claim that a command was run.

```mermaid
flowchart TD
    A["pnpm check, test:consumer or release"] --> B{"Which verification command?"}
    B -->|check| C["Package check runs format, type, lint and Japa"]
    C --> D["bin/test.ts rejects zero executed tests, skipped tests and TODOs"]
    B -->|test:consumer| E["bin/test_consumer.ts installs and checks selected consumer profiles"]
    B -->|release| F["release_check.sh validates version, changelog and archive"]
    F --> E
    D --> G{"Selected command succeeds?"}
    E --> G
    G -->|No| H["Return nonzero with the failing step"]
    G -->|Yes| I["Report selected package verification result"]
```

**Code references:** [Package scripts](../../package.json), [Japa test runner](../../bin/test.ts), [consumer CLI](../../bin/test_consumer.ts), [release gate](../../bin/release_check.sh), [test runner specs](../../tests/tooling/test_runner.spec.ts), [consumer support specs](../../tests/tooling/test_consumer_support.spec.ts), [contributor checks](../../.github/CONTRIBUTING.md).
